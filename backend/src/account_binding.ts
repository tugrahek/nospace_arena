import { applyWriterMutation, inspectWriter, pinWriter, prepareWriterMutation, writerOptions } from "./financial_writer_fence.js";
import type { WriterPin } from "./financial_writer_fence.js";
import { FenceError } from "./financial_fence_contracts.js";
import { randomBytes } from "node:crypto";
import { Timestamp } from "firebase-admin/firestore";
import type { Firestore, Transaction } from "firebase-admin/firestore";
import { assertGooglePrincipal } from "./auth.js";
import type { WalletPrincipal } from "./auth.js";
import { ANDROID_PACKAGE, requireCoinPack } from "./catalog.js";
import type { CoinSku } from "./catalog.js";
import { assertDeployment, isOpaqueId, isRecord, VerificationError } from "./verification_contracts.js";
import type { WalletDeployment } from "./verification_contracts.js";

const INTENT_LIFETIME_MS = 15 * 60_000;
export interface CheckoutIntent {
  readonly intentId: string;
  readonly uid: string;
  readonly accountBinding: string;
  readonly packageName: typeof ANDROID_PACKAGE;
  readonly sku: CoinSku;
  readonly environment: WalletDeployment["environment"];
  readonly status: "open" | "claimed" | "cancelled";
  readonly createdAt: Timestamp;
  readonly expiresAt: Timestamp;
  readonly purchaseId?: string;
}

/** Immutable reverse ownership prevents another UID from adopting a stable binding. */
async function readBinding(tx: Transaction, db: Firestore, principal: WalletPrincipal,
  deployment: WalletDeployment): Promise<string | undefined> {
  const data = (await tx.get(db.doc(`accountBindings/${principal.uid}`))).data();
  if (!data) return undefined;
  if (data.uid !== principal.uid || data.environment !== deployment.environment ||
      data.packageName !== ANDROID_PACKAGE || !isOpaqueId(data.binding)) throw new VerificationError("ownership-conflict");
  const owner = (await tx.get(db.doc(`bindingOwners/${data.binding}`))).data();
  if (!owner || owner.uid !== principal.uid || owner.environment !== deployment.environment ||
      owner.packageName !== ANDROID_PACKAGE) throw new VerificationError("ownership-conflict");
  return data.binding;
}

/** One pin per operation, with sanitized fence failures and the accepted legacy retry profile. */
async function writerTransaction<T>(db: Firestore, uid: string, environment: string, supplied: Readonly<WriterPin> | undefined,
  body: (tx: Transaction, pin: Readonly<WriterPin>) => Promise<T>): Promise<T> {
  try {
    const pin = await pinWriter(db, uid, environment, supplied);
    return await db.runTransaction((tx) => body(tx, pin), writerOptions(pin));
  } catch (error) {
    if (error instanceof FenceError) throw new VerificationError(error.code === "unavailable" ? "token-unavailable" : "review-required");
    throw error;
  }
}

/** Internal issuance only. A future authenticated endpoint/native bridge must use these identifiers. */
export async function createCheckoutIntent(db: Firestore, principal: WalletPrincipal, sku: CoinSku,
  deployment: WalletDeployment, supplied?: Readonly<WriterPin>): Promise<CheckoutIntent> {
  assertGooglePrincipal(principal);
  assertDeployment(db, deployment);
  requireCoinPack(sku, 1);
  deployment = Object.freeze({ ...deployment });
  const bindingCandidate = randomBytes(32).toString("hex");
  const intentId = randomBytes(32).toString("hex");
  return writerTransaction(db, principal.uid, deployment.environment, supplied, async (tx, pin) => {
    const binding = await readBinding(tx, db, principal, deployment);
    const ownerRef = db.doc(`bindingOwners/${bindingCandidate}`);
    if (!binding && (await tx.get(ownerRef)).exists) throw new VerificationError("ownership-conflict");
    const now = Timestamp.now();
    const intent: CheckoutIntent = { intentId, uid: principal.uid, accountBinding: binding ?? bindingCandidate,
      packageName: ANDROID_PACKAGE, sku, environment: deployment.environment, status: "open",
      createdAt: now, expiresAt: Timestamp.fromMillis(now.toMillis() + INTENT_LIFETIME_MS) };
    const mutation = await prepareWriterMutation(tx, pin, binding ? "checkout-intent" : "account-binding", binding ? intentId : principal.uid);
    if (!binding) {
      const owner = { uid: principal.uid, packageName: ANDROID_PACKAGE, environment: deployment.environment };
      tx.create(db.doc(`accountBindings/${principal.uid}`), { ...owner, binding: bindingCandidate });
      tx.create(ownerRef, owner);
    }
    tx.create(db.doc(`checkoutIntents/${intentId}`), intent);
    applyWriterMutation(tx, mutation);
    return Object.freeze(intent);
  });
}

