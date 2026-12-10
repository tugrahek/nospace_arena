import { applyWriterMutation, inspectWriter, pinWriter, prepareWriterMutation, writerOptions } from "./financial_writer_fence.js";
import type { WriterPin } from "./financial_writer_fence.js";
import { FenceError } from "./financial_fence_contracts.js";
import { createHash } from "node:crypto";
import type { Firestore, QueryDocumentSnapshot, Transaction } from "firebase-admin/firestore";
import { assertGooglePrincipal } from "./auth.js";
import type { WalletPrincipal } from "./auth.js";
import { CreditError, originalResult, validateWallet } from "./credit.js";
import { FundingError, fundingFromCredit, fundingTotals, MAX_MIGRATION_RECORDS, validateFundingLot } from "./funding_lots.js";
import type { FundingLot, VerifiedPurchase } from "./models.js";
import { assertDeployment, isOpaqueId, isRecord } from "./verification_contracts.js";
import type { WalletDeployment } from "./verification_contracts.js";

interface Source { readonly lot: FundingLot; readonly purchase: VerifiedPurchase; readonly balanceAfter: number }
interface Audit {
  readonly schemaVersion: 1; readonly uid: string; readonly environment: "test" | "production";
  readonly walletVersion: number; readonly sourceDigest: string; readonly lotCount: number;
  readonly availableCoins: number;
}

function review(): never { throw new FundingError("funding-review-required"); }
function bounded(size: number): void {
  if (size > MAX_MIGRATION_RECORDS) throw new FundingError("migration-limit-exceeded");
}

/** Missing, refunded, tombstoned or untraceable source is never synthesized from balance. */
async function source(tx: Transaction, db: Firestore, doc: QueryDocumentSnapshot,
  uid: string, environment: "test" | "production", ledger: Map<string, QueryDocumentSnapshot>): Promise<Source> {
  const entry = ledger.get(`purchase_credit_${doc.id}`);
  if (!entry) return review();
  const purchase = doc.data();
  const lot = fundingFromCredit(purchase, entry.data(), uid, doc.id, environment);
  const [tombstone, outbox, refunds] = await Promise.all([
    tx.get(db.doc(`tokenTombstones/${doc.id}`)), tx.get(db.doc(`consumptionOutbox/${doc.id}`)),
    tx.get(db.collection("refunds").where("purchaseId", "==", doc.id).limit(1)),
  ]);
  if (purchase.status !== "credited" || tombstone.exists || !refunds.empty ||
    outbox.get("state") === "review_required") return review();
  const credit = originalResult(purchase as VerifiedPurchase, entry.data(), outbox.data());
  return { lot, purchase: purchase as VerifiedPurchase, balanceAfter: credit.balanceAfter };
}

/** This pre-spend migrator accepts complete credit-only histories; later debit histories require review. */
function validateHistory(sources: readonly Source[], ledgerCount: number, balance: number, version: number): void {
  if (ledgerCount !== sources.length || version !== sources.length) review();
  const ordered = [...sources].sort((a, b) => a.lot.creditWalletVersion - b.lot.creditWalletVersion);
  let sum = 0;
  for (const [index, item] of ordered.entries()) {
    sum += item.lot.originalCoins;
    if (!Number.isSafeInteger(sum) || item.lot.creditWalletVersion !== index + 1 || item.balanceAfter !== sum) review();
  }
  if (sum !== balance) review();
}

/** Migration snapshots are version-bound audit evidence, NOT spending authorization. */
function validateAudit(value: unknown, uid: string, environment: string): asserts value is Audit {
  const keys = ["schemaVersion", "uid", "environment", "walletVersion", "sourceDigest", "lotCount", "availableCoins"];
  if (!isRecord(value) || Object.keys(value).length !== keys.length || keys.some((k) => !Object.hasOwn(value, k)) ||
    value.schemaVersion !== 1 || value.uid !== uid || value.environment !== environment || !isOpaqueId(value.sourceDigest)) review();
  for (const key of ["walletVersion", "lotCount", "availableCoins"]) {
    if (typeof value[key] !== "number" || !Number.isSafeInteger(value[key]) || (value[key] as number) < 0) review();
  }
  if ((value.lotCount as number) > MAX_MIGRATION_RECORDS) review();
}

function audit(uid: string, environment: "test" | "production", version: number, lots: readonly FundingLot[], balance: number): Audit {
  const ids = [...lots].sort((a, b) => a.purchaseId < b.purchaseId ? -1 : a.purchaseId > b.purchaseId ? 1 : 0);
  const sourceDigest = createHash("sha256").update(JSON.stringify(ids.map((lot) => [lot.purchaseId,
    lot.creditWalletVersion, lot.originalCoins, lot.creditedAt.seconds, lot.creditedAt.nanoseconds,
    lot.availableCoins, lot.allocatedCoins]))).digest("hex");
  return { schemaVersion: 1, uid, environment, walletVersion: version, sourceDigest, lotCount: lots.length, availableCoins: balance };
}

