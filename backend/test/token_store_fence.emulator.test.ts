import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, test } from "node:test";
import type { Firestore } from "firebase-admin/firestore";
import { persistPurchaseToken, resolvePurchaseToken } from "../src/token_store.js";
import type { KeyWrapper } from "../src/token_store.js";
import type { WriterPin } from "../src/financial_writer_fence.js";
import { pinWriter, issueWriterEnrollment, installWriterEnrollment } from "../src/financial_writer_fence.js";
import { createWalletDatabase } from "../src/verification_contracts.js";
import { PurchaseCreditService } from "../src/purchase_credit_service.js";
import { createCheckoutIntent } from "../src/account_binding.js";
import { clearEmulator, deployment, principal, tokenContext, testKeys, syntheticToken,
  auth, fakePlay, playResponse } from "./verification-fixtures.js";
import { registeredWriters, writerId, writerState } from "./financial_writer_fixtures.js";
import { measureWriter } from "./financial_writer_metrics.js";
const databases: Firestore[] = [];
beforeEach(clearEmulator);
afterEach(async () => { for (const db of databases.splice(0)) await db.terminate(); });
async function setup(tokens?: string[]) { const s = await registeredWriters(tokens); databases.push(s.db); return { ...s, keys: testKeys() }; }
type Setup = Awaited<ReturnType<typeof setup>>;
const save = (s: Setup, keys = s.keys, pin?: Readonly<WriterPin>) =>
  persistPurchaseToken(s.db, s.owner, deployment, tokenContext(), syntheticToken, keys, pin);
async function state(s: Setup) {
  return [await writerState(s.db), ...await Promise.all(["purchaseTokens", "tokenTombstones", "purchases", "wallets", "ledger",
    "fundingLots", "consumptionOutbox", "checkoutIntents"].map(async (g) => (await s.db.collectionGroup(g).get()).docs
    .map((d) => [d.ref.path, d.data(), d.updateTime])))];
}
async function unchanged(s: Setup, action: () => Promise<unknown>) {
  const before = await state(s); await assert.rejects(action()); assert.deepEqual(await state(s), before);
}

