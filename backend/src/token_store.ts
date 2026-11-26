import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { Timestamp } from "firebase-admin/firestore";
import type { Firestore } from "firebase-admin/firestore";
import { assertGooglePrincipal } from "./auth.js";
import type { WalletPrincipal } from "./auth.js";
import { ANDROID_PACKAGE, requireCoinPack } from "./catalog.js";
import type { CoinSku } from "./catalog.js";
import { purchaseIdentity } from "./purchase_identity.js";
import { assertDeployment, isOpaqueId, isRecord, VerificationError } from "./verification_contracts.js";
import type { WalletDeployment } from "./verification_contracts.js";

/** Production must supply a least-privilege KMS implementation; there is no local fallback. */
export interface KeyWrapper {
  wrap(key: Uint8Array): Promise<{ readonly wrappedKey: Uint8Array; readonly keyVersion: string }>;
  unwrap(wrappedKey: Uint8Array, keyVersion: string): Promise<Uint8Array>;
}
export interface TokenContext {
  readonly purchaseId: string;
  readonly uid: string;
  readonly packageName: typeof ANDROID_PACKAGE;
  readonly sku: CoinSku;
  readonly environment: WalletDeployment["environment"];
}
interface ProtectedToken extends TokenContext {
  readonly schemaVersion: 1;
  readonly ciphertext: string;
  readonly nonce: string;
  readonly tag: string;
  readonly wrappedDek: string;
  readonly keyVersion: string;
  readonly createdAt: Timestamp;
}

function aad(context: TokenContext): Buffer {
  return Buffer.from(JSON.stringify(["nospace.purchase-token", 1, context.purchaseId, context.uid,
    context.packageName, context.sku, context.environment]), "utf8");
}

function authorize(db: Firestore, principal: WalletPrincipal, context: TokenContext,
  deployment: WalletDeployment): void {
  assertGooglePrincipal(principal);
  assertDeployment(db, deployment);
  if (!context || context.uid !== principal.uid || context.packageName !== ANDROID_PACKAGE ||
      context.environment !== deployment.environment || !isOpaqueId(context.purchaseId)) {
    throw new VerificationError("ownership-conflict");
  }
  try { requireCoinPack(context.sku, 1); }
  catch { throw new VerificationError("ownership-conflict"); }
}

function bytes(value: unknown, size?: number): Buffer {
  if (typeof value !== "string" || !value.length || value.length > 65_536) throw new Error("invalid");
  const result = Buffer.from(value, "base64");
  if (result.toString("base64") !== value || (size !== undefined && result.length !== size)) throw new Error("invalid");
  return result;
}

function validateRecord(value: unknown, context: TokenContext): ProtectedToken {
  if (!isRecord(value) || value.schemaVersion !== 1 || !(value.createdAt instanceof Timestamp) ||
      typeof value.keyVersion !== "string" || !value.keyVersion.trim() || value.keyVersion.length > 2048) {
    throw new VerificationError("token-unavailable");
  }
  for (const key of ["purchaseId", "uid", "packageName", "sku", "environment"] as const) {
    if (value[key] !== context[key]) throw new VerificationError("ownership-conflict");
  }
  return value as unknown as ProtectedToken;
}

async function encrypt(context: TokenContext, token: string, keys: KeyWrapper): Promise<ProtectedToken> {
  const dek = randomBytes(32);
  const nonce = randomBytes(12);
  try {
    const cipher = createCipheriv("aes-256-gcm", dek, nonce);
    cipher.setAAD(aad(context));
    const ciphertext = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
    const wrapped = await keys.wrap(dek);
    if (!wrapped.wrappedKey.length || wrapped.wrappedKey.length > 32_768 ||
        !wrapped.keyVersion.trim() || wrapped.keyVersion.length > 2048) throw new Error("invalid");
    return { ...context, schemaVersion: 1, ciphertext: ciphertext.toString("base64"),
      nonce: nonce.toString("base64"), tag: cipher.getAuthTag().toString("base64"),
      wrappedDek: Buffer.from(wrapped.wrappedKey).toString("base64"), keyVersion: wrapped.keyVersion, createdAt: Timestamp.now() };
  } finally { dek.fill(0); }
}

async function decrypt(value: unknown, context: TokenContext, keys: KeyWrapper): Promise<string> {
  const saved = validateRecord(value, context);
  let dek: Buffer | undefined;
  try {
    const unwrapped = await keys.unwrap(bytes(saved.wrappedDek), saved.keyVersion);
    dek = Buffer.from(unwrapped);
    unwrapped.fill(0);
    if (dek.length !== 32) throw new Error("invalid");
    const cipher = createDecipheriv("aes-256-gcm", dek, bytes(saved.nonce, 12));
    cipher.setAAD(aad(context));
    cipher.setAuthTag(bytes(saved.tag, 16));
    const token = Buffer.concat([cipher.update(bytes(saved.ciphertext)), cipher.final()]).toString("utf8");
    if (purchaseIdentity(context.packageName, token) !== context.purchaseId) throw new Error("invalid");
    return token;
  } finally { dek?.fill(0); }
}