/** All queries/reads complete before writes, including refund evidence and the existing audit. */
async function migrate(tx: Transaction, db: Firestore, uid: string, environment: "test" | "production", pin: Readonly<WriterPin>) {
  const walletRef = db.doc(`wallets/${uid}`); const auditRef = walletRef.collection("fundingMigration").doc("current");
  const limit = MAX_MIGRATION_RECORDS + 1;
  const [wallet, purchases, ledger, savedLots, previous] = await Promise.all([
    tx.get(walletRef), tx.get(db.collection("purchases").where("uid", "==", uid).limit(limit)),
    tx.get(walletRef.collection("ledger").limit(limit)), tx.get(walletRef.collection("fundingLots").limit(limit)), tx.get(auditRef),
  ]);
  bounded(purchases.size); bounded(ledger.size); bounded(savedLots.size);
  const value: unknown = wallet.exists ? wallet.data() : undefined;
  if (value !== undefined) validateWallet(value, uid);
  const balance = value?.paidBalance ?? 0; const version = value?.version ?? 0;
  if (value && value.status !== "active") review();
  const entries = new Map(ledger.docs.map((doc) => [doc.id, doc]));
  const sources = await Promise.all(purchases.docs.map((doc) => source(tx, db, doc, uid, environment, entries)));
  validateHistory(sources, ledger.size, balance, version);
  const plan = planMigration(savedLots.docs, sources, previous.data(), uid, environment, balance, version);
  if (plan.same && plan.missing.length === 0) { await inspectWriter(tx, pin); return plan.result; }
  // Scope/domain separation is supplied by the adapter; this identifies the complete validated source snapshot.
  const identity = createHash("sha256").update(JSON.stringify([plan.snapshot.walletVersion, plan.snapshot.sourceDigest])).digest("hex");
  const mutation = await prepareWriterMutation(tx, pin, "funding-migration", identity);
  for (const lot of plan.missing) tx.create(walletRef.collection("fundingLots").doc(lot.purchaseId), lot);
  if (!plan.same) tx.set(auditRef, plan.snapshot);
  applyWriterMutation(tx, mutation);
  return plan.result;
}

/** Existing allocation snapshots are validated and retained byte-for-byte, never reset. */
function planMigration(saved: readonly QueryDocumentSnapshot[], sources: readonly Source[], previous: unknown,
  uid: string, environment: "test" | "production", balance: number, version: number) {
  const expected = new Map(sources.map((s) => [s.lot.purchaseId, s.lot]));
  const found = new Map(saved.map((doc) => [doc.id, doc.data()]));
  for (const doc of saved) {
    const original = expected.get(doc.id);
    if (!original) review();
    validateFundingLot(doc.data(), original);
  }
  const lots = sources.map((s) => (found.get(s.lot.purchaseId) ?? s.lot) as FundingLot);
  const totals = fundingTotals(lots, balance);
  const snapshot = audit(uid, environment, version, lots, balance);
  if (previous !== undefined) {
    validateAudit(previous, uid, environment);
    if (previous.walletVersion > version || lots.some((lot) => !found.has(lot.purchaseId))) review();
    const prefix = lots.filter((lot) => lot.creditWalletVersion <= previous.walletVersion);
    const old = audit(uid, environment, previous.walletVersion, prefix, prefix.reduce((sum, lot) => sum + lot.originalCoins, 0));
    if ((Object.keys(old) as (keyof Audit)[]).some((key) => previous[key] !== old[key])) review();
  }
  const keys = Object.keys(snapshot) as (keyof Audit)[];
  const same = previous !== undefined && keys.every((key) => (previous as Audit)[key] === snapshot[key]);
  const missing = lots.filter((lot) => !found.has(lot.purchaseId));
  return Object.freeze({ snapshot, same, missing,
    result: Object.freeze({ walletVersion: version, lotCount: lots.length, createdLots: missing.length, ...totals }) });
}

/** Explicit internal invocation only; no startup hook, HTTP route, CLI or automatic production migration. */
export async function migrateHistoricalFunding(db: Firestore, principal: WalletPrincipal, deployment: WalletDeployment, supplied?: Readonly<WriterPin>) {
  assertGooglePrincipal(principal); assertDeployment(db, deployment);
  const uid = principal.uid; const environment = deployment.environment;
  try {
    const pin = await pinWriter(db, uid, environment, supplied);
    return await db.runTransaction((tx) => migrate(tx, db, uid, environment, pin), writerOptions(pin));
  }
  catch (error) {
    if (error instanceof FundingError) {
      if (error.code === "invalid-funding-state") throw new FundingError("funding-review-required");
      throw error;
    }
    if (error instanceof FenceError && error.code !== "unavailable") throw new FundingError("funding-review-required");
    if (error instanceof CreditError) throw new FundingError("funding-review-required");
    throw new FundingError("funding-unavailable");
  }
}
