import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { Firestore, Transaction } from "firebase-admin/firestore";
import { ShadowFundingMigration } from "../src/shadow_funding_migration.js";
import { FundingIndexError, INDEX_BUDGET } from "../src/funding_index_contracts.js";
import type { MigrationJob } from "../src/funding_index_contracts.js";
import { createWalletDatabase } from "../src/verification_contracts.js";
import { clearEmulator, configureLegacyWriters, deployment, principal } from "./verification-fixtures.js";
import { registeredWriters, writerId as id, writerState } from "./financial_writer_fixtures.js";
import { financeSnapshot, request, seedCatalog } from "./paid_unlock_fixtures.js";
import { measureWriter } from "./financial_writer_metrics.js";
const databases: Firestore[] = []; beforeEach(clearEmulator);
afterEach(async () => { for (const db of databases.splice(0)) await db.terminate(); });
async function setup() {
  const s = await registeredWriters(); databases.push(s.db); let now = Date.now();
  const m = new ShadowFundingMigration(s.db, s.owner, deployment, () => now);
  const path = `${m.namespace}/generations/${id(50)}`;
  return { ...s, m, path, begin: () => m.begin(id(50)), job: async () => (await s.db.doc(path).get()).data() as MigrationJob,
    advance: () => { now += INDEX_BUDGET.leaseMs; }, next: () => new ShadowFundingMigration(s.db, s.owner, deployment, () => now) };
}
type Setup = Awaited<ReturnType<typeof setup>>;
const code = (v: string) => (e: unknown) => e instanceof FundingIndexError && e.code === v;
async function prepared(s: Setup) { const lease = await s.begin(); await s.m.capture(lease); await s.m.build(lease); return lease; }
async function unchanged(s: Setup, action: () => Promise<unknown>) {
  const before = [await financeSnapshot(s.db), await writerState(s.db)]; await assert.rejects(action());
  assert.deepEqual([await financeSnapshot(s.db), await writerState(s.db)], before);
}
/** A single-source publish has state + source prepay/settle + enumeration prepay/settle + final CAS.
 * Inject before opening the sixth SDK transaction; assertions prove the intended boundary was reached. */
