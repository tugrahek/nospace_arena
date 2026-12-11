import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import type { Firestore, Transaction } from "firebase-admin/firestore";
import { ConsumptionOutboxStore, LEASE_MS } from "../src/consumption_outbox.js";
import { issueWorkerTarget, inspectWorkerContinuation, workerTargetUid, writerOptions } from "../src/financial_writer_fence.js";
import type { WorkerTarget } from "../src/financial_writer_fence.js";
import { createWalletDatabase } from "../src/verification_contracts.js";
import { clearEmulator, deployment, principal } from "./verification-fixtures.js";
import { registeredWriters, writerId, writerState } from "./financial_writer_fixtures.js";
import { measureWriter } from "./financial_writer_metrics.js";

const databases: Firestore[] = [];
beforeEach(clearEmulator); afterEach(async () => { for (const db of databases.splice(0)) await db.terminate(); });
async function setup(fields: Record<string, unknown> = {}, tokens = ["good-a"]) {
  const s = await registeredWriters(tokens); databases.push(s.db); const id = writerId(800); let now = Date.now();
  const target = issueWorkerTarget(s.db, s.owner, deployment, id); const clock = () => Timestamp.fromMillis(now);
  const ref = s.db.doc(`consumptionOutbox/${id}`);
  await ref.create({ purchaseId: id, uid: s.owner.uid, state: "pending", attempts: 0,
    nextAttemptAt: clock(), acknowledgementDeadlineAt: Timestamp.fromMillis(now + 3_600_000), ...fields });
  const store = () => new ConsumptionOutboxStore(s.db, deployment, clock, () => 0, (job) => job === id ? target : undefined);
  return { ...s, id, target, ref, clock, store, advance: (ms: number) => { now += ms; } };
}
type Setup = Awaited<ReturnType<typeof setup>>;
const state = async (s: Setup) => [(await s.ref.get()).data(), await writerState(s.db)];
async function unchanged(s: Setup, action: () => Promise<unknown>) {
  const before = await state(s); await assert.rejects(action()); assert.deepEqual(await state(s), before);
}
const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
function metric(label: string, m: unknown) { console.log("WORKER_METRICS " + JSON.stringify({ label, metrics: m })); }

test("worker claim exact receipt, atomic successor, one watermark and measured business budget", async () => {
  const s = await setup(); const before = await s.current();
  const measured = await measureWriter(s.db, () => s.store().claim(s.id)); const lease = measured.result!;
  assert.equal(measured.metrics.calls, 14); assert.equal(measured.metrics.writes, 4); assert.equal(measured.metrics.attempts, 2);
  metric("claim including pin; business 8R4W", measured.metrics);
  const current = await s.current(); assert.equal(current.scope!.control.eligibilityVersion, before.scope!.control.eligibilityVersion + 1);
  const receiptId = hash(["nospace:financial-writer:v1", s.fence.scope, "worker-claim", hash([s.id, 1])]);
  const docs = await s.db.getAll(s.ref, s.db.doc(s.fence.paths.scopeControl), s.db.doc(s.fence.paths.scopeRegistration),
    s.db.doc(`${s.fence.paths.scopeControl}/receipts/${receiptId}`));
  assert(docs.every((d) => d.exists && d.updateTime!.isEqual(docs[0]!.updateTime!)));
  const pin = await s.store().execution(lease); assert.deepEqual(writerOptions(pin), { maxAttempts: 1 });
  inspectWorkerContinuation(pin, docs[0]!);
});

test("worker retry/consumed identities, settlement budgets and genuine terminal replay", async () => {
  const s = await setup(); const first = (await s.store().claim(s.id))!; await s.store().execution(first);
  const retry = await measureWriter(s.db, () => s.store().finish(first, "retry"));
  assert.equal(retry.result, true); assert.equal(retry.metrics.calls, 8); assert.equal(retry.metrics.writes, 4);
  metric("finish retry", retry.metrics); s.advance(5_000);
  const second = (await s.store().claim(s.id))!; assert.equal(second.generation, 2); await s.store().execution(second);
  const consumed = await measureWriter(s.db, () => s.store().finish(second, "consumed"));
  assert.equal(consumed.result, true); assert.equal(consumed.metrics.calls, 8); assert.equal(consumed.metrics.writes, 4);
  const receipts = (await s.db.collection(`${s.fence.paths.scopeControl}/receipts`).get()).docs.map((d) => d.id);
  for (const [op, key] of [["worker-retry", hash([s.id, 1])], ["worker-consumed", s.id]]) {
    assert(receipts.includes(hash(["nospace:financial-writer:v1", s.fence.scope, op, key])));
  }
  const before = await state(s); const noop = await measureWriter(s.db, () => s.store().claim(s.id));
  assert.equal(noop.result, null); assert.equal(noop.metrics.calls, 13); assert.equal(noop.metrics.writes, 0);
  assert.deepEqual(await state(s), before); metric("terminal noop including pin; business 7R0W", noop.metrics);
});