/** Create-only, ownership-bound envelope persistence. No KMS calls inside a transaction. */
export async function persistPurchaseToken(db: Firestore, principal: WalletPrincipal, deployment: WalletDeployment,
  context: TokenContext, token: string, keys: KeyWrapper): Promise<void> {
  authorize(db, principal, context, deployment);
  if (typeof token !== "string" || !token.trim() || token.length > 16_384 ||
      purchaseIdentity(context.packageName, token) !== context.purchaseId) throw new VerificationError("invalid-request");
  // Never spread arbitrary runtime fields (e.g. caller token/secret) into a document.
  const bound: TokenContext = { purchaseId: context.purchaseId, uid: context.uid,
    packageName: context.packageName, sku: context.sku, environment: context.environment };
  try {
    const candidate = await encrypt(bound, token, keys);
    const saved = await db.runTransaction(async (tx) => {
      const ref = db.doc(`purchaseTokens/${bound.purchaseId}`);
      const [existing, tombstone] = await Promise.all([
        tx.get(ref), tx.get(db.doc(`tokenTombstones/${bound.purchaseId}`)),
      ]);
      if (tombstone.exists) throw new VerificationError("review-required");
      if (existing.exists) return validateRecord(existing.data(), bound);
      tx.create(ref, candidate);
      return candidate;
    });
    if (await decrypt(saved, bound, keys) !== token) throw new VerificationError("token-unavailable");
  } catch (error) {
    if (error instanceof VerificationError) throw error;
    throw new VerificationError("token-unavailable");
  }
}

/** Only an authorized server resolver can obtain plaintext, never a client projection. */
export async function resolvePurchaseToken(db: Firestore, principal: WalletPrincipal, deployment: WalletDeployment,
  context: TokenContext, keys: KeyWrapper): Promise<string> {
  context = Object.freeze({ purchaseId: context.purchaseId, uid: context.uid, packageName: context.packageName,
    sku: context.sku, environment: context.environment });
  authorize(db, principal, context, deployment);
  try {
    const value = await db.runTransaction(async (tx) => {
      const [record, tombstone] = await Promise.all([
        tx.get(db.doc(`purchaseTokens/${context.purchaseId}`)), tx.get(db.doc(`tokenTombstones/${context.purchaseId}`)),
      ]);
      if (tombstone.exists) throw new VerificationError("review-required");
      return record.data();
    }, { readOnly: true });
    return await decrypt(value, context, keys);
  } catch (error) {
    if (error instanceof VerificationError) throw error;
    throw new VerificationError("token-unavailable");
  }
}

/** Server-only background capability: Admin DB + KMS, not an endpoint or worker.
 * Derives ownership from durable purchase/outbox records, so recovery does not
 * depend on an online player's Firebase session. No caller-supplied UID/SKU.
 */
export async function resolveConsumptionToken(db: Firestore, deployment: WalletDeployment,
  purchaseId: string, keys: KeyWrapper): Promise<string> {
  assertDeployment(db, deployment);
  if (!isOpaqueId(purchaseId)) throw new VerificationError("invalid-request");
  try {
    const snapshot = await db.runTransaction(async (tx) => {
      const [purchase, outbox, token, tombstone] = await Promise.all([
        tx.get(db.doc(`purchases/${purchaseId}`)), tx.get(db.doc(`consumptionOutbox/${purchaseId}`)),
        tx.get(db.doc(`purchaseTokens/${purchaseId}`)), tx.get(db.doc(`tokenTombstones/${purchaseId}`)),
      ]);
      const p = purchase.data(); const work = outbox.data();
      if (tombstone.exists || !p || !work || p.purchaseId !== purchaseId || p.status !== "credited" ||
          typeof p.uid !== "string" || !p.uid || work.uid !== p.uid || work.purchaseId !== purchaseId ||
          work.state !== "pending" || p.packageName !== ANDROID_PACKAGE || p.environment !== deployment.environment ||
          !Number.isSafeInteger(work.attempts) || work.attempts < 0 ||
          !(work.nextAttemptAt instanceof Timestamp) || !(work.acknowledgementDeadlineAt instanceof Timestamp)) {
        throw new VerificationError("review-required");
      }
      const pack = requireCoinPack(p.sku, p.quantity);
      if (p.coins !== pack.coins || p.catalogVersion !== pack.catalogVersion) throw new VerificationError("review-required");
      const context: TokenContext = { purchaseId, uid: p.uid, packageName: ANDROID_PACKAGE,
        sku: pack.sku, environment: deployment.environment };
      return { context, protected: token.data() };
    }, { readOnly: true });
    return await decrypt(snapshot.protected, snapshot.context, keys);
  } catch (error) {
    if (error instanceof VerificationError) throw error;
    throw new VerificationError("token-unavailable");
  }
}