function finalBoundary(s: Setup, before?: () => Promise<void>, alter?: (j: MigrationJob) => void, lostAck = false, ordinal = 6) {
  const run = s.db.runTransaction.bind(s.db); let calls = 0; let fired = false;
  s.db.runTransaction = (async (body: (tx: Transaction) => Promise<unknown>, options: { readOnly?: boolean }) => {
    const final = !options?.readOnly && ++calls === ordinal;
    if (final) { fired = true; if (before) await before(); }
    const result = await run(async (tx) => {
      const get = tx.getAll.bind(tx);
      if (final && alter) tx.getAll = (async (...refs: Parameters<typeof tx.getAll>) => {
        const docs = await get(...refs);
        if (refs.length === 2 && docs[1]!.ref.path === s.path) {
          const j = docs[1]!.data() as MigrationJob; alter(j);
          return [docs[0]!, { data: () => j } as typeof docs[1]];
        } return docs;
      }) as typeof tx.getAll;
      return body(tx);
    }, options);
    if (final && lostAck) throw new Error("synthetic durable publication ACK loss"); return result;
  }) as typeof s.db.runTransaction;
  return () => { s.db.runTransaction = run; assert.equal(fired, true); assert.ok(calls >= ordinal); };
}
test("migration registered capability required; unknown and explicit legacy cannot begin", async () => {
  for (const legacy of [false, true]) {
    const db = createWalletDatabase(deployment); databases.push(db); if (legacy) await configureLegacyWriters(db);
    const m = new ShadowFundingMigration(db, await principal(), deployment);
    await assert.rejects(m.begin(id(50))); assert.equal((await db.doc(m.namespace).get()).exists, false);
  }
});
test("migration normal shadow flow writes no financial control, sentinel or receipt", async () => {
  const s = await setup(); const before = [await writerState(s.db), await financeSnapshot(s.db)];
  const begin = await measureWriter(s.db, s.begin); assert.equal(begin.metrics.calls, 14); assert.equal(begin.metrics.writes, 2);
  const c = (await s.job()).financial; const seal = await measureWriter(s.db, () => s.m.capture(begin.result));
  const build = await measureWriter(s.db, () => s.m.build(begin.result));
  const publish = await measureWriter(s.db, () => s.m.publish(begin.result));
  const result = publish.result; assert.equal(result.phase, "PUBLISHED"); assert.deepEqual(result.financial, c);
  assert.deepEqual([await writerState(s.db), await financeSnapshot(s.db)], before);
  const pointer = (await s.db.doc(s.m.namespace).get()).get("published");
  assert.equal(pointer.format, 2); assert.deepEqual(pointer.financial, c); assert.equal(pointer.seal, result.capture!.confirmation!.digest);
  assert.equal(pointer.authority, "none"); assert.equal(pointer.trustedRoot, false); assert.equal(pointer.freshness, "unclaimed");
  console.log("MIGRATION_METRICS " + JSON.stringify({ begin: begin.metrics, capture: seal.metrics, build: build.metrics, publish: publish.metrics,
    durable: { reads: result.reads, writes: result.writes, bytes: result.bytes, documents: result.documents } }));
});
for (const field of ["policyControl", "policyRegistration", "policyEnrollment", "scopeControl", "scopeRegistration", "scopeEnrollment"] as const) {
  for (const missing of [false, true]) test(`migration ${missing ? "missing" : "corrupt"} ${field} never qualifies`, async () => {
    const s = await setup(); const lease = await s.begin(); const ref = s.db.doc(s.fence.paths[field]);
    if (missing) await ref.delete(); else await ref.update({ unexpected: true });
    const c = (await s.job()).financial; await unchanged(s, () => s.m.capture(lease));
    assert.deepEqual((await s.job()).financial, c); assert.equal((await s.db.doc(s.m.namespace).get()).get("published"), null);
  });
}
for (const target of ["policy", "scope"] as const) {
  test(`migration ${target} freeze and thaw never refresh C on resume`, async () => {
    const s = await setup(); const lease = await s.begin(); const initial = await s.job();
    await s.fence.change(await s.current(), { kind: target === "policy" ? "policy-mode" : "scope-mode", requestId: id(60), mode: "frozen" });
    await unchanged(s, () => s.m.capture(lease)); s.advance(); await unchanged(s, () => s.next().begin(id(50)));
    await s.fence.change(await s.current(), { kind: target === "policy" ? "policy-mode" : "scope-mode", requestId: id(61), mode: "v1" });
    await unchanged(s, () => s.next().begin(id(50))); assert.deepEqual((await s.job()).financial, initial.financial);
    assert.equal((await s.job()).epoch, initial.epoch);
  });
  test(`migration ${target} same-value revision ABA rejects historical C`, async () => {
    const s = await setup(); const lease = await s.begin(); const saved = await s.current();
    const batch = s.db.batch();
    for (const p of [s.fence.paths[target === "policy" ? "policyControl" : "scopeControl"], s.fence.paths[target === "policy" ? "policyRegistration" : "scopeRegistration"]]) batch.update(s.db.doc(p), { eligibilityVersion: 2 });
    await batch.commit(); const restore = s.db.batch();
    for (const p of [s.fence.paths[target === "policy" ? "policyControl" : "scopeControl"], s.fence.paths[target === "policy" ? "policyRegistration" : "scopeRegistration"]]) restore.set(s.db.doc(p), saved[target]!.control);
    await restore.commit(); assert.notEqual((await s.current())[target]!.revision, saved[target]!.revision);
    await unchanged(s, () => s.m.capture(lease));
  });
}
for (const phase of ["CAPTURING", "SEALED", "VERIFIED"] as const) test(`migration financial credit invalidates ${phase} without rebinding C`, async () => {
  const s = await setup(); const lease = await s.begin();
  if (phase !== "CAPTURING") await s.m.capture(lease); if (phase === "VERIFIED") await s.m.build(lease);
  const before = await s.job(); await s.credit();
  for (const action of [() => s.m.capture(lease), () => s.m.build(lease), () => s.m.publish(lease)]) await unchanged(s, action);
  s.advance(); await unchanged(s, () => s.next().begin(id(50)));
  assert.deepEqual((await s.job()).financial, before.financial); assert.equal((await s.db.doc(s.m.namespace).get()).get("published"), null);
});
test("migration new zero-debit receipt invalidates even unchanged wallet version", async () => {
  const s = await setup(); await seedCatalog(s.db); const lease = await prepared(s); const before = await s.job();
  const outcome = await s.service.purchase(s.owner, request()); assert.equal(outcome.historicalOutcome.outcome, "insufficient-balance");
  await unchanged(s, () => s.m.publish(lease)); assert.equal((await s.job()).head!.checkpoint.walletVersion, before.head!.checkpoint.walletVersion);
});
test("migration legacy job inspect is read-only; begin/capture/build/publish cannot upgrade it", async () => {
  const s = await setup(); const lease = await s.begin(); const { financial, parent, ...legacy } = await s.job();
  await s.db.doc(s.path).set({ ...legacy, format: 1 }); const before = (await s.db.doc(s.path).get()).data();
  assert.equal((await s.m.inspect(id(50))).format, 1);
  for (const action of [s.begin, () => s.m.capture(lease), () => s.m.build(lease), () => s.m.publish(lease)]) await assert.rejects(action());
  assert.deepEqual((await s.db.doc(s.path).get()).data(), before); assert.equal((await s.db.doc(s.m.namespace).get()).get("published"), null);
});
test("migration reclaimed lease preserves complete financial C, original time and confirmation", async () => {
  const s = await setup(); const lease = await s.begin(); await s.m.capture(lease); const old = await s.job(); s.advance();
  const n = s.next(); const next = await n.begin(id(50)); assert.ok(next.epoch > lease.epoch);
  await assert.rejects(s.m.build(lease), code("shadow-index-fenced")); await n.build(next); await n.publish(next);
  const result = await s.job(); assert.deepEqual(result.financial, old.financial); assert.deepEqual(result.capture, old.capture);
  assert(result.readTime!.isEqual(old.readTime!)); assert.equal(result.started, old.started);
});
test("migration writer commits before final publication CAS: no pointer or financial cleanup writes", async () => {
  const s = await setup(); const lease = await prepared(s); const done = finalBoundary(s, async () => { await s.credit(); });
  try { await assert.rejects(s.m.publish(lease), code("shadow-index-stale")); } finally { done(); }
  assert.equal((await s.db.doc(s.m.namespace).get()).get("published"), null); assert.equal((await s.job()).phase, "VERIFIED");
});
test("migration publication commits before writer: historical pointer stays unclaimed and replay fails", async () => {
  const s = await setup(); const lease = await prepared(s); await s.m.publish(lease);
  const pointer = (await s.db.doc(s.m.namespace).get()).get("published"); await s.credit();
  assert.notDeepEqual((await s.current()).scope, pointer.financial.scope);
  await unchanged(s, () => s.m.publish(lease)); assert.deepEqual((await s.db.doc(s.m.namespace).get()).get("published"), pointer);
});
for (const fault of ["plan", "parent", "seal", "root", "financial"] as const) test(`migration final CAS rejects changed externally validated ${fault}`, async () => {
  const s = await setup(); const lease = await prepared(s); const before = await s.job();
  const done = finalBoundary(s, undefined, (j) => {
    if (fault === "plan") j.plan = [...j.plan].reverse();
    if (fault === "parent") j.parent = id(999);
    if (fault === "seal") j.capture!.token = id(999);
    if (fault === "root") j.head!.lotsDigest = id(999);
    if (fault === "financial") Object.assign(j.financial!.scope!.control, { eligibilityVersion: j.financial!.scope!.control.eligibilityVersion + 1 });
  });
  try { await assert.rejects(s.m.publish(lease)); } finally { done(); }
  const result = await s.job(); assert.deepEqual(result.financial, before.financial);
  assert.equal((await s.db.doc(s.m.namespace).get()).get("published"), null);
});
test("migration durable publication ACK loss recovers by inspection without reconstructing authority", async () => {
  const s = await setup(); const lease = await prepared(s); const done = finalBoundary(s, undefined, undefined, true);
  try { await assert.rejects(s.m.publish(lease), code("shadow-index-unavailable")); } finally { done(); }
  const recovered = await s.next().inspect(id(50)); assert.equal(recovered.phase, "PUBLISHED");
  const pointer = (await s.db.doc(s.m.namespace).get()).get("published"); assert.equal(pointer.seal, recovered.capture!.confirmation!.digest);
  await s.m.publish(lease); assert.deepEqual((await s.db.doc(s.m.namespace).get()).get("published"), pointer);
});
test("migration metadata cannot rebind a retained trusted capability to fresh financial state", async () => {
  const s = await setup(); const lease = await s.begin(); const old = await s.job(); await s.credit();
  await s.db.doc(s.path).update({ financial: await s.current() });
  await unchanged(s, () => s.m.capture(lease)); assert.equal((await s.db.doc(s.m.namespace).get()).get("published"), null);
  assert.notDeepEqual((await s.job()).financial, old.financial);
});

