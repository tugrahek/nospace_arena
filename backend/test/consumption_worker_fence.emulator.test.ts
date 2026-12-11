import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import type { Firestore, Transaction } from "firebase-admin/firestore";
import { ConsumptionWorker } from "../src/consumption_worker.js";
import { LEASE_MS } from "../src/consumption_outbox.js";
import { issueWorkerTarget } from "../src/financial_writer_fence.js";
import type { WorkerTargets } from "../src/financial_writer_fence.js";
import { PlayClient } from "../src/play_client.js";
import { PurchaseCreditService } from "../src/purchase_credit_service.js";
import { VerificationError } from "../src/verification_contracts.js";
import { auth, clearEmulator, deployment, fakePlay, newIntent, playResponse, syntheticToken, testKeys, tokenContext } from "./verification-fixtures.js";
import { registeredWriters, writerId, writerState } from "./financial_writer_fixtures.js";
import { financeSnapshot } from "./paid_unlock_fixtures.js";
import { measureWriter } from "./financial_writer_metrics.js";

const databases: Firestore[] = []; beforeEach(clearEmulator);
afterEach(async () => { for (const db of databases.splice(0)) await db.terminate(); });
async function setup() {
  const s = await registeredWriters(); databases.push(s.db); const intent = await newIntent(s.db); const raw = playResponse(intent); const keys = testKeys();
  const service = new PurchaseCreditService(s.db, auth, fakePlay(raw), keys, deployment);
  assert.equal((await service.verifyAndCredit({ authorization: "Bearer good-a", intentId: intent.intentId, sku: "coins_500", purchaseToken: syntheticToken })).outcome, "credited");
  const id = tokenContext().purchaseId; const target = issueWorkerTarget(s.db, s.owner, deployment, id);
  const targets: WorkerTargets = (job) => job === id ? target : undefined; let now = Date.now();
  const clock = () => Timestamp.fromMillis(now); const ref = s.db.doc(`consumptionOutbox/${id}`);
  let gets = 0; let posts = 0; let unwraps = 0;
  const offer = (raw.productLineItem as { productOfferDetails: Record<string, unknown> }[])[0]!.productOfferDetails;
  const consumed = () => { offer.consumptionState = "CONSUMPTION_STATE_CONSUMED"; };
  const play = (post: () => Promise<unknown> = async () => { consumed(); return { status: 204, data: "" }; }, get?: () => Promise<unknown>) =>
    new PlayClient({ async request(options) { assert.equal(options.retry, false); assert.equal(options.maxRedirects, 0);
      if (options.method === "GET") { gets++; return get ? get() : structuredClone(raw); } posts++; return post(); } }, 100);
  const wrap = { ...keys, async unwrap(bytes: Uint8Array, version: string) { unwraps++; return keys.unwrap(bytes, version); } };
  const worker = (client = play(), kms = wrap, resolver = targets) => new ConsumptionWorker(s.db, deployment, client, kms, clock, () => 0, resolver);
  return { ...s, id, ref, raw, keys: wrap, targets, clock, worker, play, consumed,
    advance: (ms: number) => { now += ms; }, counts: () => ({ gets, posts, unwraps }) };
}
type Setup = Awaited<ReturnType<typeof setup>>;
const fullState = async (s: Setup) => [await financeSnapshot(s.db), await writerState(s.db)];
async function freeze(s: Setup, target: "policy" | "scope", n = 900) {
  await s.fence.change(await s.current(), { kind: target === "policy" ? "policy-mode" : "scope-mode", mode: "frozen", requestId: writerId(n) });
}
function afterCommit(s: Setup, match: (readOnly: boolean) => boolean, action: () => Promise<void>) {
  const original = s.db.runTransaction.bind(s.db); let armed = true;
  s.db.runTransaction = ((body: (tx: Transaction) => Promise<unknown>, options: any) => original(body, options).then(async (result) => {
    if (armed && match(Boolean(options?.readOnly))) { armed = false; await action(); } return result;
  })) as typeof s.db.runTransaction;
  return () => { s.db.runTransaction = original; };
}
function report(label: string, metrics: unknown) { console.log("WORKER_METRICS " + JSON.stringify({ label, metrics })); }

function traceTransactions(db: Firestore) {
  const original = db.runTransaction.bind(db);
  const entries: { readOnly: boolean; maxAttempts: number | undefined; callbacks: number; resolved: boolean }[] = [];
  db.runTransaction = ((body: (tx: Transaction) => Promise<unknown>, options: any) => {
    const entry = { readOnly: Boolean(options?.readOnly), maxAttempts: options?.maxAttempts as number | undefined, callbacks: 0, resolved: false };
    entries.push(entry);
    return original(async (tx) => { entry.callbacks++; return body(tx); }, options).then((result) => { entry.resolved = true; return result; });
  }) as typeof db.runTransaction;
  return { entries, restore: () => { db.runTransaction = original; } };
}

