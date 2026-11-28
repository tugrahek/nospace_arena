import { Timestamp } from "firebase-admin/firestore";
import type { Firestore, Transaction } from "firebase-admin/firestore";
import { assertGooglePrincipal } from "./auth.js";
import type { WalletPrincipal } from "./auth.js";
import { readIntent } from "./account_binding.js";
import { ApiError } from "./api_contracts.js";
import { ANDROID_PACKAGE, requireCoinPack } from "./catalog.js";
import { originalResult, validatePurchase, validateWallet } from "./credit.js";
import { assertDeployment, isRecord } from "./verification_contracts.js";
import type { WalletDeployment } from "./verification_contracts.js";
import type { VerifiedPurchase } from "./models.js";

/** Only owned resources are observable; missing and foreign intents have the same error. */
async function ownedIntentSku(tx: Transaction, db: Firestore, principal: WalletPrincipal,
  intentId: string): Promise<string> {
  const data: unknown = (await tx.get(db.doc(`checkoutIntents/${intentId}`))).data();
  if (!isRecord(data) || data.uid !== principal.uid) throw new ApiError(404, "not-found");
  if (typeof data.sku !== "string") throw new ApiError(503, "temporarily-unavailable");
  return requireCoinPack(data.sku, 1).sku;
}

/** Authorization-only preflight does not turn an existing cancelled intent into a 404. */
export async function assertIntentOwner(db: Firestore, principal: WalletPrincipal, intentId: string): Promise<string> {
  assertGooglePrincipal(principal);
  return db.runTransaction((tx) => ownedIntentSku(tx, db, principal, intentId), { readOnly: true });
}

/** Versioned current wallet projection, without creating an empty wallet on read. */
async function walletSnapshot(tx: Transaction, db: Firestore, uid: string) {
  const data: unknown = (await tx.get(db.doc(`wallets/${uid}`))).data();
  if (data === undefined) return { paidBalance: 0, version: 0, status: "active" as const, updatedAt: null };
  validateWallet(data, uid);
  return { paidBalance: data.paidBalance, version: data.version, status: data.status, updatedAt: data.updatedAt.toDate().toISOString() };
}

/** Read-only wallet query. Malformed persisted state is never projected as zero. */
export async function getPaidWallet(db: Firestore, principal: WalletPrincipal, deployment: WalletDeployment) {
  assertGooglePrincipal(principal);
  assertDeployment(db, deployment);
  return db.runTransaction((tx) => walletSnapshot(tx, db, principal.uid), { readOnly: true });
}

/** One consistent read-only snapshot; no Play, token resolver, KMS or worker is consulted. */
export async function getIntentStatus(db: Firestore, principal: WalletPrincipal,
  deployment: WalletDeployment, intentId: string) {
  assertGooglePrincipal(principal);
  assertDeployment(db, deployment);
  return db.runTransaction(async (tx) => {
    const sku = await ownedIntentSku(tx, db, principal, intentId);
    const intent = await readIntent(tx, db, principal, intentId, requireCoinPack(sku, 1).sku, deployment, true);
    const wallet = await walletSnapshot(tx, db, principal.uid);
    const base = { intentId, intentStatus: intent.status, expiresAt: intent.expiresAt.toDate().toISOString(), wallet };
    if (!intent.purchaseId) return { ...base, historicalCredit: null, purchaseStatus: null, consumptionStatus: null };
    const id = intent.purchaseId;
    const [purchase, ledger, outbox, tombstone] = await Promise.all([
      tx.get(db.doc(`purchases/${id}`)), tx.get(db.doc(`wallets/${principal.uid}/ledger/purchase_credit_${id}`)),
      tx.get(db.doc(`consumptionOutbox/${id}`)), tx.get(db.doc(`tokenTombstones/${id}`)),
    ]);
    if (tombstone.exists) throw new ApiError(503, "temporarily-unavailable");
    if (!purchase.exists) {
      if (ledger.exists || outbox.exists) throw new ApiError(503, "temporarily-unavailable");
      return { ...base, historicalCredit: null, purchaseStatus: null, consumptionStatus: null };
    }
    const pack = requireCoinPack(sku, 1);
    const expected: VerifiedPurchase = { purchaseId: id, uid: principal.uid, packageName: ANDROID_PACKAGE,
      sku: pack.sku, environment: deployment.environment, accountBinding: intent.accountBinding,
      quantity: 1, coins: pack.coins, catalogVersion: pack.catalogVersion, status: "credited", verifiedAt: Timestamp.now() };
    const data: unknown = purchase.data();
    validatePurchase(data, expected);
    const credit = originalResult(expected, ledger.data(), outbox.data());
    if (wallet.version < credit.walletVersion || (wallet.version === credit.walletVersion &&
      wallet.paidBalance !== credit.balanceAfter)) throw new ApiError(503, "temporarily-unavailable");
    return { ...base, historicalCredit: credit, purchaseStatus: data.status, consumptionStatus: outbox.get("state") as string };
  }, { readOnly: true });
}
