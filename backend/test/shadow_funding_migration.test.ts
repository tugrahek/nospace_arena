import { issueWorkerTarget } from "../src/financial_writer_fence.js";
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { Firestore } from "firebase-admin/firestore";
import { registeredWriters } from "./financial_writer_fixtures.js";
import { Timestamp } from "firebase-admin/firestore";
import { ShadowFundingMigration } from "../src/shadow_funding_migration.js";
import { FundingIndexError, INDEX_BUDGET } from "../src/funding_index_contracts.js";
import { assertShadowEmulator } from "../src/shadow_funding_snapshot.js";
import { creditVerifiedPurchase } from "../src/credit.js";
import { PaidUnlockService } from "../src/paid_unlock_service.js";
import { ConsumptionOutboxStore } from "../src/consumption_outbox.js";
import { createWalletDatabase } from "../src/verification_contracts.js";
import { clearEmulator, deployment, principal } from "./verification-fixtures.js";
import { financeSnapshot, fixtureCatalog, request, seedCatalog, seedFunding } from "./paid_unlock_fixtures.js";

let db: Firestore; const id = (n = 1) => n.toString(16).padStart(64, "0"); let now: number;
beforeEach(async () => { await clearEmulator(); db = (await registeredWriters(["good-a", "good-b"])).db; now = Date.now(); });
afterEach(() => db.terminate());
const code = (name: string) => (e: unknown) => e instanceof FundingIndexError && e.code === name;
const make = async (token = "good-a") => new ShadowFundingMigration(db, await principal(token), deployment, () => now);
const ref = (m: ShadowFundingMigration, n = 1) => db.doc(`${m.namespace}/generations/${id(n)}`);
async function prepare(count = 1, n = 1) {
  await seedFunding(db, count); const m = await make(); const lease = await m.begin(id(n));
  await m.capture(lease); await m.build(lease); return { m, lease };
}
test("shadow emulator publishes only a complete same-snapshot index without financial writes", async () => {
  await seedFunding(db, 33); const before = await financeSnapshot(db); const m = await make(); const lease = await m.begin(id());
  const sealed = await m.capture(lease); assert.equal(sealed.phase, "SEALED"); assert.equal(sealed.head!.checkpoint.counts.fundingLots, 33);
  await m.build(lease); const result = await m.publish(lease);
  assert.equal(result.phase, "PUBLISHED"); assert.equal(result.authority, "none"); assert.equal(result.trustedRoot, false);
  assert.equal(result.freshness, "unclaimed"); assert.deepEqual(await financeSnapshot(db), before);
  const pointer = (await db.doc(m.namespace).get()).get("published"); assert.equal(pointer.id, id()); assert.equal(pointer.authority, "none");
});
test("shadow emulator successful spend keeps exhausted sources and original refund allocation links", async () => {
  await seedCatalog(db, fixtureCatalog(500)); await seedFunding(db, 2);
  await new PaidUnlockService(db, deployment).purchase(await principal(), request()); const before = await financeSnapshot(db);
  const m = await make(); const lease = await m.begin(id()); await m.capture(lease); const result = await m.build(lease); await m.publish(lease);
  assert.equal(result.sources!.count, 2); assert.equal(result.active!.count, 1); assert.equal(result.sources!.allocated, 500);
  assert.equal(result.head!.checkpoint.counts.spendAllocations, 1); assert.deepEqual(await financeSnapshot(db), before);
});
test("shadow emulator resume after capture crash retains snapshot and cumulative charges", async () => {
  await seedFunding(db, 33); const first = await make(); const lease = await first.begin(id()); const partial = await first.capture(lease, 1);
  assert.equal(partial.phase, "CAPTURING"); const oldTime = partial.readTime; now += INDEX_BUDGET.leaseMs;
  const second = await make(); const next = await second.begin(id()); assert.ok(next.epoch > lease.epoch);
  await assert.rejects(first.capture(lease), code("shadow-index-fenced"));
  const sealed = await second.capture(next); assert.ok(sealed.readTime!.isEqual(oldTime!)); assert.ok(sealed.reads > partial.reads);
  assert.ok(sealed.writes > partial.writes); await second.build(next); await second.publish(next);
});
test("shadow emulator sealed build resumes after expiry without rereading financial history", async () => {
  await seedFunding(db, 33); const m = await make(); const lease = await m.begin(id()); await m.capture(lease);
  const partial = await m.build(lease, 1); assert.equal(partial.phase, "SEALED");
  now += INDEX_BUDGET.captureMs + 1; const second = await make(); const next = await second.begin(id());
  const result = await second.build(next); assert.equal(result.phase, "VERIFIED"); assert.ok(result.bytes > partial.bytes);
  await second.publish(next);
});
test("shadow emulator repeated publication is idempotent and older verified generations survive", async () => {
  const { m, lease } = await prepare(2); await m.publish(lease); const original = (await ref(m).collection("nodes").get()).docs.map((d) => [d.id, d.data(), d.updateTime]);
  const pointer = (await db.doc(m.namespace).get()).get("published"); await m.publish(lease);
  assert.deepEqual((await db.doc(m.namespace).get()).get("published"), pointer);
  now += INDEX_BUDGET.leaseMs; const newer = await make(); const next = await newer.begin(id(2)); await newer.capture(next); await newer.build(next); await newer.publish(next);
  assert.deepEqual((await ref(m).collection("nodes").get()).docs.map((d) => [d.id, d.data(), d.updateTime]), original);
  assert.equal((await ref(m).get()).get("phase"), "PUBLISHED");
  await assert.rejects(m.publish(lease), code("shadow-index-fenced"));
});
test("shadow emulator stale candidate cannot replace a newer published root after lease reclamation", async () => {
  const { m, lease } = await prepare(); now += INDEX_BUDGET.leaseMs;
  const newer = await make(); const next = await newer.begin(id(2)); await newer.capture(next); await newer.build(next); await newer.publish(next);
  const pointer = (await db.doc(m.namespace).get()).get("published"); now += INDEX_BUDGET.leaseMs;
  const old = await make(); await assert.rejects(old.begin(id()), code("shadow-index-stale"));
  await assert.rejects(m.publish(lease), code("shadow-index-fenced")); assert.deepEqual((await db.doc(m.namespace).get()).get("published"), pointer);
});
test("shadow emulator competing builders have one durable owner and old publishers are fenced", async () => {
  await seedFunding(db); const a = await make(); const b = await make();
  const claims = await Promise.allSettled([a.begin(id()), b.begin(id())]); const passed = claims.filter((r) => r.status === "fulfilled");
  assert.ok(passed.length <= 1); // Single-attempt lock contention may abort both; no implicit retries or writes are assumed.
  const winner = claims[0]!.status === "fulfilled" || !passed.length ? a : b; const loser = winner === a ? b : a;
  const lease = passed.length ? (passed[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof a.begin>>>).value : await winner.begin(id());
  await winner.capture(lease); await winner.build(lease); now += INDEX_BUDGET.leaseMs;
  const next = await loser.begin(id()); await assert.rejects(winner.publish(lease), code("shadow-index-fenced"));
  await loser.publish(next);
});
for (const fault of ["node amount", "missing node", "orphan node", "foreign source", "source digest"]) {
  test(`shadow emulator quarantines ${fault} and preserves the previous root`, async () => {
    const { m, lease } = await prepare(2); await m.publish(lease); const previous = (await db.doc(m.namespace).get()).get("published");
    now += INDEX_BUDGET.leaseMs; const newer = await make(); const next = await newer.begin(id(2)); await newer.capture(next); await newer.build(next);
    const node = db.doc(`${ref(newer, 2).path}/nodes/sources_0_0000`); const data = (await node.get()).data()!;
    if (fault === "node amount") await node.update({ available: 1 });
    if (fault === "missing node") await node.delete();
    if (fault === "orphan node") await ref(newer, 2).collection("nodes").doc("orphan").create(data);
    if (fault === "foreign source") { data.lots[0].uid = "foreign"; await node.set(data); }
    if (fault === "source digest") await ref(newer, 2).update({ "head.lotsDigest": "0".repeat(64) });
    await assert.rejects(newer.publish(next)); assert.equal((await ref(newer, 2).get()).get("phase"), "QUARANTINED");
    assert.deepEqual((await db.doc(m.namespace).get()).get("published"), previous); assert.equal((await ref(newer, 2).collection("nodes").get()).empty, false);
  });
}
test("shadow emulator changed existing capture chunk is quarantined rather than overwritten", async () => {
  await seedFunding(db, 33); const m = await make(); const lease = await m.begin(id()); await m.capture(lease, 1);
  const node = ref(m).collection("nodes").doc("sources_0_0000"); await node.update({ original: 1 });
  await assert.rejects(m.capture(lease), code("shadow-index-conflict")); assert.equal((await node.get()).get("original"), 1);
  assert.equal((await ref(m).get()).get("phase"), "QUARANTINED");
});
for (const key of ["reads", "writes", "bytes", "documents"] as const) {
  test(`shadow emulator persisted ${key} cannot be reset by process resume`, async () => {
    await seedFunding(db); const m = await make(); await m.begin(id()); await ref(m).update({ [key]: INDEX_BUDGET[key] });
    const before = (await ref(m).get()).data(); now += INDEX_BUDGET.leaseMs; const other = await make();
    if (key === "documents") await ref(m).update({ documents: INDEX_BUDGET.documents + 1 });
    await assert.rejects(other.begin(id()), code("shadow-index-budget"));
    if (key !== "documents") assert.deepEqual((await ref(m).get()).data(), before);
  });
}
test("shadow emulator incomplete capture expiry never changes the pinned readTime or publishes", async () => {
  await seedFunding(db); const m = await make(); const lease = await m.begin(id());
  const old = Timestamp.fromMillis(Date.now() - INDEX_BUDGET.captureMs - 1000); await ref(m).update({ readTime: old });
  await assert.rejects(m.capture(lease), code("shadow-index-expired"));
  assert.ok((await ref(m).get()).get("readTime").isEqual(old)); assert.equal((await db.doc(m.namespace).get()).get("published"), null);
});
test("shadow emulator namespace isolation and transport guards reject production configuration before IO", async () => {
  const a = await make(); const b = await make("good-b"); assert.notEqual(a.namespace, b.namespace);
  await a.begin(id()); assert.equal((await db.doc(b.namespace).get()).exists, false);
  const user = await principal(); const host = process.env.FIRESTORE_EMULATOR_HOST; delete process.env.FIRESTORE_EMULATOR_HOST;
  let unbound: ReturnType<typeof createWalletDatabase> | undefined;
  try {
    assert.throws(() => assertShadowEmulator(db, user, deployment), code("shadow-index-emulator-only"));
    unbound = createWalletDatabase(deployment);
  } finally { process.env.FIRESTORE_EMULATOR_HOST = host; }
  assert.throws(() => new ShadowFundingMigration(unbound!, user, deployment), code("shadow-index-emulator-only"));
  await unbound!.terminate(); assert.throws(() => { (a as { namespace: string }).namespace = "wallets/owner-a"; });
  assert.equal((await db.doc("wallets/owner-a").get()).exists, false);
});
test("shadow emulator concurrent credit/spend/review cannot make a historical root claim current freshness", async () => {
  await seedCatalog(db); const ids = await seedFunding(db, 2); const m = await make(); const lease = await m.begin(id());
  await m.capture(lease); const version = (await ref(m).get()).get("head.checkpoint.walletVersion");
  await creditVerifiedPurchase(db, { uid: "owner-a", packageName: "com.tugrahek.nospace", purchaseToken: "synthetic-shadow-concurrent",
    sku: "coins_500", quantity: 1, environment: "test", accountBinding: "synthetic-binding", purchaseState: "purchased",
    verifiedAt: Timestamp.now(), acknowledgementDeadlineAt: Timestamp.fromMillis(Date.now() + 3600000) });
  await new PaidUnlockService(db, deployment).purchase(await principal(), request());
  const target = issueWorkerTarget(db, await principal(), deployment, ids[0]!);
  const worker = new ConsumptionOutboxStore(db, deployment, () => Timestamp.fromMillis(Date.now()), () => 0,
    (job) => job === ids[0] ? target : undefined); const work = await worker.claim(ids[0]!);
  assert.ok(work); assert.equal(await worker.finish(work, "review_required"), true);
  const before = await financeSnapshot(db); await assert.rejects(m.build(lease), code("shadow-index-stale"));
  await assert.rejects(m.publish(lease), code("shadow-index-stale")); const result = await m.inspect(id());
  assert.equal((await db.doc(m.namespace).get()).get("published"), null);
  assert.equal(result.head!.checkpoint.walletVersion, version); assert.equal(result.freshness, "unclaimed");
  assert.ok((await db.doc("wallets/owner-a").get()).get("version") > version); assert.deepEqual(await financeSnapshot(db), before);
  now += INDEX_BUDGET.leaseMs; const n = await make(); const next = await n.begin(id(2)); await assert.rejects(n.capture(next));
});
test("shadow emulator financial snapshot is pinned even when credit commits between capture pages", async () => {
  await seedFunding(db, 33); const m = await make(); const lease = await m.begin(id()); await m.capture(lease, 1);
  await creditVerifiedPurchase(db, { uid: "owner-a", packageName: "com.tugrahek.nospace", purchaseToken: "synthetic-shadow-after-snapshot",
    sku: "coins_500", quantity: 1, environment: "test", accountBinding: "synthetic-binding", purchaseState: "purchased",
    verifiedAt: Timestamp.now(), acknowledgementDeadlineAt: Timestamp.fromMillis(Date.now() + 3600000) });
  const result = await m.inspect(id()); assert.equal(result.head!.checkpoint.counts.fundingLots, 33);
  await assert.rejects(m.capture(lease), code("shadow-index-stale"));
  await assert.rejects(m.build(lease), code("shadow-index-stale"));
  await assert.rejects(m.publish(lease), code("shadow-index-stale"));
  assert.equal((await db.doc(m.namespace).get()).get("published"), null);
});
test("shadow emulator measures 129-source migration beyond V1 without increasing financial limits", async (t) => {
  await seedFunding(db, 129); const m = await make(); const lease = await m.begin(id()); const start = performance.now();
  const sealed = await m.capture(lease); const captureMs = performance.now() - start;
  assert.ok(captureMs <= INDEX_BUDGET.captureMs); const snapshotAgeMs = Date.now() - sealed.readTime!.toMillis();
  await m.build(lease); const result = await m.publish(lease);
  assert.equal(result.sources!.count, 129); assert.ok(result.reads <= INDEX_BUDGET.reads && result.writes <= INDEX_BUDGET.writes);
  assert.ok(result.documents <= INDEX_BUDGET.documents && result.bytes <= INDEX_BUDGET.bytes);
  t.diagnostic(JSON.stringify({ scenario: "129-shadow-migration", reads: result.reads, writes: result.writes, documents: result.documents,
    chargedBytes: result.bytes, captureMs, snapshotAgeMs, elapsedMs: performance.now() - start, heapUsed: process.memoryUsage().heapUsed }));
});
test("shadow emulator rejects 2049 audited sources without publishing or changing financial state", async () => {
  await seedFunding(db, 2049); const before = await financeSnapshot(db); const m = await make(); const lease = await m.begin(id());
  await assert.rejects(m.capture(lease), code("shadow-index-budget"));
  assert.equal((await db.doc(m.namespace).get()).get("published"), null); assert.deepEqual(await financeSnapshot(db), before);
});
test("shadow emulator completed capture and build calls replay monotonically", async () => {
  const { m, lease } = await prepare(); await m.publish(lease);
  const pointer = (await db.doc(m.namespace).get()).get("published");
  assert.equal((await m.capture(lease)).phase, "PUBLISHED"); assert.equal((await m.build(lease)).phase, "PUBLISHED");
  assert.deepEqual((await db.doc(m.namespace).get()).get("published"), pointer);
  now += INDEX_BUDGET.leaseMs; const restarted = await make(); assert.equal((await restarted.inspect(id())).phase, "PUBLISHED");
});
test("shadow emulator full 2048-source boundary fits durable document and cumulative migration budgets", async (t) => {
  await seedFunding(db, 2048); const m = new ShadowFundingMigration(db, await principal(), deployment);
  const lease = await m.begin(id()); const start = performance.now();
  const sealed = await m.capture(lease); const captureMs = performance.now() - start;
  assert.ok(captureMs <= INDEX_BUDGET.captureMs); const snapshotAgeMs = Date.now() - sealed.readTime!.toMillis();
  await m.build(lease); const result = await m.publish(lease);
  assert.equal(result.sources!.count, 2048); assert.equal(result.active!.count, 2048);
  assert.ok(result.reads <= INDEX_BUDGET.reads && result.writes <= INDEX_BUDGET.writes && result.bytes <= INDEX_BUDGET.bytes);
  t.diagnostic(JSON.stringify({ scenario: "2048-shadow-migration", reads: result.reads, writes: result.writes, documents: result.documents,
    chargedBytes: result.bytes, captureMs, snapshotAgeMs, elapsedMs: performance.now() - start, heapUsed: process.memoryUsage().heapUsed }));
});
test("shadow emulator refused input byte reservation durably quarantines before any resume", async () => {
  await seedFunding(db, 33); const m = await make(); const lease = await m.begin(id());
  await ref(m).update({ bytes: INDEX_BUDGET.bytes - 131072 - 10000 });
  await assert.rejects(m.capture(lease), code("shadow-index-budget"));
  const stopped = await m.inspect(id()); assert.equal(stopped.phase, "QUARANTINED"); assert.ok(stopped.bytes <= INDEX_BUDGET.bytes);
  now += INDEX_BUDGET.leaseMs; const other = await make(); await assert.rejects(other.begin(id()), code("shadow-index-stale"));
  assert.deepEqual(await other.inspect(id()), stopped); assert.equal((await db.doc(m.namespace).get()).get("published"), null);
});