test("worker registered normal success actual 84R8W7TX, atomic settlement and provider counts", async () => {
  const s = await setup(); const money = await financeSnapshot(s.db); const before = await s.current();
  const trace = traceTransactions(s.db);
  const m = await measureWriter(s.db, () => s.worker().processConsumption(s.id)).finally(trace.restore); assert.equal(m.result, "consumed");
  assert.equal(trace.entries.length, 7); assert(trace.entries.every((e) => e.callbacks === 1 && e.resolved));
  assert.equal(trace.entries.filter((e) => !e.readOnly && e.maxAttempts === 1).length, 2);
  report("normal SDK transactions; five read-only, two durable RW, zero retried or aborted callbacks", trace.entries);
  assert.equal(m.metrics.calls, 84); assert.equal(m.metrics.writes, 8); assert.equal(m.metrics.attempts, 7);
  assert.equal(m.metrics.queries, 4); assert.equal(m.metrics.pointReads, 80); assert.equal(m.metrics.returnedDocuments, 78); assert.equal(m.metrics.missingPoints, 6);
  report("registered normal full flow; seven separate transactions, not SDK retries", m.metrics);
  assert.deepEqual(s.counts(), { gets: 1, posts: 1, unwraps: 1 });
  assert.equal((await s.current()).scope!.control.eligibilityVersion, before.scope!.control.eligibilityVersion + 2);
  const doc = await s.ref.get(); const control = await s.db.doc(s.fence.paths.scopeControl).get(); assert(doc.updateTime!.isEqual(control.updateTime!));
  // financeSnapshot includes the outbox. Every other financial record must remain identical.
  const after = await financeSnapshot(s.db); assert.notDeepEqual(after, money);
  for (let i = 0; i < money.length; i++) if (i !== 4) assert.deepEqual(after[i], money[i]);
  const durable = await fullState(s); assert.equal(await s.worker().processConsumption(s.id), "skipped"); assert.deepEqual(await fullState(s), durable);
});
test("worker authoritative V2 consumed uses 68R8W6TX and no POST", async () => {
  const s = await setup(); s.consumed(); const m = await measureWriter(s.db, () => s.worker().processConsumption(s.id));
  assert.equal(m.result, "consumed"); assert.equal(m.metrics.calls, 68); assert.equal(m.metrics.writes, 8); assert.equal(m.metrics.attempts, 6);
  assert.equal(s.counts().posts, 0); report("registered V2 already consumed", m.metrics);
});
for (const resolved of [false, true]) test(`worker failed POST reconciles V2 ${resolved ? "consumed" : "not consumed"} with measured budget`, async () => {
  const s = await setup(); const client = s.play(async () => { if (resolved) s.consumed(); throw { response: { status: 500 } }; });
  const m = await measureWriter(s.db, () => s.worker(client).processConsumption(s.id));
  assert.equal(m.result, resolved ? "consumed" : "retry"); assert.equal(m.metrics.calls, resolved ? 100 : 91);
  assert.equal(m.metrics.writes, 8); assert.equal(m.metrics.attempts, 8); assert.deepEqual(s.counts(), { gets: 2, posts: 1, unwraps: 1 });
  report("registered ambiguous POST " + m.result, m.metrics);
});

