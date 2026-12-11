import { createHash } from "node:crypto";
import { Timestamp } from "firebase-admin/firestore";
import type { DocumentData, Firestore, QuerySnapshot, Transaction } from "firebase-admin/firestore";
import { ANDROID_PACKAGE, requireCoinPack } from "./catalog.js";
import { originalResult, validatePurchase, validateWallet } from "./credit.js";
import { ownsLease, validateOutbox } from "./consumption_outbox.js";
import type { Clock, Lease } from "./consumption_outbox.js";
import type { VerifiedPurchase } from "./models.js";
import type { TokenContext } from "./token_store.js";
import type { PlayExpectation } from "./play_verifier.js";
import { isOpaqueId, isRecord, VerificationError } from "./verification_contracts.js";
import { inspectWorkerContinuation } from "./financial_writer_fence.js";
import type { WriterPin } from "./financial_writer_fence.js";
import type { WalletDeployment } from "./verification_contracts.js";

export interface ConsumptionIntegrity {
  readonly context: TokenContext;
  readonly expected: PlayExpectation;
  readonly protectedToken: unknown;
  readonly deadline: Timestamp;
  readonly fingerprint: string;
  readonly attempts: number;
  readonly leaseUntil: number;
  readonly intentCreatedAt: Timestamp;
  readonly intentExpiresAt: Timestamp;
}

/** Read-only financial/ownership validation, shared by resolver and worker.
 * Historical intent expiry is structural evidence, never a current-time gate.
 */
export async function readConsumptionIntegrity(tx: Transaction, db: Firestore, deployment: WalletDeployment,
  id: string, clock: Clock, lease?: Lease, worker?: { uid: string; pin: Readonly<WriterPin> }): Promise<ConsumptionIntegrity> {
  const [purchaseDoc, workDoc, tokenDoc, tombstone] = await Promise.all([
    tx.get(db.doc(`purchases/${id}`)), tx.get(db.doc(`consumptionOutbox/${id}`)),
    tx.get(db.doc(`purchaseTokens/${id}`)), tx.get(db.doc(`tokenTombstones/${id}`)),
  ]);
  if (worker) inspectWorkerContinuation(worker.pin, workDoc);
  if (tombstone.exists) throw new VerificationError("review-required");
  const { p, pack, context } = purchaseContext(purchaseDoc.data(), deployment, id, clock);
  const work = validateOutbox(workDoc.data(), id);
  if ((worker && context.uid !== worker.uid) || work.uid !== context.uid || work.state !== "pending" || (lease && !ownsLease(work, lease, clock()))) {
    throw new VerificationError("review-required");
  }
  const [ledger, walletDoc, bindingDoc, ownerDoc, intents] = await Promise.all([
    tx.get(db.doc(`wallets/${p.uid}/ledger/purchase_credit_${id}`)), tx.get(db.doc(`wallets/${p.uid}`)),
    tx.get(db.doc(`accountBindings/${p.uid}`)), tx.get(db.doc(`bindingOwners/${p.accountBinding}`)),
    tx.get(db.collection("checkoutIntents").where("purchaseId", "==", id).limit(2)),
  ]);
  const credit = originalResult(p, ledger.data(), work);
  const wallet: unknown = walletDoc.data();
  validateWallet(wallet, p.uid);
  if (wallet.status !== "active" || credit.walletVersion > wallet.version ||
      (credit.walletVersion === wallet.version && credit.balanceAfter !== wallet.paidBalance)) {
    throw new VerificationError("review-required");
  }
  const intentDoc = ownerEvidence(p, bindingDoc.data(), ownerDoc.data(), intents); const intent = intentDoc.data();
  const token = tokenDoc.data(); validateToken(token, context);
  const revisions = [purchaseDoc, ledger, tokenDoc, bindingDoc, ownerDoc, intentDoc]
    .map((doc) => [doc.ref.path, doc.updateTime?.seconds, doc.updateTime?.nanoseconds]);
  const fingerprint = createHash("sha256").update(JSON.stringify([revisions,
    work.acknowledgementDeadlineAt.seconds, work.acknowledgementDeadlineAt.nanoseconds])).digest("hex");
  return { context, expected: { sku: pack.sku, environment: deployment.environment,
    accountBinding: p.accountBinding, intentBinding: intent.intentId }, protectedToken: token,
    deadline: work.acknowledgementDeadlineAt, fingerprint, attempts: work.attempts,
    leaseUntil: work.leaseExpiresAt?.toMillis() ?? 0,
    intentCreatedAt: intent.createdAt, intentExpiresAt: intent.expiresAt };
}

/** Pure structural purchase validation; it grants no worker target authority. */
function purchaseContext(p: unknown, deployment: WalletDeployment, id: string, clock: Clock) {
  if (!isRecord(p) || typeof p.uid !== "string" ||
      !p.uid || p.uid.length > 128 || /[\u0000-\u001f/]/u.test(p.uid) ||
      p.uid === "." || p.uid === ".." || /^__.*__$/u.test(p.uid) || !isOpaqueId(p.accountBinding)) {
    throw new VerificationError("review-required");
  }
  const pack = requireCoinPack(p.sku, p.quantity);
  const context: TokenContext = { purchaseId: id, uid: p.uid, packageName: ANDROID_PACKAGE,
    sku: pack.sku, environment: deployment.environment };
  const expectedPurchase: VerifiedPurchase = { ...context, quantity: 1, coins: pack.coins,
    catalogVersion: pack.catalogVersion, accountBinding: p.accountBinding, status: "credited", verifiedAt: clock() };
  validatePurchase(p, expectedPurchase);
  if (p.status !== "credited" || p.verifiedAt.toMillis() > clock().toMillis()) {
    throw new VerificationError("review-required");
  }
  return { p: p as unknown as VerifiedPurchase, pack, context };
}
function ownerEvidence(p: VerifiedPurchase, binding: DocumentData | undefined, owner: DocumentData | undefined,
  intents: QuerySnapshot) {
  for (const record of [binding, owner]) {
    if (!record || record.uid !== p.uid || record.environment !== p.environment ||
        record.packageName !== ANDROID_PACKAGE) throw new VerificationError("review-required");
  }
  if (binding!.binding !== p.accountBinding || intents.size !== 1) throw new VerificationError("review-required");
  const intentDoc = intents.docs[0]!; const intent = intentDoc.data();
  if (!isOpaqueId(intent.intentId) || intentDoc.id !== intent.intentId || intent.status !== "claimed" ||
      intent.uid !== p.uid || intent.accountBinding !== p.accountBinding || intent.purchaseId !== p.purchaseId ||
      intent.packageName !== ANDROID_PACKAGE || intent.sku !== p.sku || intent.environment !== p.environment ||
      !(intent.createdAt instanceof Timestamp) || !(intent.expiresAt instanceof Timestamp) ||
      intent.expiresAt.toMillis() <= intent.createdAt.toMillis()) throw new VerificationError("review-required");
  return intentDoc;
}
function validateToken(token: DocumentData | undefined, context: TokenContext): void {
  if (!token || token.schemaVersion !== 1 || !(token.createdAt instanceof Timestamp)) {
    throw new VerificationError("review-required");
  }
  for (const key of ["purchaseId", "uid", "packageName", "sku", "environment"] as const) {
    if (token[key] !== context[key]) throw new VerificationError("review-required");
  }
}
