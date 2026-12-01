import { Timestamp } from "firebase-admin/firestore";
import type { Firestore, Transaction, QueryDocumentSnapshot } from "firebase-admin/firestore";
import { fundingFromCredit, fundingTotals, validateFundingLot } from "./funding_lots.js";
import { allocateFifo } from "./funding_allocator.js";
import { originalResult, validateWallet } from "./credit.js";
import type { FundingLot, VerifiedPurchase, Wallet } from "./models.js";
import { add, check, exact, itemKey, MAX_ALLOCATION_AUDIT, MAX_FUNDING_AUDIT, same, safe, timestamp, SpendingError,
  validateEntitlement, validateEntitlementState, validateReceipt } from "./spending_contracts.js";
import type { EntitlementState, SpendReceipt, UnlockEntitlement } from "./spending_contracts.js";
import { isOpaqueId } from "./verification_contracts.js";
import { catalogDigest, validateUnlockCatalog } from "./unlock_catalog.js";

function bounded(size: number, max: number): void { if (size > max) throw new SpendingError("audit-limit-exceeded"); }
/** Read-only current projection; absence is zero, malformed persisted state is never zero. */
export function currentWallet(value: unknown, uid: string): Wallet {
  if (value === undefined) return { schemaVersion: 1, uid, paidBalance: 0, version: 0, status: "active", updatedAt: Timestamp.now() };
  exact(value, ["schemaVersion", "uid", "paidBalance", "version", "status", "updatedAt"]);
  validateWallet(value, uid); return value;
}
/** Debit evidence is append-only and exactly matches the immutable receipt, not today's wallet. */
export function debitEvidence(value: unknown, receipt: SpendReceipt): void {
  exact(value, ["eventId", "uid", "cause", "delta", "balanceAfter", "walletVersion", "createdAt"]);
  exact(value.cause, ["kind", "spendId"]);
  check(typeof value.uid === "string" && value.uid.length > 0 && value.uid.length <= 128 &&
    value.cause.kind === "unlock_debit" && isOpaqueId(value.cause.spendId) &&
    value.eventId === `unlock_debit_${value.cause.spendId}` &&
    typeof value.delta === "number" && Number.isSafeInteger(value.delta) && value.delta < 0 &&
    safe(value.balanceAfter) && safe(value.walletVersion) && value.walletVersion > 0 && timestamp(value.createdAt));
  validateReceipt(receipt, receipt.uid, receipt.environment, receipt.spendId);
  check(same(value, { eventId: `unlock_debit_${receipt.spendId}`, uid: receipt.uid,
    cause: { kind: "unlock_debit", spendId: receipt.spendId }, delta: -receipt.debit,
    balanceAfter: receipt.balanceAfter, walletVersion: receipt.walletVersion, createdAt: receipt.createdAt }));
}
/** All owner history is bounded and complete. Query the 129th record rather than truncate. */
export async function auditSpending(tx: Transaction, db: Firestore, uid: string, environment: "test" | "production") {
  const ref = db.doc(`wallets/${uid}`);
  const [w, lots, purchases, allocations, ledger, rights, state] = await Promise.all([
    tx.get(ref), tx.get(ref.collection("fundingLots").limit(MAX_FUNDING_AUDIT + 1)),
    tx.get(db.collection("purchases").where("uid", "==", uid).limit(MAX_FUNDING_AUDIT + 1)),
    tx.get(ref.collection("spendAllocations").limit(MAX_ALLOCATION_AUDIT + 1)),
    tx.get(ref.collection("ledger").limit(MAX_FUNDING_AUDIT + MAX_ALLOCATION_AUDIT + 1)),
    tx.get(ref.collection("entitlements").limit(5)), tx.get(ref.collection("entitlementState").doc("current")),
  ]);
  bounded(lots.size, MAX_FUNDING_AUDIT); bounded(purchases.size, MAX_FUNDING_AUDIT);
  bounded(allocations.size, MAX_ALLOCATION_AUDIT); bounded(ledger.size, MAX_FUNDING_AUDIT + MAX_ALLOCATION_AUDIT);
  check(rights.size <= 4 && lots.size === purchases.size);
  const wallet = currentWallet(w.data(), uid); check(wallet.status === "active" && wallet.paidBalance >= 0);
  const entries = new Map(ledger.docs.map((d) => [d.id, d]));
  const purchaseMap = new Map(purchases.docs.map((d) => [d.id, d]));
  const funding = await Promise.all(lots.docs.map((d) => source(tx, db, d, purchaseMap, entries, uid, environment)));
  fundingTotals(funding, wallet.paidBalance);
  const receipts = await Promise.all(allocations.docs.map((d) => allocation(tx, db, d, entries, uid, environment)));
  const entitlementMap = new Map<string, UnlockEntitlement>();
  for (const d of rights.docs) {
    const value: unknown = d.data(); validateEntitlement(value, uid, environment);
    check(d.id === itemKey(value)); entitlementMap.set(d.id, value);
  }
  let entitlementState: EntitlementState | undefined;
  if (state.exists) { const value: unknown = state.data(); validateEntitlementState(value, uid, environment); entitlementState = value; }
  check((entitlementState?.version ?? 0) === receipts.length && rights.size === receipts.length);
  if (receipts.length) check(entitlementState !== undefined);
  const sums = new Map<string, number>(); const orderedVersions = new Set<number>();
  for (const receipt of receipts) {
    const entitlement = entitlementMap.get(itemKey(receipt.request));
    check(entitlement && entitlement.spendId === receipt.spendId && entitlement.cost === receipt.debit &&
      entitlement.version === receipt.entitlementVersion && same(entitlement.funding, receipt.funding));
    check(!orderedVersions.has(receipt.entitlementVersion)); orderedVersions.add(receipt.entitlementVersion);
    for (const f of receipt.funding) sums.set(f.purchaseId, add(sums.get(f.purchaseId) ?? 0, f.coins));
  }
  for (let n = 1; n <= receipts.length; n++) check(orderedVersions.has(n));
  for (const lot of funding) { check((sums.get(lot.purchaseId) ?? 0) === lot.allocatedCoins); sums.delete(lot.purchaseId); }
  check(sums.size === 0 && ledger.size === funding.length + receipts.length);
  // Complete ledger chain detects orphan/missing debits, duplicate versions and unexplained wallet changes.
  const events = ledger.docs.map((d) => d.data()).sort((a, b) => a.walletVersion - b.walletVersion);
  let balance = 0;
  const pool = new Map<string, FundingLot>(); const spends = new Map(receipts.map((s) => [s.walletVersion, s]));
  for (const [i, event] of events.entries()) {
    check(event.walletVersion === i + 1 && typeof event.delta === "number" && Number.isSafeInteger(event.delta));
    if (event.cause.kind === "purchase_credit") {
      const lot = funding.find((l) => l.purchaseId === event.cause.purchaseId); check(lot && lot.creditWalletVersion === event.walletVersion);
      pool.set(lot.purchaseId, { ...lot, availableCoins: lot.originalCoins, allocatedCoins: 0 });
    } else {
      const spend = spends.get(event.walletVersion); check(spend && event.cause.kind === "unlock_debit");
      check(same(allocateFifo([...pool.values()], spend.debit), spend.funding));
      for (const f of spend.funding) {
        const lot = pool.get(f.purchaseId)!;
        pool.set(f.purchaseId, { ...lot, availableCoins: lot.availableCoins - f.coins, allocatedCoins: add(lot.allocatedCoins, f.coins) });
      }
    }
    balance += event.delta; check(Number.isSafeInteger(balance) && balance >= 0 && event.balanceAfter === balance);
  }
  check(wallet.version === events.length && wallet.paidBalance === balance);
  return { wallet, walletExists: w.exists, lots: funding, entitlements: entitlementMap, entitlementState };
}

