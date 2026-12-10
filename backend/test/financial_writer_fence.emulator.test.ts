import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { Firestore } from "firebase-admin/firestore";
import { issueWriterEnrollment, installWriterEnrollment, pinWriter } from "../src/financial_writer_fence.js";
import type { WriterPin } from "../src/financial_writer_fence.js";
import { creditVerifiedPurchase, readExistingCredit } from "../src/credit.js";
import { purchaseIdentity } from "../src/purchase_identity.js";
import { createWalletDatabase } from "../src/verification_contracts.js";
import { clearEmulator, configureLegacyWriters, deployment, principal } from "./verification-fixtures.js";
import { financeSnapshot, fixtureCatalog, request, seedCatalog, seedFunding } from "./paid_unlock_fixtures.js";
import { registeredWriters, writerCredit, writerId, writerState } from "./financial_writer_fixtures.js";
import { measureWriter } from "./financial_writer_metrics.js";
const databases: Firestore[] = []; beforeEach(clearEmulator); afterEach(async () => { for (const db of databases.splice(0)) await db.terminate(); });
async function setup(tokens?: string[]) { const s = await registeredWriters(tokens); databases.push(s.db); return s; }
async function rejectedUnchanged(s: Awaited<ReturnType<typeof setup>>, action: () => Promise<unknown>) {
  const before = [await financeSnapshot(s.db), await writerState(s.db)]; await assert.rejects(action());
  assert.deepEqual([await financeSnapshot(s.db), await writerState(s.db)], before);
}
test("writer unknown/missing enrollment denies credit before financial writes", async () => {
  const db = createWalletDatabase(deployment); databases.push(db); const before = await financeSnapshot(db);
  await assert.rejects(creditVerifiedPurchase(db, writerCredit())); assert.deepEqual(await financeSnapshot(db), before);
});
test("writer enrollment is immutable, scope-bound, install-once and cannot downgrade", async () => {
  const db = createWalletDatabase(deployment); databases.push(db); const p = await principal();
  const manifest = { policy: null, scope: null }; const capability = issueWriterEnrollment(db, p, deployment, manifest);
  installWriterEnrollment(db, capability); Object.assign(manifest, { policy: writerId(999) }); assert(Object.isFrozen(capability));
  await creditVerifiedPurchase(db, writerCredit());
  assert.throws(() => installWriterEnrollment(db, issueWriterEnrollment(db, p, deployment, { policy: null, scope: null })));
  const other = createWalletDatabase(deployment); databases.push(other); assert.throws(() => installWriterEnrollment(other, capability));
  await assert.rejects(creditVerifiedPurchase(db, writerCredit(2, { uid: "owner-b" })));
  assert.throws(() => issueWriterEnrollment(db, p, { ...deployment, environment: "production" }, { policy: null, scope: null }));
});
for (const field of ["policyControl", "policyRegistration", "policyEnrollment", "scopeControl", "scopeRegistration", "scopeEnrollment"] as const) {
  for (const corrupt of [false, true]) test(`writer ${corrupt ? "corrupt" : "missing"} ${field} never enables fallback or new receipt`, async () => {
    const s = await setup(); await seedCatalog(s.db); const ref = s.db.doc(s.fence.paths[field]);
    if (corrupt) await ref.update({ mode: "v2" }); else await ref.delete();
    await rejectedUnchanged(s, () => s.credit()); await rejectedUnchanged(s, () => s.service.purchase(s.owner, request()));
  });
}
test("writer total control loss rejects trusted registered expectation", async () => {
  const s = await setup(); const batch = s.db.batch(); for (const p of Object.values(s.fence.paths)) batch.delete(s.db.doc(p)); await batch.commit();
  await rejectedUnchanged(s, () => s.credit());
});
test("writer credit atomically increments eligibility watermark and preserves global purchase identity", async () => {
  const s = await setup(["good-a", "good-b"]); const before = await s.current(); const credit = await s.credit(); const now = await s.current();
  assert.equal(now.scope!.control.eligibilityVersion, before.scope!.control.eligibilityVersion + 1);
  const docs = await s.db.getAll(s.db.doc(s.fence.paths.scopeControl), s.db.doc(s.fence.paths.scopeRegistration), s.db.doc("wallets/owner-a"), s.db.doc(`purchases/${credit.purchaseId}`));
  assert(docs.every((d) => d.updateTime!.isEqual(docs[0]!.updateTime!)));
  await rejectedUnchanged(s, () => s.credit(1, { uid: "owner-b" }));
});
test("writer credit replay is original, zero-write and does not increment eligibilityVersion", async () => {
  const s = await setup(); const result = await s.credit(); const before = await s.current(); const pin = await s.pin();
  const replay = await measureWriter(s.db, () => s.credit(1, {}, pin)); assert.deepEqual(replay.result, result);
  assert.equal(replay.metrics.calls, 12); assert.equal(replay.metrics.writes, 0); assert.deepEqual(await s.current(), before);
});
for (const target of ["policy", "scope"] as const) test(`writer ${target} frozen mode blocks credit and new zero-debit receipts but permits original replay`, async () => {
  const s = await setup(); await seedCatalog(s.db); const credit = await s.credit(); const first = await s.service.purchase(s.owner, request());
  await s.fence.change(await s.current(), { kind: target === "policy" ? "policy-mode" : "scope-mode", requestId: writerId(50), mode: "frozen" });
  await rejectedUnchanged(s, () => s.credit(2)); await rejectedUnchanged(s, () => s.service.purchase(s.owner, request(2)));
  const before = await s.current(); assert.deepEqual(await s.credit(), credit);
  assert.deepEqual((await s.service.purchase(s.owner, request())).historicalOutcome, first.historicalOutcome);
  assert.deepEqual((await s.service.getReceipt(s.owner, request().requestId))!.historicalOutcome, first.historicalOutcome);
  const v = writerCredit(); const context = { uid: v.uid, packageName: v.packageName, environment: v.environment, sku: "coins_500" as const,
    purchaseId: purchaseIdentity(v.packageName, v.purchaseToken) };
  assert.equal((await readExistingCredit(s.db, s.owner, deployment, context, v.accountBinding))!.credit.purchaseId, credit.purchaseId);
  assert.deepEqual(await s.current(), before);
});
test("writer stale and cross-owner forged pins cannot authorize credit or zero-debit spend", async () => {
  const s = await setup(["good-a", "good-b"]); await seedCatalog(s.db); const old = await s.pin(); await s.credit(1, {}, old);
  await rejectedUnchanged(s, () => s.credit(2, {}, old)); await rejectedUnchanged(s, () => s.service.purchase(s.owner, request(), old));
  const other = await s.pin("owner-b"); await rejectedUnchanged(s, () => s.credit(2, {}, other));
  await rejectedUnchanged(s, () => s.credit(2, {}, { kind: "writer-pin" } as WriterPin));
});
test("writer ABA mode cycle and restored old controls reject retained pins", async () => {
  const s = await setup(); const old = await s.pin(); const previous = await s.current();
  await s.fence.change(previous, { kind: "scope-mode", requestId: writerId(50), mode: "frozen" });
  await s.fence.change(await s.current(), { kind: "scope-mode", requestId: writerId(51), mode: "v1" });
  await rejectedUnchanged(s, () => s.credit(1, {}, old));
  const batch = s.db.batch(); for (const p of [s.fence.paths.scopeControl, s.fence.paths.scopeRegistration]) batch.set(s.db.doc(p), previous.scope!.control);
  await batch.commit(); await rejectedUnchanged(s, () => s.credit(1, {}, old));
});
test("writer new zero-debit outcomes each create one fenced receipt and preserve immutable business outcomes", async () => {
  const s = await setup(); await seedCatalog(s.db); await s.credit();
  const outcomes = [await s.service.purchase(s.owner, request()), await s.service.purchase(s.owner, request(2)),
    await s.service.purchase(s.owner, request(3, "halt")), await s.service.purchase(s.owner, { ...request(4), catalogVersion: 2 })];
  assert.deepEqual(outcomes.map((r) => r.historicalOutcome.outcome), ["purchased", "already-owned", "insufficient-balance", "catalog-changed"]);
  assert.equal((await s.current()).scope!.control.eligibilityVersion, 6);
  for (const r of outcomes) {
    const before = await s.current(); assert.deepEqual((await s.service.purchase(s.owner, r.historicalOutcome.request)).historicalOutcome, r.historicalOutcome);
    assert.deepEqual(await s.current(), before);
  }
  await rejectedUnchanged(s, () => s.service.purchase(s.owner, { ...request(), itemId: "halt" }));
});
test("writer replay fence receipt can never recreate deleted credit business state", async () => {
  const s = await setup(); const pin = await s.pin(); const result = await s.credit(1, {}, pin);
  const batch = s.db.batch(); for (const path of [`purchases/${result.purchaseId}`, "wallets/owner-a", `consumptionOutbox/${result.purchaseId}`,
    `wallets/owner-a/ledger/purchase_credit_${result.purchaseId}`, `wallets/owner-a/fundingLots/${result.purchaseId}`]) batch.delete(s.db.doc(path));
  await batch.commit(); await rejectedUnchanged(s, () => s.credit(1, {}, pin));
  await rejectedUnchanged(s, () => s.credit());
});
test("writer replay fence receipt cannot create a lost zero-debit business receipt", async () => {
  const s = await setup(); await seedCatalog(s.db); const pin = await s.pin(); const r = await s.service.purchase(s.owner, request(), pin);
  await s.db.doc(`wallets/owner-a/spendReceipts/${r.historicalOutcome.spendId}`).delete();
  await rejectedUnchanged(s, () => s.service.purchase(s.owner, request(), pin));
  await rejectedUnchanged(s, () => s.service.purchase(s.owner, request()));
});
for (const kind of ["credit", "spend"] as const) test(`writer real SDK commit failure rolls back all ${kind} and fence writes`, async () => {
  const s = await setup(); await seedCatalog(s.db); if (kind === "spend") await s.credit();
  const original = s.db.runTransaction.bind(s.db); const sentinel = s.db.doc("failureInjection/existing"); await sentinel.create({ unchanged: true });
  const pin = await s.pin(); s.db.runTransaction = (callback, options) => original(async (tx) => {
    const result = await callback(tx); tx.create(sentinel, {}); return result;
  }, options);
  try { await rejectedUnchanged(s, () => kind === "credit" ? s.credit(2, {}, pin) : s.service.purchase(s.owner, request(), pin)); }
  finally { s.db.runTransaction = original; }
});
test("writer concurrent credit/spend/zero-debit serialize without overspend or duplicate versions", async () => {
  const s = await setup(); await seedCatalog(s.db); await s.credit(); const pin = await s.pin(); const before = await s.current();
  const results = await Promise.allSettled([s.credit(2, {}, pin), s.service.purchase(s.owner, request(), pin), s.service.purchase(s.owner, request(2, "halt"), pin)]);
  const committed = results.filter((r) => r.status === "fulfilled").length; assert(committed <= 1);
  assert.equal((await s.current()).scope!.control.eligibilityVersion, before.scope!.control.eligibilityVersion + committed);
  if (committed === 0) { assert.deepEqual(await s.current(), before); await s.credit(2); }
  assert((await s.db.doc("wallets/owner-a").get()).get("paidBalance") >= 0);
});
test("writer safe counter boundary rejects new mutations while read-only replay remains usable", async () => {
  const s = await setup(); const result = await s.credit(); const batch = s.db.batch();
  const high = { ...(await s.current()).scope!.control, eligibilityVersion: Number.MAX_SAFE_INTEGER };
  for (const p of [s.fence.paths.scopeControl, s.fence.paths.scopeRegistration]) batch.set(s.db.doc(p), high); await batch.commit();
  await rejectedUnchanged(s, () => s.credit(2)); assert.deepEqual(await s.credit(), result);
});
test("writer credit actual13R8W corrects proposed9W and excludes six pin-acquisition reads", async (t) => {
  const s = await setup(); const acquisition = await measureWriter(s.db, () => s.pin()); assert.equal(acquisition.metrics.calls, 6);
  const r = await measureWriter(s.db, () => s.credit(1, {}, acquisition.result));
  assert.equal(r.metrics.calls, 13); assert.equal(r.metrics.writes, 8); assert.equal(r.metrics.attempts, 1); assert.equal(r.metrics.retries, 0);
  assert(r.metrics.returnedDocuments > 0 && r.metrics.readJsonBytes > 0 && r.metrics.writeJsonBytes > 0);
  t.diagnostic(JSON.stringify({ credit: r.metrics, pin: acquisition.metrics }));
});
for (const n of [1, 32, 128]) test(`writer paid SDK budget and complete FIFO audit for N${n}`, async (t) => {
  const s = await setup(); const k = Math.min(n, 32); await seedCatalog(s.db, fixtureCatalog(k * 500)); await seedFunding(s.db, n);
  const pin = await s.pin(); const r = await measureWriter(s.db, () => s.service.purchase(s.owner, request(), pin));
  assert.equal(r.metrics.calls, 17 + 3 * n); assert.equal(r.metrics.writes, k + 9); assert.equal(r.metrics.retries, 0);
  assert.equal(r.result.historicalOutcome.funding.length, k); assert.equal(r.result.currentWallet.paidBalance, (n - k) * 500);
  t.diagnostic(JSON.stringify({ sources: n, allocations: 0, funding: k, paid: r.metrics }));
});
test("writer paid existing allocation adds two read calls; new zero-debit receipt writes four", async (t) => {
  const s = await setup(); await seedCatalog(s.db); await seedFunding(s.db, 2); await s.service.purchase(s.owner, request());
  const pin = await s.pin(); const r = await measureWriter(s.db, () => s.service.purchase(s.owner, request(2, "halt"), pin));
  assert.equal(r.metrics.calls, 17 + 3 * 2 + 2); assert.equal(r.metrics.writes, 11);
  const ownedPin = await s.pin(); const zero = await measureWriter(s.db, () => s.service.purchase(s.owner, request(3), ownedPin));
  assert.equal(zero.metrics.calls, 17 + 3 * 2 + 2 * 2); assert.equal(zero.metrics.writes, 4);
  const replayPin = await s.pin(); const replay = await measureWriter(s.db, () => s.service.purchase(s.owner, request(3), replayPin));
  assert.equal(replay.metrics.calls, 12); assert.equal(replay.metrics.writes, 0);
  t.diagnostic(JSON.stringify({ paid: r.metrics, zero: zero.metrics, replay: replay.metrics }));
});
test("writer fragment33 and historical corruption reject without fence or business writes", async () => {
  const s = await setup(); await seedCatalog(s.db, fixtureCatalog(16500)); await seedFunding(s.db, 33);
  await rejectedUnchanged(s, () => s.service.purchase(s.owner, request()));
  const lots = await s.db.collection("wallets/owner-a/fundingLots").get(); await lots.docs[0]!.ref.update({ originalCoins: 501 });
  await rejectedUnchanged(s, () => s.service.purchase(s.owner, request()));
});
test("writer registered maxAttempts1 never retries aborted financial callback", async () => {
  const s = await setup(); const pin = await s.pin(); const original = s.db.runTransaction.bind(s.db); let attempts = 0;
  s.db.runTransaction = (callback, options) => original(async (tx) => {
    attempts++; await callback(tx); throw Object.assign(new Error("synthetic-abort"), { code: 10 });
  }, options);
  try { await assert.rejects(s.credit(1, {}, pin)); assert.equal(attempts, 1); }
  finally { s.db.runTransaction = original; }
  assert.equal((await s.current()).scope!.control.eligibilityVersion, 1); assert.equal((await s.db.doc("wallets/owner-a").get()).exists, false);
});
test("writer expected timestamps are detached from caller mutation during pin acquisition", async () => {
  const s = await setup(); const input = writerCredit(); const expected = input.verifiedAt.toMillis();
  const pending = creditVerifiedPurchase(s.db, input); Object.assign(input.verifiedAt, { _seconds: 1 });
  const result = await pending; assert.equal((await s.db.doc(`purchases/${result.purchaseId}`).get()).get("verifiedAt").toMillis(), expected);
});
for (const kind of ["credit", "spend"] as const) test(`writer lost acknowledgement reconciles ${kind} without another mutation`, async () => {
  const s = await setup(); await seedCatalog(s.db); if (kind === "spend") await s.credit();
  const pin = await s.pin(); const original = s.db.runTransaction.bind(s.db);
  s.db.runTransaction = async (callback, options) => { await original(callback, options); throw new Error("synthetic-lost-ack"); };
  try { await assert.rejects(kind === "credit" ? s.credit(1, {}, pin) : s.service.purchase(s.owner, request(), pin)); }
  finally { s.db.runTransaction = original; }
  const before = [await financeSnapshot(s.db), await writerState(s.db)];
  if (kind === "credit") await s.credit(); else await s.service.purchase(s.owner, request());
  assert.deepEqual([await financeSnapshot(s.db), await writerState(s.db)], before);
});
test("writer legacy profile retains SDK retry and measures aborted staging separately from durable state", async (t) => {
  const db = createWalletDatabase(deployment); databases.push(db); await configureLegacyWriters(db);
  const pin = await pinWriter(db, "owner-a", "test"); const original = db.runTransaction.bind(db); let attempts = 0;
  db.runTransaction = (callback, options) => original(async (tx) => {
    const result = await callback(tx); attempts++; if (attempts === 1) throw Object.assign(new Error("synthetic-abort"), { code: 10 }); return result;
  }, options);
  try {
    const measured = await measureWriter(db, () => creditVerifiedPurchase(db, writerCredit(), pin));
    assert.equal(measured.metrics.attempts, 2); assert.equal(measured.metrics.retries, 1);
    assert.equal(measured.metrics.calls, 24); assert.equal(measured.metrics.writes, 10);
    assert.equal((await db.collection("purchases").get()).size, 1); assert.equal((await db.doc("wallets/owner-a").get()).get("paidBalance"), 500);
    t.diagnostic(JSON.stringify({ legacyRetried: measured.metrics, durableBusinessWrites: 5, durableFenceWrites: 0 }));
  } finally { db.runTransaction = original; }
});