for (const fields of [{ attempts: -1 }, { attempts: 9 }, { attempts: NaN }, { reconciliationAttempts: -1 },
  { reconciliationAttempts: 3 }, { reconciliationAttempts: Number.MAX_SAFE_INTEGER },
  { leaseToken: "bad" }, { leaseGeneration: Number.MAX_SAFE_INTEGER }, { state: "unknown" }]) {
  test(`worker malformed/exhausted claim quarantines atomically ${JSON.stringify(fields)}`, async () => {
    const s = await setup(fields); const before = await s.current(); const m = await measureWriter(s.db, () => s.store().claim(s.id));
    assert.equal(m.result, null); assert.equal(m.metrics.calls, 14); assert.equal(m.metrics.writes, 4);
    assert.equal((await s.ref.get()).get("state"), "review_required");
    assert.equal((await s.current()).scope!.control.eligibilityVersion, before.scope!.control.eligibilityVersion + 1);
    const receiptId = hash(["nospace:financial-writer:v1", s.fence.scope, "worker-review", s.id]);
    assert((await s.db.doc(`${s.fence.paths.scopeControl}/receipts/${receiptId}`).get()).exists);
  });
}

for (const field of ["policyControl", "policyRegistration", "policyEnrollment", "scopeControl", "scopeRegistration", "scopeEnrollment"] as const) {
  for (const corrupt of [false, true]) test(`worker ${corrupt ? "corrupt" : "missing"} ${field} denies claim without fallback`, async () => {
    const s = await setup(); const ref = s.db.doc(s.fence.paths[field]);
    if (corrupt) await ref.update({ mode: "v2" }); else await ref.delete();
    await unchanged(s, () => s.store().claim(s.id));
  });
}
for (const target of ["policy", "scope"] as const) test(`worker frozen ${target} denies malformed review and pending claim`, async () => {
  const s = await setup(); await s.fence.change(await s.current(), { kind: target === "policy" ? "policy-mode" : "scope-mode", mode: "frozen", requestId: writerId(900) });
  await unchanged(s, () => s.store().claim(s.id)); await s.ref.update({ attempts: -1 }); await unchanged(s, () => s.store().claim(s.id));
  await s.ref.update({ state: "consumed" }); const before = await state(s); assert.equal(await s.store().claim(s.id), null);
  assert.deepEqual(await state(s), before);
});

test("worker eight normal plus three reconciliation claims persist across store restarts, active third wins", async () => {
  const s = await setup();
  for (let n = 1; n <= 11; n++) {
    const lease = (await s.store().claim(s.id))!; assert(lease); assert.equal(lease.reconciliationOnly, n > 8);
    const work = (await s.ref.get()).data()!; assert.equal(work.attempts, Math.min(n, 8)); assert.equal(work.reconciliationAttempts, Math.max(0, n - 8));
    assert.equal(await s.store().claim(s.id), null);
    if (n < 11) s.advance(LEASE_MS);
    else { await s.store().execution(lease); assert.equal(await s.store().finish(lease, "consumed"), true); }
  }
});
test("worker exhausted crashed third reconciler makes one bounded review and no new lease", async () => {
  const s = await setup({ attempts: 8 });
  for (let n = 0; n < 3; n++) { assert((await s.store().claim(s.id))!.reconciliationOnly); s.advance(LEASE_MS); }
  const before = await s.current(); assert.equal(await s.store().claim(s.id), null);
  assert.equal((await s.ref.get()).get("reconciliationAttempts"), 3); assert.equal((await s.ref.get()).get("state"), "review_required");
  assert.equal((await s.current()).scope!.control.eligibilityVersion, before.scope!.control.eligibilityVersion + 1);
});

for (const change of ["policy-mode", "scope-mode", "invalidate"] as const) test(`worker claim-to-execution rejects intervening ${change}`, async () => {
  const s = await setup(); const lease = (await s.store().claim(s.id))!;
  await s.fence.change(await s.current(), change === "invalidate" ? { kind: change, requestId: writerId(901) } : { kind: change, mode: "v1", requestId: writerId(901) });
  await unchanged(s, () => s.store().execution(lease));
});
test("worker claim-to-execution revision detects controls changed then restored before any settlement", async () => {
  const s = await setup(); const lease = (await s.store().claim(s.id))!; const current = await s.current();
  for (const mode of ["frozen", "v1"]) {
    const batch = s.db.batch(); for (const p of [s.fence.paths.scopeControl, s.fence.paths.scopeRegistration]) batch.set(s.db.doc(p), { ...current.scope!.control, mode });
    await batch.commit();
  }
  assert(!(await s.ref.get()).updateTime!.isEqual((await s.db.doc(s.fence.paths.scopeControl).get()).updateTime!));
  const pin = await s.store().execution(lease);
  assert.throws(() => inspectWorkerContinuation(pin, {} as any));
  await unchanged(s, () => s.store().finish(lease, "review_required"));
});