for (const change of ["policy", "scope", "eligibility", "restored-scope", "restored-policy"] as const) {
  test(`worker claim-to-execution ${change} intervention prevents KMS and provider calls`, async () => {
    const s = await setup();
    const restore = afterCommit(s, (ro) => !ro, async () => {
      if (change === "policy" || change === "scope") await freeze(s, change);
      else if (change === "eligibility") await s.fence.change(await s.current(), { kind: "invalidate", requestId: writerId(901) });
      else {
        const current = await s.current(); const scope = change === "restored-scope"; const paths = scope ? [s.fence.paths.scopeControl, s.fence.paths.scopeRegistration] : [s.fence.paths.policyControl, s.fence.paths.policyRegistration];
        for (const mode of ["frozen", "v1"]) { const batch = s.db.batch();
        for (const p of scope ? [s.fence.paths.scopeControl, s.fence.paths.scopeRegistration] : [s.fence.paths.policyControl, s.fence.paths.policyRegistration]) {
          batch.set(s.db.doc(p), { ...(scope ? current.scope : current.policy)!.control, mode });
        } await batch.commit(); }
        assert(!(await s.ref.get()).updateTime!.isEqual((await s.db.doc(paths[0]!).get()).updateTime!));
      }
    });
    try { assert.equal(await s.worker().processConsumption(s.id), "stale"); } finally { restore(); }
    assert.deepEqual(s.counts(), { gets: 0, posts: 0, unwraps: 0 }); assert.equal((await s.ref.get()).get("state"), "pending");
    assert.equal((await s.ref.get()).get("attempts"), 1);
  });
}
for (const phase of ["kms", "get", "post"] as const) for (const target of ["policy", "scope"] as const) {
  test(`worker ${target} freeze during ${phase} blocks new dispatch/settlement, later V2 recovery is authorized`, async () => {
    const s = await setup(); let frozenState: unknown;
    const transition = async () => { await freeze(s, target); frozenState = await fullState(s); };
    const kms = phase === "kms" ? { ...s.keys, async unwrap(bytes: Uint8Array, version: string) { const value = await s.keys.unwrap(bytes, version); await transition(); return value; } } : s.keys;
    const client = s.play(async () => { s.consumed(); if (phase === "post") await transition(); return { status: 204, data: "" }; },
      phase === "get" ? async () => { await transition(); return structuredClone(s.raw); } : undefined);
    assert.equal(await s.worker(client, kms).processConsumption(s.id), "stale"); assert.deepEqual(await fullState(s), frozenState);
    assert.equal(s.counts().posts, phase === "post" ? 1 : 0); assert.equal(s.counts().gets, phase === "kms" ? 0 : 1);
    await s.fence.change(await s.current(), { kind: target === "policy" ? "policy-mode" : "scope-mode", mode: "v1", requestId: writerId(902) });
    s.advance(LEASE_MS); assert.equal(await s.worker().processConsumption(s.id), "consumed");
    assert.equal(s.counts().posts, 1); assert.equal((await s.ref.get()).get("attempts"), 2);
  });
}
test("worker same-mode ABA during GET retains stale pin and never consumes or cleans up", async () => {
  const s = await setup(); let after: unknown;
  const client = s.play(undefined, async () => {
    await freeze(s, "scope"); await s.fence.change(await s.current(), { kind: "scope-mode", mode: "v1", requestId: writerId(903) });
    after = await fullState(s); return structuredClone(s.raw);
  });
  assert.equal(await s.worker(client).processConsumption(s.id), "stale"); assert.equal(s.counts().posts, 0); assert.deepEqual(await fullState(s), after);
});
test("worker ambiguous in-flight POST followed by freeze cannot bypass through reconciliation or review", async () => {
  const s = await setup(); let after: unknown;
  const client = s.play(async () => { s.consumed(); await freeze(s, "scope"); after = await fullState(s); throw Error("private-provider-outcome"); });
  assert.equal(await s.worker(client).processConsumption(s.id), "stale"); assert.deepEqual(await fullState(s), after);
  assert.deepEqual(s.counts(), { gets: 1, posts: 1, unwraps: 1 });
});

test("worker lease expires during fence read: no Google dispatch, no cleanup mutation", async () => {
  const s = await setup(); const original = s.db.runTransaction.bind(s.db); let snapshots = 0;
  s.db.runTransaction = ((body: (tx: Transaction) => Promise<unknown>, options: any) => original(async (tx) => {
    if (options?.readOnly && ++snapshots === 4) {
      const get = tx.getAll.bind(tx); tx.getAll = (async (...refs: any[]) => { const docs = await (get as any)(...refs); s.advance(LEASE_MS); return docs; }) as typeof tx.getAll;
    } return body(tx);
  }, options)) as typeof s.db.runTransaction;
  try { assert.equal(await s.worker().processConsumption(s.id), "stale"); } finally { s.db.runTransaction = original; }
  assert.equal(s.counts().gets, 0); assert.equal(s.counts().posts, 0); assert.equal((await s.ref.get()).get("state"), "pending");
});

for (const field of ["purchase", "outbox"] as const) test(`worker corrupt ${field} UID quarantines only the trusted scope before KMS/Play`, async () => {
  const s = await setup(); const before = await s.current();
  await s.db.doc(`${field === "purchase" ? "purchases" : "consumptionOutbox"}/${s.id}`).update({ uid: "untrusted-owner" });
  assert.equal(await s.worker().processConsumption(s.id), "review_required"); assert.deepEqual(s.counts(), { gets: 0, posts: 0, unwraps: 0 });
  assert.equal((await s.current()).scope!.control.eligibilityVersion, before.scope!.control.eligibilityVersion + 2);
});
test("worker unknown jobs and restarted composition without targets are bounded non-mutating skips", async () => {
  const s = await setup(); const before = await fullState(s);
  const unknown = s.worker(undefined, undefined, () => undefined);
  assert.equal(await unknown.processConsumption(s.id), "skipped"); assert.deepEqual(await unknown.processDueBatch(100), ["skipped"]);
  assert.deepEqual(await fullState(s), before); assert.deepEqual(s.counts(), { gets: 0, posts: 0, unwraps: 0 });
  assert.equal(await s.worker().processConsumption(s.id), "consumed");
});