test("token-fence missing enrollment rejects before KMS or durable effects", async () => {
  const db = createWalletDatabase(deployment); databases.push(db); let wraps = 0;
  const keys: KeyWrapper = { async wrap() { wraps++; throw new Error("synthetic"); }, async unwrap() { throw new Error("synthetic"); } };
  await assert.rejects(persistPurchaseToken(db, await principal(), deployment, tokenContext(), syntheticToken, keys));
  assert.equal(wraps, 0); assert.equal((await db.collection("purchaseTokens").get()).size, 0);
});
for (const field of ["policyControl", "policyRegistration", "policyEnrollment", "scopeControl", "scopeRegistration", "scopeEnrollment"] as const) {
  for (const corrupt of [false, true]) test(`token-fence ${corrupt ? "corrupt" : "missing"} ${field} rejects new and existing envelopes`, async () => {
    const s = await setup(); await save(s); const ref = s.db.doc(s.fence.paths[field]);
    if (corrupt) await ref.update({ mode: "v2" }); else await ref.delete();
    await unchanged(s, () => save(s));
    const token = "synthetic-other-token";
    await unchanged(s, () => persistPurchaseToken(s.db, s.owner, deployment, tokenContext(token), token, testKeys()));
  });
}
test("token-fence new envelope and fence commit together, replay is measured and zero-write", async (t) => {
  const s = await setup(); let pin = await s.pin(); const first = await measureWriter(s.db, () => save(s, s.keys, pin));
  assert.equal(first.metrics.calls, 9); assert.equal(first.metrics.writes, 4); assert.equal(first.metrics.attempts, 1);
  t.diagnostic(JSON.stringify({ writer: "token-new", committedWrites: 4, ...first.metrics }));
  const receipt = createHash("sha256").update(JSON.stringify(["nospace:financial-writer:v1", s.fence.scope, "token-persist", tokenContext().purchaseId])).digest("hex");
  const docs = await s.db.getAll(s.db.doc(`purchaseTokens/${tokenContext().purchaseId}`), s.db.doc(s.fence.paths.scopeControl),
    s.db.doc(s.fence.paths.scopeRegistration), s.db.doc(`${s.fence.paths.scopeControl}/receipts/${receipt}`));
  assert(docs.every((d) => d.exists && d.updateTime!.isEqual(docs[0]!.updateTime!)));
  const before = await state(s); pin = await s.pin(); const replay = await measureWriter(s.db, () => save(s, s.keys, pin));
  assert.equal(replay.metrics.calls, 8); assert.equal(replay.metrics.writes, 0); assert.deepEqual(await state(s), before);
  t.diagnostic(JSON.stringify({ writer: "token-replay", committedWrites: 0, ...replay.metrics }));
  assert.equal(await resolvePurchaseToken(s.db, s.owner, deployment, tokenContext(), s.keys), syntheticToken);
});
for (const target of ["policy", "scope"] as const) test(`token-fence ${target} frozen denies new envelopes but permits validated original replay`, async () => {
  const s = await setup(); await save(s); await s.fence.change(await s.current(), {
    kind: target === "policy" ? "policy-mode" : "scope-mode", requestId: writerId(80), mode: "frozen" });
  const before = await state(s); await save(s); assert.deepEqual(await state(s), before);
  const token = "synthetic-other-token";
  await unchanged(s, () => persistPurchaseToken(s.db, s.owner, deployment, tokenContext(token), token, testKeys()));
});
test("token-fence exhausted watermark permits only validated replay", async () => {
  const s = await setup(); await save(s); const control = { ...(await s.current()).scope!.control, eligibilityVersion: Number.MAX_SAFE_INTEGER };
  const b = s.db.batch(); b.set(s.db.doc(s.fence.paths.scopeControl), control); b.set(s.db.doc(s.fence.paths.scopeRegistration), control); await b.commit();
  const before = await state(s); await save(s); assert.deepEqual(await state(s), before);
  const token = "synthetic-other-token"; await unchanged(s, () => persistPurchaseToken(s.db, s.owner, deployment, tokenContext(token), token, testKeys()));
});
test("token-fence stale, cross-UID, cross-DB, forged and environment-mismatched pins reject", async () => {
  const s = await setup(["good-a", "good-b"]); const old = await s.pin(); await s.credit();
  const other = createWalletDatabase(deployment); databases.push(other); installWriterEnrollment(other, issueWriterEnrollment(other, s.owner, deployment, { policy: writerId(101), scope: writerId(102) }));
  for (const p of [old, await s.pin("owner-b"), await pinWriter(other, s.owner.uid, "test"), { kind: "writer-pin" } as WriterPin])
    await unchanged(s, () => save(s, s.keys, p));
  await unchanged(s, () => persistPurchaseToken(s.db, s.owner, { ...deployment, environment: "production" }, tokenContext(), syntheticToken, testKeys()));
});
test("token-fence ABA and restored old controls reject retained pin", async () => {
  const s = await setup(); const pin = await s.pin(); const old = await s.current();
  for (const [n, mode] of [[80, "frozen"], [81, "v1"]] as const)
    await s.fence.change(await s.current(), { kind: "scope-mode", requestId: writerId(n), mode });
  await unchanged(s, () => save(s, s.keys, pin));
  const batch = s.db.batch(); for (const key of ["scopeControl", "scopeRegistration"] as const) batch.set(s.db.doc(s.fence.paths[key]), old.scope!.control);
  await batch.commit(); await unchanged(s, () => save(s, s.keys, pin));
});
test("token-fence receipt never authorizes reconstruction of deleted envelope", async () => {
  const s = await setup(); await save(s); await s.db.doc(`purchaseTokens/${tokenContext().purchaseId}`).delete(); await unchanged(s, () => save(s));
});
test("token-fence KMS wrap failure is pre-commit with no business or fence changes", async () => {
  const s = await setup(); const keys = testKeys(); let calls = 0;
  await unchanged(s, () => save(s, { ...keys, async wrap() { calls++; throw new Error("synthetic-kms-unavailable"); } })); assert.equal(calls, 1);
});
test("token-fence post-commit unwrap failure preserves durable envelope and recovery advances no watermark", async () => {
  const s = await setup(); const keys = testKeys();
  await assert.rejects(save(s, { ...keys, async unwrap() { throw new Error("synthetic-kms-unavailable"); } }));
  assert.equal((await s.db.doc(`purchaseTokens/${tokenContext().purchaseId}`).get()).exists, true);
  assert.equal((await s.current()).scope!.control.eligibilityVersion, 2);
  const before = await state(s); await save(s, keys); assert.deepEqual(await state(s), before);
});
test("token-fence lost business ACK has one durable effect and replay recovery is zero-write", async () => {
  const s = await setup(); const run = s.db.runTransaction.bind(s.db); let committed = 0;
  s.db.runTransaction = async (body, options) => {
    const result = await run(body, options);
    if (!(options && "readOnly" in options && options.readOnly)) { committed++; throw new Error("synthetic-lost-ack"); }
    return result;
  };
  try { await assert.rejects(save(s)); } finally { s.db.runTransaction = run; }
  assert.equal(committed, 1); assert.equal((await s.current()).scope!.control.eligibilityVersion, 2);
  const before = await state(s); await save(s); assert.deepEqual(await state(s), before);
});
test("token-fence business commit abort leaves both envelope and fence unchanged", async (t) => {
  const s = await setup(); const pin = await s.pin(); const sentinel = s.db.doc("failureInjection/existing"); await sentinel.create({ unchanged: true });
  const run = s.db.runTransaction.bind(s.db); let reached = 0;
  s.db.runTransaction = (body, options) => run(async (tx) => { const result = await body(tx); reached++; tx.create(sentinel, {}); return result; }, options);
  try { await unchanged(s, () => save(s, s.keys, pin)); } finally { s.db.runTransaction = run; }
  assert.equal(reached, 1); t.diagnostic(JSON.stringify({ writer: "token-abort", businessAttempts: reached, committedWrites: 0, stagedBusinessFenceWrites: 4 }));
});
test("token-fence no KMS work runs inside a Firestore transaction", async () => {
  const s = await setup(); const run = s.db.runTransaction.bind(s.db); const keys = testKeys(); let active = false;
  s.db.runTransaction = (body, options) => run(async (tx) => { active = true; try { return await body(tx); } finally { active = false; } }, options);
  try { await save(s, { async wrap(k) { assert.equal(active, false); return keys.wrap(k); },
    async unwrap(k, v) { assert.equal(active, false); return keys.unwrap(k, v); } }); }
  finally { s.db.runTransaction = run; }
});
for (const field of ["uid", "packageName", "sku", "environment", "purchaseId", "tag", "ciphertext", "nonce", "keyVersion"] as const)
  test(`token-fence existing ${field} corruption rejects without overwrite or watermark advance`, async () => {
    const s = await setup(); await save(s); await s.db.doc(`purchaseTokens/${tokenContext().purchaseId}`).update({ [field]: "synthetic-invalid" });
    await unchanged(s, () => save(s));
  });
