import assert from "node:assert/strict";
import type { ReadWriteTransactionOptions, Transaction } from "firebase-admin/firestore";
import { after, beforeEach, test } from "node:test";
import { ShadowSegmentAllocation } from "../src/shadow_segment_allocation.js";
import { SegmentError, SEGMENT_BUDGET, segmentIntent } from "../src/fifo_segment_contracts.js";
import type { SegmentReceipt } from "../src/fifo_segment_contracts.js";
import { allocateSegments, generationCosts } from "../src/fifo_segments.js";
import { encodedBytes } from "../src/funding_index_contracts.js";
import { catalogDigest } from "../src/unlock_catalog.js";
import { PaidUnlockService } from "../src/paid_unlock_service.js";
import { clearEmulator, deployment, emulatorDatabase, principal } from "./verification-fixtures.js";
import { financeSnapshot, fixtureCatalog, request, seedCatalog, seedFunding } from "./paid_unlock_fixtures.js";
const db = emulatorDatabase(); beforeEach(clearEmulator); after(() => db.terminate());
async function prepare(count = 33, cost = 16001) {
  await seedFunding(db, count); const p = await principal(); const g = await ShadowSegmentAllocation.capture(db, p, deployment);
  return { p, g, service: new ShadowSegmentAllocation(db, p, deployment, g, fixtureCatalog(cost)) };
}
test("shadow emulator atomic >32-source allocation leaves every financial document unchanged", async () => {
  const { service, g } = await prepare(); const before = await financeSnapshot(db);
  const r = await service.allocate(request()); assert.equal(r.after, 16001); assert.equal(r.balance, 499);
  assert.equal(r.generation, g.generation); assert.equal(r.authority, "none"); assert.equal(r.trustedRoot, false);
  assert.equal((await db.doc(service.namespace).get()).get("cursor"), 16001);
  assert.deepEqual((await service.trace((await db.collection("wallets/owner-a/fundingLots").orderBy("creditedAt").get()).docs.sort((a, b) => a.id < b.id ? -1 : 1)[0]!.id)).map((m) => m.coins), [500]);
  assert.deepEqual(await financeSnapshot(db), before);
});
test("shadow emulator scope-wide request replay is stable across new generations; new allocation fails closed", async () => {
  const f = await prepare(); const r = await f.service.allocate(request());
  const newer = await ShadowSegmentAllocation.capture(db, f.p, deployment); assert.notEqual(newer.generation, f.g.generation);
  const other = new ShadowSegmentAllocation(db, f.p, deployment, newer, fixtureCatalog(16001));
  assert.deepEqual(await other.allocate(request()), r);
  await assert.rejects(other.allocate(request(2, "halt")), SegmentError);
  await assert.rejects(other.allocate({ ...request(), itemId: "halt" }), SegmentError);
  assert.equal((await db.doc(f.service.namespace).get()).get("cursor"), 16001);
});
test("shadow emulator proof binds full request and catalog even when prices match", async () => {
  const { service, g, p } = await prepare(33, 400); const before = await financeSnapshot(db);
  const proof = allocateSegments(g, 0, 0, 400, segmentIntent(service.namespace.split("/")[1]!, request(), catalogDigest(fixtureCatalog(400))));
  await assert.rejects(service.allocate(request(2, "halt"), proof), SegmentError);
  const r = await service.allocate(request(), proof); assert.equal(r.after, 400);
  const changed = new ShadowSegmentAllocation(db, p, deployment, g, fixtureCatalog(500));
  await assert.rejects(changed.allocate(request(2, "halt")), SegmentError);
  assert.deepEqual(await changed.allocate(request()), r); assert.deepEqual(await financeSnapshot(db), before);
});
test("shadow emulator sanitized errors never reflect rejected sensitive input", async () => {
  const { service } = await prepare(); const canary = "synthetic-private-input-canary";
  await assert.rejects(service.allocate({ ...request(), requestId: canary }), (e: unknown) =>
    e instanceof SegmentError && !String(e).includes(canary));
  assert.equal((await db.doc(service.namespace).get()).exists, false);
});
test("shadow emulator repeated request and already-owned retries never add receipts or debits", async () => {
  const { service } = await prepare(); const r = await service.allocate(request());
  for (let n = 0; n < 3; n++) assert.deepEqual(await service.allocate(request()), r);
  await assert.rejects(service.allocate(request(9)), SegmentError);
  assert.equal((await db.collection(`${service.namespace}/receipts`).get()).size, 1);
  assert.equal((await db.collection(`${service.namespace}/debits`).get()).size, 1);
});
test("shadow emulator concurrent requests cannot allocate overlapping prefixes", async () => {
  const { service } = await prepare(33, 9000);
  const result = await Promise.allSettled([service.allocate(request()), service.allocate(request(2, "halt"))]);
  const successes = result.filter((r) => r.status === "fulfilled").map((r) => (r as PromiseFulfilledResult<SegmentReceipt>).value);
  const state = (await db.doc(service.namespace).get()).data();
  assert.equal(state?.count ?? 0, successes.length); assert.equal(state?.cursor ?? 0, successes.reduce((n, r) => n + r.after - r.before, 0));
  assert.ok(result.every((r) => r.status === "fulfilled" || r.reason instanceof SegmentError));
  if (successes.length === 2) assert.equal([...successes].sort((a, b) => a.before - b.before)[0]!.after, [...successes].sort((a, b) => a.before - b.before)[1]!.before);
});
test("shadow emulator concurrent same request commits once or safely rejects contention", async () => {
  const { service } = await prepare();
  await Promise.allSettled([service.allocate(request()), service.allocate(request()), service.allocate(request())]);
  const r = await service.allocate(request()); assert.equal(r.sequence, 1);
  assert.equal((await db.collection(`${service.namespace}/receipts`).get()).size, 1);
});
for (const fault of ["missing-debit", "missing-grant", "corrupt-state", "wrong-proof", "old-version", "insufficient", "catalog"]) {
  test(`shadow emulator rejects ${fault} with no partial commits`, async () => {
    const { service, g } = await prepare();
    if (fault === "missing-debit" || fault === "missing-grant") {
      const r = await service.allocate(request());
      const path = fault === "missing-debit" ? "debits/001" : "grants/character_drag"; await db.doc(`${service.namespace}/${path}`).delete();
      await assert.rejects(service.allocate(request()), SegmentError); await assert.rejects(service.trace((await db.collection("wallets/owner-a/fundingLots").get()).docs[0]!.id), SegmentError);
      assert.equal((await db.doc(service.namespace).get()).get("cursor"), r.after); return;
    }
    if (fault === "corrupt-state") { await service.allocate(request()); await db.doc(service.namespace).update({ balance: -1 }); }
    const before = (await db.collection(`${service.namespace}/receipts`).get()).size;
    if (fault === "wrong-proof") await assert.rejects(service.allocate(request(), { ...allocateSegments(g, 0, 0, 16001), generation: "0".repeat(64) }), SegmentError);
    if (fault === "old-version") await assert.rejects(service.allocate(request(), allocateSegments(g, 1, 0, 16001)), SegmentError);
    if (fault === "insufficient") {
      const other = new ShadowSegmentAllocation(db, await principal(), deployment, g, fixtureCatalog(16501)); await assert.rejects(other.allocate(request()), SegmentError);
    }
    if (fault === "catalog") await assert.rejects(service.allocate({ ...request(), catalogVersion: 2 }), SegmentError);
    if (fault === "corrupt-state") await assert.rejects(service.allocate(request(2, "halt")), SegmentError);
    assert.equal((await db.collection(`${service.namespace}/receipts`).get()).size, before);
  });
}
test("shadow emulator create precondition failure rolls back debit receipt grant and state atomically", async () => {
  const { service } = await prepare(); await db.doc(`${service.namespace}/grants/character_drag`).set({ obstruction: true });
  await assert.rejects(service.allocate(request()), SegmentError);
  assert.equal((await db.doc(service.namespace).get()).exists, false);
  assert.equal((await db.collection(`${service.namespace}/receipts`).get()).size, 0);
  assert.equal((await db.collection(`${service.namespace}/debits`).get()).size, 0);
});
test("shadow emulator accepts receipt recovery after lost response without automatic financial retries", async () => {
  const { service, p, g } = await prepare();
  const original = db.runTransaction.bind(db);
  Object.defineProperty(db, "runTransaction", { configurable: true, value: async (body: (tx: Transaction) => Promise<unknown>, options: ReadWriteTransactionOptions) => {
    await original(body, options); throw new Error("synthetic-lost-commit-response");
  } });
  try { await assert.rejects(service.allocate(request()), SegmentError); }
  finally { Object.defineProperty(db, "runTransaction", { configurable: true, value: original }); }
  const restart = new ShadowSegmentAllocation(db, p, deployment, g, fixtureCatalog(16001));
  const recovered = await restart.allocate(request()); assert.equal(recovered.sequence, 1);
  assert.equal((await db.doc(service.namespace).get()).get("count"), 1);
});
test("shadow emulator validates worst transaction cost and rejects corrupted old receipts before new debit", async (t) => {
  const { service } = await prepare(4, 300);
  for (const [n, item] of (["drag", "halt", "ember"] as const).entries()) await service.allocate(request(n + 1, item));
  const original = db.runTransaction.bind(db); let reads = 0; let writes = 0;
  Object.defineProperty(db, "runTransaction", { configurable: true, value: (body: (tx: Transaction) => Promise<unknown>, options: ReadWriteTransactionOptions) =>
    original((tx) => body(new Proxy(tx, { get(target, key) {
      if (key === "getAll") return (...refs: FirebaseFirestore.DocumentReference[]) => { reads += refs.length; return target.getAll(...refs); };
      if (key === "set" || key === "create") return (...args: unknown[]) => { writes++; return Reflect.apply(target[key], target, args); };
      const v = Reflect.get(target, key); return typeof v === "function" ? v.bind(target) : v;
    } })), options) });
  let receipt: SegmentReceipt;
  try { receipt = await service.allocate(request(4, "frost")); }
  finally { Object.defineProperty(db, "runTransaction", { configurable: true, value: original }); }
  assert.equal(reads, 11); assert.equal(writes, 4); t.diagnostic(JSON.stringify({ scenario: "worst-transaction", reads, writes,
    receiptBytes: encodedBytes(receipt!), stateBytes: encodedBytes((await db.doc(service.namespace).get()).data()) }));
});
test("shadow emulator missing historical evidence blocks later allocation without changing state", async () => {
  const { service } = await prepare(4, 300); const r = await service.allocate(request());
  const before = (await db.doc(service.namespace).get()).data(); await db.doc(`${service.namespace}/receipts/${r.id}`).delete();
  await assert.rejects(service.allocate(request(2, "halt")), SegmentError);
  assert.deepEqual((await db.doc(service.namespace).get()).data(), before);
  assert.equal((await db.collection(`${service.namespace}/debits`).get()).size, 1);
});
test("shadow emulator safe-looking cursor corruption cannot reset or skip FIFO sources", async () => {
  const { service } = await prepare(4, 300); await service.allocate(request());
  await db.doc(service.namespace).update({ cursor: 100, balance: 1900 });
  await assert.rejects(service.allocate(request(2, "halt")), SegmentError);
  assert.equal((await db.collection(`${service.namespace}/receipts`).get()).size, 1);
});
test("shadow emulator existing V1 entitlement and exhausted source provenance remain protected", async () => {
  await seedFunding(db, 33); await seedCatalog(db, fixtureCatalog(500)); const p = await principal();
  await new PaidUnlockService(db, deployment).purchase(p, request()); // V1 refuses >128, 33 is valid.
  const g = await ShadowSegmentAllocation.capture(db, p, deployment);
  const s = new ShadowSegmentAllocation(db, p, deployment, g, fixtureCatalog(16001));
  await assert.rejects(s.allocate(request(2)), SegmentError);
  const r = await s.allocate(request(3, "halt")); assert.equal(r.after, 400);
});
test("shadow emulator forged principal, production deployment and foreign generation cannot write", async () => {
  const { g, p } = await prepare();
  assert.throws(() => new ShadowSegmentAllocation(db, { ...p }, deployment, g, fixtureCatalog()), Error);
  assert.throws(() => new ShadowSegmentAllocation(db, p, { ...deployment, environment: "production" }, g, fixtureCatalog()), Error);
  assert.throws(() => new ShadowSegmentAllocation(db, p, deployment, { ...g }, fixtureCatalog()), SegmentError);
  assert.throws(() => new ShadowSegmentAllocation(db, p, deployment, { ...g, uid: "foreign" }, fixtureCatalog()), SegmentError);
});
test("shadow emulator final four-item trace remains complete and version-bound", async () => {
  const { service } = await prepare(4, 300); const before = await financeSnapshot(db);
  for (const [n, item] of (["drag", "halt", "ember", "frost"] as const).entries()) await service.allocate(request(n + 1, item));
  const source = (await db.collection("wallets/owner-a/fundingLots").get()).docs.sort((a, b) => a.id < b.id ? -1 : 1)[1]!.id;
  const matches = await service.trace(source); assert.equal(matches.reduce((n, m) => n + m.coins, 0), 500);
  assert.deepEqual(await financeSnapshot(db), before);
});
for (const count of [129, 2048]) {
  test(`shadow emulator measured bounded allocation for ${count} reachable sources`, { timeout: 90000 }, async (t) => {
    const start = performance.now(); const { service, g } = await prepare(count, count * 500 - 1); const initialized = performance.now();
    const proof = allocateSegments(g, 0, 0, count * 500 - 1,
      segmentIntent(service.namespace.split("/")[1]!, request(), catalogDigest(fixtureCatalog(count * 500 - 1))));
    const r = await service.allocate(request(), proof);
    assert.equal(r.balance, 1); assert.ok(proof.nodes.length <= SEGMENT_BUDGET.proofNodes);
    const source = (await db.collection("wallets/owner-a/fundingLots").get()).docs.at(-1)!.id; await service.trace(source);
    t.diagnostic(JSON.stringify({ scenario: `emulator-${count}`, initializationMs: initialized - start, allocationAndTraceMs: performance.now() - initialized,
      descriptors: proof.segments.length, proofNodes: proof.nodes.length, heapUsed: process.memoryUsage().heapUsed }));
    t.diagnostic(JSON.stringify({ scenario: `audit-cost-${count}`, ...generationCosts(g) }));
  });
}