for (const target of ["policy", "scope"] as const) for (const field of ["registrationId", "epoch", "eligibilityVersion", "revision"] as const) {
  test(`migration stored ${target} ${field} cannot replace immutable C during lease recovery`, async () => {
    const s = await setup(); await s.begin(); const j = await s.job(); const value = j.financial![target]!;
    if (field === "revision") Object.assign(value, { revision: "1800000000:000000001" });
    else Object.assign(value.control, { [field]: field === "registrationId" ? id(999) : value.control[field] + 1 });
    await s.db.doc(s.path).update({ financial: j.financial }); s.advance();
    const before = (await s.db.doc(s.path).get()).data(); await unchanged(s, () => s.next().begin(id(50)));
    assert.deepEqual((await s.db.doc(s.path).get()).data(), before);
  });
}
test("migration financial mutation after timely seal ACK cannot manufacture confirmation", async () => {
  const s = await setup(); const lease = await s.begin(); const run = s.db.runTransaction.bind(s.db); let fired = false;
  s.db.runTransaction = (async (body: (tx: Transaction) => Promise<unknown>, options: { readOnly?: boolean }) => {
    const result = await run(body, options) as { j?: MigrationJob };
    if (!fired && result?.j?.phase === "SEALED" && !result.j.capture!.confirmation) { fired = true; await s.credit(); }
    return result;
  }) as typeof s.db.runTransaction;
  try { await assert.rejects(s.m.capture(lease), code("shadow-index-stale")); } finally { s.db.runTransaction = run; }
  assert.equal(fired, true); assert.equal((await s.job()).phase, "SEALED"); assert.equal((await s.job()).capture!.confirmation, null);
  await unchanged(s, () => s.m.build(lease)); await unchanged(s, () => s.m.publish(lease));
});
test("migration financial mutation after node validation blocks VERIFIED transition", async () => {
  const s = await setup(); const lease = await s.begin(); await s.m.capture(lease);
  const done = finalBoundary(s, async () => { await s.credit(); }, undefined, false, 7);
  try { await assert.rejects(s.m.build(lease), code("shadow-index-stale")); } finally { done(); }
  assert.equal((await s.job()).phase, "SEALED"); assert.equal((await s.db.doc(s.m.namespace).get()).get("published"), null);
});
test("migration final lease expiry after financial reads prevents atomic publication", async () => {
  const s = await setup(); const lease = await prepared(s); const run = s.db.runTransaction.bind(s.db); let checks = 0; let fired = false;
  s.db.runTransaction = (async (body: (tx: Transaction) => Promise<unknown>, options: { readOnly?: boolean }) => run(async (tx) => {
    const get = tx.getAll.bind(tx); tx.getAll = (async (...refs: Parameters<typeof tx.getAll>) => {
      const docs = await get(...refs);
      if (refs.length === 6 && ++checks === 2) { fired = true; s.advance(); } return docs;
    }) as typeof tx.getAll; return body(tx);
  }, options)) as typeof s.db.runTransaction;
  try { await assert.rejects(s.m.publish(lease), code("shadow-index-fenced")); } finally { s.db.runTransaction = run; }
  assert.equal(fired, true); assert.equal((await s.db.doc(s.m.namespace).get()).get("published"), null);
});
test("migration new fenced generation retains a legacy pointer solely as historical parent", async () => {
  const s = await setup(); const lease = await prepared(s); await s.m.publish(lease);
  const pointer = (await s.db.doc(s.m.namespace).get()).get("published");
  const { format, financial, seal, parent, ...legacy } = pointer;
  await s.db.doc(s.m.namespace).update({ published: legacy }); const oldNodes = (await s.db.collection(s.path + "/nodes").get()).docs.map((d) => [d.id, d.data(), d.updateTime]);
  s.advance(); const n = s.next(); const next = await n.begin(id(51)); await n.capture(next); await n.build(next); const result = await n.publish(next);
  assert.match(result.parent!, /^[a-f0-9]{64}$/u); assert.equal(result.format, 2);
  assert.deepEqual((await s.db.collection(s.path + "/nodes").get()).docs.map((d) => [d.id, d.data(), d.updateTime]), oldNodes);
});