test("token-fence tombstone, token-derived identity and context ownership stay enforced", async () => {
  const s = await setup(); await s.db.doc(`tokenTombstones/${tokenContext().purchaseId}`).set({ blocked: true }); await unchanged(s, () => save(s));
  await unchanged(s, () => persistPurchaseToken(s.db, s.owner, deployment, { ...tokenContext(), purchaseId: writerId(400) }, syntheticToken, testKeys()));
  await unchanged(s, () => persistPurchaseToken(s.db, s.owner, deployment, { ...tokenContext(), uid: "owner-b" }, syntheticToken, testKeys()));
});
test("token-fence KMS delay cannot refresh a pin after writer mode changes", async () => {
  const s = await setup(); const keys = testKeys(); const before = await s.current();
  const delayed: KeyWrapper = { ...keys, async wrap(k) {
    await s.fence.change(await s.current(), { kind: "scope-mode", requestId: writerId(80), mode: "frozen" }); return keys.wrap(k);
  } };
  await assert.rejects(save(s, delayed)); assert.equal((await s.db.collection("purchaseTokens").get()).size, 0);
  assert.equal((await s.current()).scope!.control.eligibilityVersion, before.scope!.control.eligibilityVersion + 1);
});
test("token-fence context and configuration snapshot survives caller mutation during KMS await", async () => {
  const s = await setup(); const context = { ...tokenContext() }; const config = { ...deployment }; const keys = testKeys();
  await persistPurchaseToken(s.db, s.owner, config, context, syntheticToken, { ...keys, async wrap(k) {
    context.uid = "owner-b"; context.purchaseId = writerId(300); Object.assign(config, { projectId: "wrong-project" }); return keys.wrap(k);
  } });
  assert.equal((await s.db.doc(`purchaseTokens/${tokenContext().purchaseId}`).get()).get("uid"), s.owner.uid);
});
test("token-fence concurrent same-token shared pin commits at most once and recovers read-only", async () => {
  const s = await setup(); const pin = await s.pin(); const before = await state(s);
  const results = await Promise.allSettled([save(s, s.keys, pin), save(s, s.keys, pin)]);
  const successes = results.filter((r) => r.status === "fulfilled").length; assert(successes <= 1);
  if (!successes) assert.deepEqual(await state(s), before);
  await save(s); const done = await state(s); await save(s); assert.deepEqual(await state(s), done);
  assert.equal((await s.current()).scope!.control.eligibilityVersion, 2);
});
for (const fault of ["wrap", "unwrap"] as const) test(`token-fence coordinator ${fault} failure resumes claim-token-credit with fresh pins`, async () => {
  const s = await setup(); const i = await createCheckoutIntent(s.db, s.owner, "coins_500", deployment); const keys = testKeys();
  let fail = true; const flaky: KeyWrapper = {
    async wrap(k) { if (fail && fault === "wrap") throw new Error("synthetic"); return keys.wrap(k); },
    async unwrap(k, v) { if (fail && fault === "unwrap") throw new Error("synthetic"); return keys.unwrap(k, v); },
  };
  const service = new PurchaseCreditService(s.db, auth, fakePlay(playResponse(i)), flaky, deployment);
  const request = { authorization: "Bearer good-a", intentId: i.intentId, sku: "coins_500", purchaseToken: syntheticToken };
  await assert.rejects(service.verifyAndCredit(request));
  assert.equal((await s.db.doc(`checkoutIntents/${i.intentId}`).get()).get("status"), "claimed");
  assert.equal((await s.db.doc(`purchaseTokens/${tokenContext().purchaseId}`).get()).exists, fault === "unwrap");
  assert.equal((await s.db.doc("wallets/owner-a").get()).exists, false);
  fail = false; assert.equal((await service.verifyAndCredit(request)).outcome, "credited");
  assert.equal((await s.current()).scope!.control.eligibilityVersion, 5);
  const before = await state(s); assert.equal((await service.verifyAndCredit(request)).outcome, "already_credited"); assert.deepEqual(await state(s), before);
});