test("worker lease expiry while fence reads wait cannot stage settlement writes", async () => {
  const s = await setup(); const lease = (await s.store().claim(s.id))!; await s.store().execution(lease);
  const original = s.db.runTransaction.bind(s.db);
  s.db.runTransaction = ((body: (tx: Transaction) => Promise<unknown>, options: any) => original(async (tx) => {
    const get = tx.getAll.bind(tx); tx.getAll = (async (...refs: any[]) => { const docs = await (get as any)(...refs); s.advance(LEASE_MS); return docs; }) as typeof tx.getAll;
    return body(tx);
  }, options)) as typeof s.db.runTransaction;
  try { const before = await state(s); assert.equal(await s.store().finish(lease, "consumed"), false); assert.deepEqual(await state(s), before); }
  finally { s.db.runTransaction = original; }
});
test("worker claim rechecks clock after fence reads and classifies deadline-crossed claim as reconciliation", async () => {
  const s = await setup(); await s.ref.update({ acknowledgementDeadlineAt: Timestamp.fromMillis(s.clock().toMillis() + 10) });
  const original = s.db.runTransaction.bind(s.db);
  s.db.runTransaction = ((body: (tx: Transaction) => Promise<unknown>, options: any) => original(async (tx) => {
    const get = tx.getAll.bind(tx); tx.getAll = (async (...refs: any[]) => { const docs = await (get as any)(...refs); if (!options?.readOnly) s.advance(11); return docs; }) as typeof tx.getAll;
    return body(tx);
  }, options)) as typeof s.db.runTransaction;
  try { assert((await s.store().claim(s.id))!.reconciliationOnly); assert.equal((await s.ref.get()).get("attempts"), 0); }
  finally { s.db.runTransaction = original; }
});

test("worker existing claim receipt cannot reconstruct missing business transition", async () => {
  const s = await setup(); const original = (await s.ref.get()).data()!; await s.store().claim(s.id);
  await s.ref.set(original); await unchanged(s, () => s.store().claim(s.id));
});
test("worker consumed/review receipts cannot repair externally restored pending state", async () => {
  for (const outcome of ["consumed", "review_required"] as const) {
    const s = await setup(); const lease = (await s.store().claim(s.id))!; await s.store().finish(lease, outcome);
    await s.ref.update({ state: "pending" }); s.advance(LEASE_MS); const next = (await s.store().claim(s.id))!;
    await s.store().execution(next); await unchanged(s, () => s.store().finish(next, outcome)); await clearEmulator();
  }
});

test("worker trusted targets reject remapping, foreign DB/environment/job and forged provenance", async () => {
  const s = await setup({}, ["good-a", "good-b"]); const other = createWalletDatabase(deployment); databases.push(other);
  assert(Object.isFrozen(s.target)); assert.equal(workerTargetUid(s.db, "test", s.id, s.target), "owner-a");
  assert.throws(() => issueWorkerTarget(s.db, { uid: "owner-a", provider: "google.com" }, deployment, s.id));
  assert.throws(() => issueWorkerTarget(s.db, s.owner, { ...deployment, environment: "production" }, s.id));
  assert.throws(() => workerTargetUid(other, "test", s.id, s.target));
  assert.throws(() => workerTargetUid(s.db, "production", s.id, s.target));
  assert.throws(() => workerTargetUid(s.db, "test", writerId(801), s.target));
  assert.throws(() => workerTargetUid(s.db, "test", s.id, { kind: "worker-target" } as WorkerTarget));
  const otherOwner = await principal("good-b"); assert.throws(() => issueWorkerTarget(s.db, otherOwner, deployment, s.id));
});

test("worker MAX eligibility denies new claim; an already spent final version cannot settle by bypass", async () => {
  const s = await setup(); const current = await s.current();
  const setVersion = async (version: number) => { const batch = s.db.batch(); for (const p of [s.fence.paths.scopeControl, s.fence.paths.scopeRegistration]) batch.set(s.db.doc(p), { ...current.scope!.control, eligibilityVersion: version }); await batch.commit(); };
  await setVersion(Number.MAX_SAFE_INTEGER); await unchanged(s, () => s.store().claim(s.id));
  await setVersion(Number.MAX_SAFE_INTEGER - 1); const lease = (await s.store().claim(s.id))!; await s.store().execution(lease);
  await unchanged(s, () => s.store().finish(lease, "review_required"));
});

for (const ackLost of [false, true]) test(`worker claim real business ${ackLost ? "durable lost ACK" : "pre-commit abort"} grants no returned lease`, async () => {
  const s = await setup(); const before = await state(s); const original = s.db.runTransaction.bind(s.db); let reached = 0;
  s.db.runTransaction = ((body: (tx: Transaction) => Promise<unknown>, options: any) => {
    if (options?.readOnly) return original(body, options);
    if (ackLost) return original(async (tx) => { const result = await body(tx); reached++; return result; }, options).then(() => { throw Error("private-ack"); });
    return original(async (tx) => { await body(tx); reached++; throw Error("private-abort"); }, options);
  }) as typeof s.db.runTransaction;
  try { await assert.rejects(s.store().claim(s.id)); } finally { s.db.runTransaction = original; }
  assert.equal(reached, 1);
  if (!ackLost) assert.deepEqual(await state(s), before);
  else { assert.equal((await s.ref.get()).get("attempts"), 1); assert.equal(await s.store().claim(s.id), null); s.advance(LEASE_MS); assert.equal((await s.store().claim(s.id))!.generation, 2); }
});
