import { pinWriter, writerOptions, inspectWriter, prepareWriterMutation, applyWriterMutation } from "./financial_writer_fence.js";
import type { WriterPin } from "./financial_writer_fence.js";
import { FenceError } from "./financial_fence_contracts.js";
import { Timestamp } from "firebase-admin/firestore";
import type { Firestore, Transaction } from "firebase-admin/firestore";
import { assertGooglePrincipal } from "./auth.js";
import type { WalletPrincipal } from "./auth.js";
import { assertDeployment, isOpaqueId, isRecord } from "./verification_contracts.js";
import type { WalletDeployment } from "./verification_contracts.js";
import { allocateFifo } from "./funding_allocator.js";
import { activeCatalog, catalogDigest } from "./unlock_catalog.js";
import { auditSpending, currentWallet, debitEvidence } from "./spending_audit.js";
import { add, check, itemKey, MAX_ALLOCATION_AUDIT, same, SpendingError, spendIdentity, unlockRequest, validateEntitlement, validateEntitlementState, validateReceipt } from "./spending_contracts.js";
import type { SpendReceipt, UnlockEntitlement, UnlockOutcome, UnlockRequest } from "./spending_contracts.js";

/** Internal only. No HTTP wiring, catalog initializer, automatic migration or production activation. */
export class PaidUnlockService {
  private readonly deployment: Readonly<WalletDeployment>;
  constructor(private readonly db: Firestore, deployment: WalletDeployment) {
    assertDeployment(db, deployment); this.deployment = Object.freeze({ ...deployment });
  }
  async purchase(principal: WalletPrincipal, input: unknown, suppliedPin?: Readonly<WriterPin>) {
    assertGooglePrincipal(principal); assertDeployment(this.db, this.deployment);
    const uid = principal.uid; const request = unlockRequest(input); const environment = this.deployment.environment;
    try {
      const pin = await pinWriter(this.db, uid, environment, suppliedPin);
      return await this.db.runTransaction((tx) => this.execute(tx, uid, environment, request, pin), writerOptions(pin));
    }
    catch (error) {
      if (error instanceof SpendingError) throw error;
      if (error instanceof FenceError && error.code === "unavailable") throw new SpendingError("spending-unavailable");
      // Known financial validators fail closed; infrastructure errors remain transient and sanitized.
      if (error instanceof Error && ["FundingError", "CreditError", "FenceError"].includes(error.name)) throw new SpendingError("spending-review-required");
      throw new SpendingError("spending-unavailable");
    }
  }
  /** Owner-scoped lookup never invokes purchase and never creates/repairs financial data. */
  async getReceipt(principal: WalletPrincipal, requestId: string) {
    assertGooglePrincipal(principal); assertDeployment(this.db, this.deployment);
    if (!isOpaqueId(requestId)) throw new SpendingError("invalid-unlock-request");
    const uid = principal.uid; const environment = this.deployment.environment;
    const id = spendIdentity(uid, requestId);
    try {
      const pin = await pinWriter(this.db, uid, environment);
      return await this.db.runTransaction(async (tx) => {
        const saved = await tx.get(this.db.doc(`wallets/${uid}/spendReceipts/${id}`));
        const data: unknown = saved.data();
        if (!isRecord(data) || data.uid !== uid) { await inspectWriter(tx, pin); return null; }
        validateReceipt(data, uid, environment, id);
        return this.replay(tx, uid, environment, data.request, id, data, pin);
      }, { readOnly: true });
    } catch (error) {
      if (error instanceof SpendingError) throw error;
      if (error instanceof FenceError && error.code === "unavailable") throw new SpendingError("spending-unavailable");
      if (error instanceof Error && ["FundingError", "CreditError", "FenceError"].includes(error.name)) throw new SpendingError("spending-review-required");
      throw new SpendingError("spending-unavailable");
    }
  }
  private async execute(tx: Transaction, uid: string, environment: "test" | "production", request: UnlockRequest, pin: Readonly<WriterPin>) {
    const ref = this.db.doc(`wallets/${uid}`); const spendId = spendIdentity(uid, request.requestId);
    const receiptRef = ref.collection("spendReceipts").doc(spendId);
    const saved = await tx.get(receiptRef);
    if (saved.exists) return this.replay(tx, uid, environment, request, spendId, saved.data(), pin);
    const pointer = await tx.get(this.db.doc("paidUnlockCatalog/active"));
    const version: unknown = pointer.get("version");
    if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) throw new SpendingError("catalog-unavailable");
    const config = await tx.get(this.db.doc(`paidUnlockCatalogVersions/${version}`));
    const catalog = activeCatalog(pointer.data(), config.data(), environment);
    const audit = await auditSpending(tx, this.db, uid, environment);
    const entitlement = audit.entitlements.get(itemKey(request)) ?? null;
    check(!entitlement || entitlement.status === "active");
    const entry = catalog.entries.find((e) => e.itemKind === request.itemKind && e.itemId === request.itemId);
    let outcome: UnlockOutcome;
    if (catalog.version !== request.catalogVersion || !entry?.enabled) outcome = "catalog-changed";
    else if (entitlement) outcome = "already-owned";
    else if (audit.wallet.paidBalance < entry.paidCoins) outcome = "insufficient-balance";
    else outcome = "purchased";
    const purchased = outcome === "purchased"; const price = outcome === "catalog-changed" ? null : entry!.paidCoins;
    const funding = purchased ? allocateFifo(audit.lots, price!) : [];
    // A new allocation must not push the *post-commit* audit beyond its bound.
    if (purchased && audit.entitlements.size >= MAX_ALLOCATION_AUDIT) throw new SpendingError("audit-limit-exceeded");
    const walletVersion = purchased ? add(audit.wallet.version, 1) : audit.wallet.version;
    const entitlementVersion = purchased ? add(audit.entitlementState?.version ?? 0, 1) : audit.entitlementState?.version ?? 0;
    const now = Timestamp.now();
    const receipt: SpendReceipt = { schemaVersion: 1, uid, environment, spendId, request, outcome,
      debit: purchased ? price! : 0, price, evaluatedCatalogVersion: catalog.version, catalogDigest: catalogDigest(catalog), balanceAfter: audit.wallet.paidBalance - (purchased ? price! : 0),
      walletVersion, entitlementVersion, funding, purchaseIds: funding.map((f) => f.purchaseId), createdAt: now };
    validateReceipt(receipt, uid, environment, spendId);
    const wallet = purchased ? { ...audit.wallet, paidBalance: receipt.balanceAfter, version: walletVersion, updatedAt: now } : audit.wallet;
    const currentEntitlement: UnlockEntitlement | null = purchased ? { schemaVersion: 1, uid, environment, itemKind: request.itemKind, itemId: request.itemId,
      spendId, cost: price!, funding, status: "active", version: entitlementVersion, updatedAt: now } : entitlement;
    if (purchased) validateEntitlement(currentEntitlement, uid, environment);
    const mutation = await prepareWriterMutation(tx, pin, "paid-unlock", spendId);
    if (purchased) this.writePurchase(tx, audit, receipt, currentEntitlement!, wallet);
    tx.create(receiptRef, receipt); applyWriterMutation(tx, mutation);
    return { historicalOutcome: receipt, currentWallet: wallet, currentWalletExists: purchased || audit.walletExists,
      currentEntitlement, currentEntitlementVersion: entitlementVersion };
  }
  private writePurchase(tx: Transaction, audit: Awaited<ReturnType<typeof auditSpending>>, receipt: SpendReceipt,
    entitlement: UnlockEntitlement, wallet: ReturnType<typeof currentWallet>): void {
    const ref = this.db.doc(`wallets/${receipt.uid}`); const now = receipt.createdAt;
    tx.set(ref, wallet);
    for (const f of receipt.funding) {
      const lot = audit.lots.find((l) => l.purchaseId === f.purchaseId)!;
      tx.update(ref.collection("fundingLots").doc(f.purchaseId), {
        availableCoins: lot.availableCoins - f.coins, allocatedCoins: add(lot.allocatedCoins, f.coins),
      });
    }
    tx.create(ref.collection("spendAllocations").doc(receipt.spendId), receipt);
    tx.create(ref.collection("ledger").doc(`unlock_debit_${receipt.spendId}`), { eventId: `unlock_debit_${receipt.spendId}`, uid: receipt.uid,
      cause: { kind: "unlock_debit", spendId: receipt.spendId }, delta: -receipt.debit, balanceAfter: receipt.balanceAfter, walletVersion: receipt.walletVersion, createdAt: now });
    tx.create(ref.collection("entitlements").doc(itemKey(receipt.request)), entitlement);
    tx.set(ref.collection("entitlementState").doc("current"), { schemaVersion: 1, uid: receipt.uid, environment: receipt.environment, version: receipt.entitlementVersion, updatedAt: now });
  }
  private async replay(tx: Transaction, uid: string, environment: string, request: UnlockRequest, id: string, value: unknown, pin: Readonly<WriterPin>) {
    validateReceipt(value, uid, environment, id);
    if (!same(value.request, request)) throw new SpendingError("request-conflict");
    const ref = this.db.doc(`wallets/${uid}`);
    const [wallet, right, allocation, ledger, state] = await Promise.all([
      tx.get(ref), tx.get(ref.collection("entitlements").doc(itemKey(request))),
      tx.get(ref.collection("spendAllocations").doc(id)), tx.get(ref.collection("ledger").doc(`unlock_debit_${id}`)),
      tx.get(ref.collection("entitlementState").doc("current")),
    ]);
    await inspectWriter(tx, pin);
    const current = currentWallet(wallet.data(), uid);
    check(current.version >= value.walletVersion && (current.version !== value.walletVersion || current.paidBalance === value.balanceAfter));
    const stateValue: unknown = state.data();
    if (stateValue !== undefined) validateEntitlementState(stateValue, uid, environment);
    const currentEntitlementVersion = stateValue?.version ?? 0;
    check(currentEntitlementVersion >= value.entitlementVersion);
    const entitlement: unknown = right.data();
    if (entitlement !== undefined) { validateEntitlement(entitlement, uid, environment); check(itemKey(entitlement) === itemKey(request) && entitlement.version <= currentEntitlementVersion); }
    if (value.outcome === "purchased") {
      const copy: unknown = allocation.data(); validateReceipt(copy, uid, environment, id);
      check(copy.outcome === "purchased" && same(copy, value) && entitlement !== undefined && entitlement.spendId === id &&
        entitlement.cost === value.debit && entitlement.version === value.entitlementVersion && same(entitlement.funding, value.funding));
      debitEvidence(ledger.data(), value);
    } else check(!allocation.exists && !ledger.exists);
    return { historicalOutcome: value, currentWallet: current, currentWalletExists: wallet.exists, currentEntitlement: entitlement ?? null, currentEntitlementVersion };
  }
}