/** Source reads include zero-available lots: invalid older funding is never silently skipped. */
async function source(tx: Transaction, db: Firestore, d: QueryDocumentSnapshot,
  purchases: Map<string, QueryDocumentSnapshot>, ledger: Map<string, QueryDocumentSnapshot>, uid: string, environment: "test" | "production"): Promise<FundingLot> {
  const p = purchases.get(d.id); const entry = ledger.get(`purchase_credit_${d.id}`); check(p && entry);
  const purchase = p.data(); const credit = entry.data();
  exact(purchase, ["purchaseId", "uid", "packageName", "sku", "quantity", "coins", "catalogVersion", "environment", "accountBinding", "status", "verifiedAt"]);
  exact(credit, ["eventId", "uid", "cause", "delta", "balanceAfter", "walletVersion", "createdAt"]);
  exact(credit.cause, ["kind", "purchaseId"]);
  const expected = fundingFromCredit(purchase, credit, uid, d.id, environment);
  const value: unknown = d.data(); validateFundingLot(value, expected);
  const [tombstone, outbox, refunds] = await Promise.all([
    tx.get(db.doc(`tokenTombstones/${d.id}`)), tx.get(db.doc(`consumptionOutbox/${d.id}`)),
    tx.get(db.collection("refunds").where("purchaseId", "==", d.id).limit(1)),
  ]);
  check(purchase.status === "credited" && !tombstone.exists && refunds.empty && outbox.get("state") !== "review_required");
  originalResult(purchase as unknown as VerifiedPurchase, credit, outbox.data());
  return value;
}

/** Each allocation copy is linked to an original receipt, debit, catalog and unique entitlement. */
async function allocation(tx: Transaction, db: Firestore, d: QueryDocumentSnapshot,
  ledger: Map<string, QueryDocumentSnapshot>, uid: string, environment: string): Promise<SpendReceipt> {
  const value: unknown = d.data(); validateReceipt(value, uid, environment, d.id); check(value.outcome === "purchased");
  const ref = db.doc(`wallets/${uid}`);
  const [receipt, catalog] = await Promise.all([
    tx.get(ref.collection("spendReceipts").doc(d.id)), tx.get(db.doc(`paidUnlockCatalogVersions/${value.request.catalogVersion}`)),
  ]);
  const copy: unknown = receipt.data(); validateReceipt(copy, uid, environment, d.id);
  check(copy.outcome === "purchased" && same(copy, value));
  const config: unknown = catalog.data(); validateUnlockCatalog(config);
  const price = config.entries.find((e) => e.itemKind === value.request.itemKind && e.itemId === value.request.itemId);
  check(config.version === value.request.catalogVersion && catalogDigest(config) === value.catalogDigest && price?.enabled && price.paidCoins === value.debit);
  debitEvidence(ledger.get(`unlock_debit_${d.id}`)?.data(), value);
  return value;
}
