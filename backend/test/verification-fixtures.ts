import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { DecodedIdToken } from "firebase-admin/auth";
import { Timestamp } from "firebase-admin/firestore";
import type { Firestore } from "firebase-admin/firestore";
import { requireGooglePrincipal } from "../src/auth.js";
import type { TokenVerifier } from "../src/auth.js";
import { createCheckoutIntent } from "../src/account_binding.js";
import type { CheckoutIntent } from "../src/account_binding.js";
import { PlayClient } from "../src/play_client.js";
import { purchaseIdentity } from "../src/purchase_identity.js";
import { createWalletDatabase } from "../src/verification_contracts.js";
import type { KeyWrapper, TokenContext } from "../src/token_store.js";
import { issueWriterEnrollment, installWriterEnrollment } from "../src/financial_writer_fence.js";

export const deployment = Object.freeze({ environment: "test" as const,
  projectId: "demo-nospace-wallet", otherEnvironmentProjectId: "demo-nospace-wallet-production" });
export const syntheticToken = "synthetic-google-purchase-NEVER-LOG";
export const auth: TokenVerifier = { async verifyIdToken(token, revoked) {
  assert.equal(revoked, true);
  if (!["good-a", "good-b"].includes(token)) throw new Error("private-auth-error");
  return { uid: token === "good-a" ? "owner-a" : "owner-b",
    firebase: { sign_in_provider: "google.com", identities: {} } } as DecodedIdToken;
} };
export const principal = (token = "good-a") => requireGooglePrincipal(`Bearer ${token}`, auth);

/** Test-only in-memory KEK; no export from src and no production fallback. */
export function testKeys(): KeyWrapper {
  const kek = randomBytes(32);
  const keyVersion = "test-only/key/versions/1";
  return {
    async wrap(key) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", kek, nonce);
      const encrypted = Buffer.concat([cipher.update(key), cipher.final()]);
      return { wrappedKey: Buffer.concat([nonce, cipher.getAuthTag(), encrypted]), keyVersion };
    },
    async unwrap(value, version) {
      if (version !== keyVersion) throw new Error("private-KMS-key-reference");
      const bytes = Buffer.from(value);
      const cipher = createDecipheriv("aes-256-gcm", kek, bytes.subarray(0, 12));
      cipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]);
    },
  };
}

const writerDatabases = new Set<Firestore>();
const configuredWriters = new WeakSet<Firestore>();
/** Explicit server-owned never-enrolled test bootstrap; registered integration fixtures use a separate DB instance. */
export async function configureLegacyWriters(db: Firestore): Promise<void> {
  if (configuredWriters.has(db)) return;
  for (const token of ["good-a", "good-b"]) {
    const capability = issueWriterEnrollment(db, await principal(token), deployment, { policy: null, scope: null });
    installWriterEnrollment(db, capability);
  }
  configuredWriters.add(db);
}
export function emulatorDatabase(): Firestore {
  assert.equal(process.env.GCLOUD_PROJECT, deployment.projectId);
  assert.equal(process.env.FIRESTORE_EMULATOR_HOST, "127.0.0.1:8080");
  const db = createWalletDatabase(deployment); writerDatabases.add(db); return db;
}

export async function clearEmulator(): Promise<void> {
  assert.equal(process.env.GCLOUD_PROJECT, deployment.projectId);
  assert.equal(process.env.FIRESTORE_EMULATOR_HOST, "127.0.0.1:8080");
  const response = await fetch(`http://127.0.0.1:8080/emulator/v1/projects/${deployment.projectId}/databases/(default)/documents`,
    { method: "DELETE" });
  assert.equal(response.ok, true);
  for (const db of writerDatabases) await configureLegacyWriters(db);
}

export async function newIntent(db: Firestore, token = "good-a"): Promise<CheckoutIntent> {
  return createCheckoutIntent(db, await principal(token), "coins_500", deployment);
}

export function playResponse(intent?: CheckoutIntent): Record<string, unknown> {
  return {
    purchaseStateContext: { purchaseState: "PURCHASED" }, testPurchaseContext: { fopType: "TEST" },
    obfuscatedExternalAccountId: intent?.accountBinding ?? "a".repeat(64),
    obfuscatedExternalProfileId: intent?.intentId ?? "b".repeat(64),
    acknowledgementState: "ACKNOWLEDGEMENT_STATE_PENDING", purchaseCompletionTime: new Date().toISOString(),
    productLineItem: [{ productId: "coins_500", productOfferDetails: { quantity: 1, refundableQuantity: 1,
      consumptionState: "CONSUMPTION_STATE_YET_TO_BE_CONSUMED" } }],
  };
}

export function fakePlay(response: unknown): PlayClient {
  return new PlayClient({ async request() { return structuredClone(response); } });
}

export function tokenContext(token = syntheticToken): TokenContext {
  return { purchaseId: purchaseIdentity("com.tugrahek.nospace", token), uid: "owner-a",
    packageName: "com.tugrahek.nospace", sku: "coins_500", environment: "test" };
}

export function completionNow(): Timestamp { return Timestamp.now(); }
