import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { persistPurchaseToken, resolvePurchaseToken } from "../src/token_store.js";
import type { KeyWrapper } from "../src/token_store.js";
import { clearEmulator, deployment, emulatorDatabase, principal, syntheticToken, testKeys, tokenContext } from "./verification-fixtures.js";

const db = emulatorDatabase();
beforeEach(clearEmulator);
after(() => db.terminate());

test("AES-GCM envelope round-trip persists no plaintext token or DEK", async () => {
  const p = await principal(); const context = tokenContext(); const keys = testKeys();
  await persistPurchaseToken(db, p, deployment, context, syntheticToken, keys);
  assert.equal(await resolvePurchaseToken(db, p, deployment, context, keys), syntheticToken);
  const saved = (await db.doc(`purchaseTokens/${context.purchaseId}`).get()).data()!;
  assert.deepEqual(Object.keys(saved).sort(), ["purchaseId", "uid", "packageName", "sku", "environment", "schemaVersion",
    "ciphertext", "nonce", "tag", "wrappedDek", "keyVersion", "createdAt"].sort());
  assert.equal(JSON.stringify(saved).includes(syntheticToken), false);
  assert.equal(Buffer.from(saved.nonce, "base64").length, 12);
  assert.equal(Buffer.from(saved.tag, "base64").length, 16);
});

test("concurrent persists reuse one immutable ciphertext, then exact retry does not write", async () => {
  const p = await principal(); const context = tokenContext(); const keys = testKeys();
  await Promise.all(Array.from({ length: 3 }, () => persistPurchaseToken(db, p, deployment, context, syntheticToken, keys)));
  const ref = db.doc(`purchaseTokens/${context.purchaseId}`);
  const before = await ref.get();
  await persistPurchaseToken(db, p, deployment, context, syntheticToken, keys);
  const afterDoc = await ref.get();
  assert.ok(before.updateTime?.isEqual(afterDoc.updateTime!));
  assert.equal((await db.collection("purchaseTokens").get()).size, 1);
});

test("each new record uses fresh DEK and nonce", async () => {
  const p = await principal(); const keys = testKeys();
  for (const token of [syntheticToken, "synthetic-other"]) {
    await persistPurchaseToken(db, p, deployment, tokenContext(token), token, keys);
  }
  const docs = (await db.collection("purchaseTokens").get()).docs.map((doc) => doc.data());
  assert.notEqual(docs[0]!.nonce, docs[1]!.nonce);
  assert.notEqual(docs[0]!.wrappedDek, docs[1]!.wrappedDek);
});

test("ciphertext/tag/nonce/wrapped-key/key-version tampering fails closed without overwrite", async () => {
  const p = await principal(); const keys = testKeys(); const context = tokenContext();
  await persistPurchaseToken(db, p, deployment, context, syntheticToken, keys);
  const ref = db.doc(`purchaseTokens/${context.purchaseId}`); const saved = (await ref.get()).data()!;
  for (const field of ["ciphertext", "tag", "nonce", "wrappedDek", "keyVersion"]) {
    await ref.set({ ...saved, [field]: field === "keyVersion" ? "unknown-version" : Buffer.alloc(16).toString("base64") });
    const before = await ref.get();
    await assert.rejects(resolvePurchaseToken(db, p, deployment, context, keys), /token-unavailable/u);
    await assert.rejects(persistPurchaseToken(db, p, deployment, context, syntheticToken, keys), /token-unavailable/u);
    assert.ok(before.updateTime?.isEqual((await ref.get()).updateTime!));
  }
});

test("wrong AAD, owner, key and missing records cannot be resolved or adopted", async () => {
  const p = await principal(); const keys = testKeys(); const context = tokenContext();
  await assert.rejects(resolvePurchaseToken(db, p, deployment, context, keys), /token-unavailable/u);
  await persistPurchaseToken(db, p, deployment, context, syntheticToken, keys);
  await assert.rejects(resolvePurchaseToken(db, p, deployment, context, testKeys()), /token-unavailable/u);
  await assert.rejects(resolvePurchaseToken(db, await principal("good-b"), deployment, context, keys), /ownership-conflict/u);
  // Relabel stored schema metadata to match a different AAD: GCM must still reject it.
  const changed = { ...context, sku: "coins_1500" as const };
  const ref = db.doc(`purchaseTokens/${context.purchaseId}`);
  await ref.update({ sku: changed.sku });
  await assert.rejects(resolvePurchaseToken(db, p, deployment, changed, keys), /token-unavailable/u);
});

test("KMS failures are sanitized and there is no insecure local fallback", async () => {
  const failing: KeyWrapper = { async wrap() { throw new Error("PRIVATE-KEY-TOKEN"); },
    async unwrap() { throw new Error("PRIVATE-KMS-RESPONSE"); } };
  const p = await principal(); const context = tokenContext();
  await assert.rejects(persistPurchaseToken(db, p, deployment, context, syntheticToken, failing), (error: unknown) => {
    assert.equal((error as Error).message, "token-unavailable");
    assert.equal((error as Error).stack?.includes("PRIVATE"), false);
    return true;
  });
  assert.equal((await db.collection("purchaseTokens").get()).empty, true);
});

test("tombstones and forged principals block token persistence and resolution", async () => {
  const p = await principal(); const context = tokenContext(); const keys = testKeys();
  await db.doc(`tokenTombstones/${context.purchaseId}`).create({ retained: true });
  await assert.rejects(persistPurchaseToken(db, p, deployment, context, syntheticToken, keys), /review-required/u);
  await assert.rejects(resolvePurchaseToken(db, p, deployment, context, keys), /review-required/u);
  await assert.rejects(persistPurchaseToken(db, { ...p }, deployment, context, syntheticToken, keys), /unauthenticated/u);
  assert.equal((await db.collection("purchaseTokens").get()).empty, true);
});
