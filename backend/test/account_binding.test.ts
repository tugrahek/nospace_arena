import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import { assertGooglePrincipal } from "../src/auth.js";
import { claimCheckoutIntent, createCheckoutIntent, getCheckoutIntent } from "../src/account_binding.js";
import { assertDeployment } from "../src/verification_contracts.js";
import { clearEmulator, deployment, emulatorDatabase, newIntent, principal } from "./verification-fixtures.js";

const db = emulatorDatabase();
beforeEach(clearEmulator);
after(() => db.terminate());

test("server issues stable opaque account binding and distinct exact-intent IDs", async () => {
  const first = await newIntent(db);
  const second = await newIntent(db);
  const other = await newIntent(db, "good-b");
  assert.match(first.accountBinding, /^[a-f0-9]{64}$/u);
  assert.equal(first.accountBinding.includes("owner-a"), false);
  assert.equal(first.accountBinding, second.accountBinding);
  assert.notEqual(first.intentId, second.intentId);
  assert.notEqual(first.accountBinding, other.accountBinding);
  assert.equal((await db.collection("bindingOwners").get()).size, 2);
});

test("concurrent issuance preserves one immutable binding per verified UID", async () => {
  const p = await principal();
  const intents = await Promise.all(Array.from({ length: 3 }, () => createCheckoutIntent(db, p, "coins_500", deployment)));
  assert.equal(new Set(intents.map((intent) => intent.accountBinding)).size, 1);
  assert.equal((await db.collection("bindingOwners").get()).size, 1);
});

test("a structural/deserialized/forged principal cannot issue or read an intent", async () => {
  const forged = { uid: "owner-a", provider: "google.com" as const };
  assert.throws(() => assertGooglePrincipal(forged), /unauthenticated/u);
  await assert.rejects(createCheckoutIntent(db, forged, "coins_500", deployment), /unauthenticated/u);
  const intent = await newIntent(db);
  const copied = { ...await principal() };
  await assert.rejects(getCheckoutIntent(db, copied, intent.intentId, "coins_500", deployment), /unauthenticated/u);
});

test("server intent and reverse ownership mutations fail closed", async () => {
  const p = await principal();
  const intent = await newIntent(db);
  const ref = db.doc(`checkoutIntents/${intent.intentId}`);
  for (const change of [{ uid: "owner-b" }, { sku: "coins_1500" }, { packageName: "wrong.package" },
    { environment: "production" }, { accountBinding: "c".repeat(64) }, { status: "cancelled" },
    { status: ["open"] }, { status: ["claimed"] }, { status: null },
    { expiresAt: intent.createdAt }, { intentId: "fake" }, { purchaseId: "a".repeat(64) }]) {
    await ref.set({ ...intent, ...change });
    await assert.rejects(getCheckoutIntent(db, p, intent.intentId, "coins_500", deployment));
  }
  await ref.set(intent);
  await db.doc(`bindingOwners/${intent.accountBinding}`).update({ uid: "owner-b" });
  await assert.rejects(getCheckoutIntent(db, p, intent.intentId, "coins_500", deployment));
});

test("an intent reserves one purchase; concurrent/repeated claims cannot rebind it", async () => {
  const p = await principal();
  const intent = await newIntent(db);
  await claimCheckoutIntent(db, p, intent.intentId, intent.sku, deployment, "a".repeat(64), Timestamp.now());
  await claimCheckoutIntent(db, p, intent.intentId, intent.sku, deployment, "a".repeat(64), Timestamp.now());
  await assert.rejects(claimCheckoutIntent(db, p, intent.intentId, intent.sku, deployment,
    "b".repeat(64), Timestamp.now()), /review-required/u);
  assert.equal((await getCheckoutIntent(db, p, intent.intentId, intent.sku, deployment)).purchaseId, "a".repeat(64));
});

test("lifecycle rejects completion outside intent window and tombstoned purchases", async () => {
  const p = await principal();
  const intent = await newIntent(db);
  for (const time of [intent.createdAt.toMillis() - 1, intent.expiresAt.toMillis() + 1]) {
    await assert.rejects(claimCheckoutIntent(db, p, intent.intentId, intent.sku, deployment,
      "a".repeat(64), Timestamp.fromMillis(time)), /review-required/u);
  }
  await db.doc(`tokenTombstones/${"a".repeat(64)}`).create({ retained: true });
  await assert.rejects(claimCheckoutIntent(db, p, intent.intentId, intent.sku, deployment,
    "a".repeat(64), Timestamp.now()), /review-required/u);
});

test("wrong UID and cross-project deployment configuration are rejected", async () => {
  const intent = await newIntent(db);
  await assert.rejects(getCheckoutIntent(db, await principal("good-b"), intent.intentId, intent.sku, deployment));
  assert.throws(() => assertDeployment(db, { ...deployment, projectId: deployment.otherEnvironmentProjectId }), /deployment-mismatch/u);
  assert.throws(() => assertDeployment(db, { ...deployment, otherEnvironmentProjectId: deployment.projectId }), /deployment-mismatch/u);
  assert.throws(() => assertDeployment(db, { ...deployment, environment: "production" }), /deployment-mismatch/u);
});