for (const ackLost of [false, true]) test(`worker real settlement ${ackLost ? "durable lost ACK" : "pre-commit abort"} distinguishes provider/durable state`, async () => {
  const s = await setup(); const before = await s.current(); const original = s.db.runTransaction.bind(s.db); let armed = false; let reached = 0; let committedState: unknown;
  s.db.runTransaction = ((body: (tx: Transaction) => Promise<unknown>, options: any) => {
    if (!armed || options?.readOnly) return original(body, options);
    if (ackLost) return original(async (tx) => { const result = await body(tx); reached++; return result; }, options).then(async () => {
      armed = false; committedState = await fullState(s); throw Error(syntheticToken + "private-lost-ack");
    });
    return original(async (tx) => { await body(tx); reached++; throw Error(syntheticToken + "private-abort"); }, options);
  }) as typeof s.db.runTransaction;
  const client = s.play(async () => { s.consumed(); armed = true; return { status: 204, data: "" }; });
  try {
    if (ackLost) assert.equal(await s.worker(client).processConsumption(s.id), "stale");
    else await assert.rejects(s.worker(client).processConsumption(s.id), (e: unknown) => e instanceof VerificationError && !e.stack?.includes(syntheticToken));
  } finally { s.db.runTransaction = original; }
  assert.equal(s.counts().posts, 1); assert(reached > 0);
  assert.equal((await s.current()).scope!.control.eligibilityVersion, before.scope!.control.eligibilityVersion + (ackLost ? 2 : 1));
  if (ackLost) { assert.equal(reached, 1); assert.equal((await s.ref.get()).get("state"), "consumed"); assert.deepEqual(await fullState(s), committedState); }
  else { assert.equal((await s.ref.get()).get("state"), "pending"); s.advance(LEASE_MS); assert.equal(await s.worker().processConsumption(s.id), "consumed"); }
  assert.equal(await s.worker().processConsumption(s.id), "skipped"); assert.equal(s.counts().posts, 1);
});

test("worker registered 8th ambiguous POST and three crash reconciliations never start a ninth POST", async () => {
  const s = await setup(); await s.ref.update({ attempts: 7 });
  const client = s.play(async () => { throw { response: { status: 500 } }; });
  assert.equal(await s.worker(client).processConsumption(s.id), "review_required"); assert.equal(s.counts().posts, 1);
  assert.equal((await s.ref.get()).get("attempts"), 8); assert.equal(await s.worker(client).processConsumption(s.id), "skipped");
});

for (const field of ["policyControl", "policyRegistration", "policyEnrollment", "scopeControl", "scopeRegistration", "scopeEnrollment"] as const) {
  for (const corrupt of [false, true]) test(`worker dispatch ${corrupt ? "corrupt" : "missing"} ${field} cannot fall back or quarantine around controls`, async () => {
    const s = await setup(); let after: unknown;
    const keys = { ...s.keys, async unwrap(bytes: Uint8Array, version: string) {
      const value = await s.keys.unwrap(bytes, version); const ref = s.db.doc(s.fence.paths[field]);
      if (corrupt) await ref.update({ mode: "v2" }); else await ref.delete(); after = await fullState(s); return value;
    } };
    assert.equal(await s.worker(undefined, keys).processConsumption(s.id), "stale");
    assert.deepEqual(await fullState(s), after); assert.deepEqual(s.counts(), { gets: 0, posts: 0, unwraps: 1 });
  });
}
test("worker exhausted reconciliation never unwraps or calls provider and cannot exceed 8+3", async () => {
  const s = await setup(); await s.ref.update({ attempts: 8, reconciliationAttempts: 3 });
  assert.equal(await s.worker().processConsumption(s.id), "skipped"); assert.equal((await s.ref.get()).get("state"), "review_required");
  assert.deepEqual(s.counts(), { gets: 0, posts: 0, unwraps: 0 });
});
test("worker terminal receipt cannot repair a deleted settlement by replaying a claim", async () => {
  const s = await setup(); assert.equal(await s.worker().processConsumption(s.id), "consumed");
  const before = await fullState(s); await s.ref.delete(); assert.equal(await s.worker().processConsumption(s.id), "skipped");
  assert.equal((await s.ref.get()).exists, false); assert.deepEqual(await writerState(s.db), before[1]); assert.equal(s.counts().posts, 1);
});