/** Rechecks server documents on every attempt; caller cannot supply an intent object. */
export async function readIntent(tx: Transaction, db: Firestore, principal: WalletPrincipal,
  intentId: string, sku: CoinSku, deployment: WalletDeployment, allowCancelled = false): Promise<CheckoutIntent> {
  assertGooglePrincipal(principal);
  assertDeployment(db, deployment);
  if (!isOpaqueId(intentId)) throw new VerificationError("invalid-request");
  const binding = await readBinding(tx, db, principal, deployment);
  const value: unknown = (await tx.get(db.doc(`checkoutIntents/${intentId}`))).data();
  if (!binding || !isRecord(value) || value.intentId !== intentId || value.uid !== principal.uid ||
      value.sku !== sku || value.environment !== deployment.environment || value.packageName !== ANDROID_PACKAGE ||
      value.accountBinding !== binding || typeof value.status !== "string" ||
      !(allowCancelled ? ["open", "claimed", "cancelled"] : ["open", "claimed"]).includes(value.status) ||
      !(value.createdAt instanceof Timestamp) || !(value.expiresAt instanceof Timestamp) ||
      value.expiresAt.toMillis() <= value.createdAt.toMillis() ||
      ((value.status === "open" || value.status === "cancelled") && value.purchaseId !== undefined) ||
      (value.status === "claimed" && !isOpaqueId(value.purchaseId))) throw new VerificationError("review-required");
  return Object.freeze(value as unknown as CheckoutIntent);
}

/** Stable idempotent binding initialization without issuing an unused checkout intent. */
export async function getOrCreateAccountBinding(db: Firestore, principal: WalletPrincipal,
  deployment: WalletDeployment, supplied?: Readonly<WriterPin>): Promise<string> {
  assertGooglePrincipal(principal);
  assertDeployment(db, deployment);
  deployment = Object.freeze({ ...deployment });
  const candidate = randomBytes(32).toString("hex");
  return writerTransaction(db, principal.uid, deployment.environment, supplied, async (tx, pin) => {
    const existing = await readBinding(tx, db, principal, deployment);
    if (existing) { await inspectWriter(tx, pin); return existing; }
    const reverse = db.doc(`bindingOwners/${candidate}`);
    if ((await tx.get(reverse)).exists) throw new VerificationError("ownership-conflict");
    const mutation = await prepareWriterMutation(tx, pin, "account-binding", principal.uid);
    const owner = { uid: principal.uid, packageName: ANDROID_PACKAGE, environment: deployment.environment };
    tx.create(db.doc(`accountBindings/${principal.uid}`), { ...owner, binding: candidate });
    tx.create(reverse, owner);
    applyWriterMutation(tx, mutation);
    return candidate;
  });
}

/** Authorized read-only lookup; stable account ID alone never proves an exact intent. */
export async function getCheckoutIntent(db: Firestore, principal: WalletPrincipal, intentId: string,
  sku: CoinSku, deployment: WalletDeployment): Promise<CheckoutIntent> {
  assertGooglePrincipal(principal);
  assertDeployment(db, deployment);
  if (!isOpaqueId(intentId)) throw new VerificationError("invalid-request");
  return db.runTransaction((tx) => readIntent(tx, db, principal, intentId, sku, deployment), { readOnly: true });
}

/** Durable one-purchase reservation. Retries after a crash retain the original linkage. */
export async function claimCheckoutIntent(db: Firestore, principal: WalletPrincipal, intentId: string,
  sku: CoinSku, deployment: WalletDeployment, purchaseId: string, completedAt: Timestamp, supplied?: Readonly<WriterPin>): Promise<void> {
  assertGooglePrincipal(principal);
  assertDeployment(db, deployment);
  if (!isOpaqueId(intentId) || !isOpaqueId(purchaseId)) throw new VerificationError("invalid-request");
  if (!(completedAt instanceof Timestamp)) throw new VerificationError("invalid-request");
  completedAt = new Timestamp(completedAt.seconds, completedAt.nanoseconds);
  deployment = Object.freeze({ ...deployment });
  await writerTransaction(db, principal.uid, deployment.environment, supplied, async (tx, pin) => {
    const intent = await readIntent(tx, db, principal, intentId, sku, deployment);
    const tombstone = await tx.get(db.doc(`tokenTombstones/${purchaseId}`));
    if (tombstone.exists || (intent.purchaseId !== undefined && intent.purchaseId !== purchaseId) ||
        completedAt.toMillis() < intent.createdAt.toMillis() ||
        completedAt.toMillis() > intent.expiresAt.toMillis()) throw new VerificationError("review-required");
    if (intent.status !== "open") { await inspectWriter(tx, pin); return; }
    const mutation = await prepareWriterMutation(tx, pin, "checkout-claim", intentId);
    tx.update(db.doc(`checkoutIntents/${intentId}`), { status: "claimed", purchaseId });
    applyWriterMutation(tx, mutation);
  });
}
