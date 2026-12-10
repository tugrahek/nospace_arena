import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, test } from "node:test";
import type { Firestore } from "firebase-admin/firestore";
import { migrateHistoricalFunding } from "../src/funding_migration.js";
import { FundingError } from "../src/funding_lots.js";
import type { WriterPin } from "../src/financial_writer_fence.js";
import { pinWriter, issueWriterEnrollment, installWriterEnrollment } from "../src/financial_writer_fence.js";
import { createWalletDatabase } from "../src/verification_contracts.js";
import { clearEmulator, deployment } from "./verification-fixtures.js";
import { registeredWriters, writerId, writerState } from "./financial_writer_fixtures.js";
import { measureWriter } from "./financial_writer_metrics.js";
import { seedFunding, financeSnapshot, seedCatalog, request } from "./paid_unlock_fixtures.js";
const databases: Firestore[] = [];
beforeEach(clearEmulator);
afterEach(async () => { for (const db of databases.splice(0)) await db.terminate(); });
async function setup(tokens?: string[]) { const s = await registeredWriters(tokens); databases.push(s.db); return s; }
type Setup = Awaited<ReturnType<typeof setup>>;
const migrate = (s: Setup, pin?: Readonly<WriterPin>) => migrateHistoricalFunding(s.db, s.owner, deployment, pin);
const auditRef = (s: Setup) => s.db.doc(`wallets/${s.owner.uid}/fundingMigration/current`);
async function legacy(s: Setup, count = 1, missing = count) {
  const ids = await seedFunding(s.db, count); const b = s.db.batch();
  for (const id of ids.slice(0, missing)) b.delete(s.db.doc(`wallets/${s.owner.uid}/fundingLots/${id}`));
  if (missing) await b.commit(); return ids;
}
async function state(s: Setup) {
  return [await financeSnapshot(s.db), await writerState(s.db), (await auditRef(s).get()).data(), (await auditRef(s).get()).updateTime];
}
async function unchanged(s: Setup, action: () => Promise<unknown>) {
  const before = await state(s); await assert.rejects(action()); assert.deepEqual(await state(s), before);
}

test("migration-fence unknown enrollment cannot create even an empty audit", async () => {
  const db = createWalletDatabase(deployment); databases.push(db); const { principal } = await import("./verification-fixtures.js");
  await assert.rejects(migrateHistoricalFunding(db, await principal(), deployment)); assert.equal((await db.collectionGroup("fundingMigration").get()).size, 0);
});
for (const field of ["policyControl", "policyRegistration", "policyEnrollment", "scopeControl", "scopeRegistration", "scopeEnrollment"] as const) {
  for (const corrupt of [false, true]) test(`migration-fence ${corrupt ? "corrupt" : "missing"} ${field} rejects mutation and no-op`, async () => {
    const s = await setup(); await legacy(s); await migrate(s); const ref = s.db.doc(s.fence.paths[field]);
    if (corrupt) await ref.update({ mode: "v2" }); else await ref.delete();
    await unchanged(s, () => migrate(s)); await auditRef(s).delete(); await unchanged(s, () => migrate(s));
  });
}
for (const n of [0, 1, 128]) test(`migration-fence boundary N=${n} measures full mutation and no-op budgets`, async (t) => {
  const s = await setup(); if (n) await legacy(s, n); const financial = await financeSnapshot(s.db); let pin = await s.pin();
  const started = performance.now(); const first = await measureWriter(s.db, () => migrate(s, pin));
  const elapsedMs = performance.now() - started; assert.equal(first.metrics.calls, 12 + 3 * n); assert.equal(first.metrics.writes, n + 4);
  assert.equal(first.metrics.attempts, 1); assert.equal(first.result.createdLots, n); assert.equal(first.result.lotCount, n);
  t.diagnostic(JSON.stringify({ writer: `migration-new-${n}`, elapsedMs, committedWrites: n + 4, ...first.metrics }));
  const now = await s.current(); assert.equal(now.scope!.control.eligibilityVersion, 2);
  const saved = await auditRef(s).get(); const snapshot = saved.data()!;
  const identity = createHash("sha256").update(JSON.stringify([snapshot.walletVersion, snapshot.sourceDigest])).digest("hex");
  const receipt = createHash("sha256").update(JSON.stringify(["nospace:financial-writer:v1", s.fence.scope, "funding-migration", identity])).digest("hex");
  const docs = await s.db.getAll(s.db.doc(s.fence.paths.scopeControl), s.db.doc(s.fence.paths.scopeRegistration),
    s.db.doc(`${s.fence.paths.scopeControl}/receipts/${receipt}`));
  assert(docs.every((d) => d.exists && d.updateTime!.isEqual(saved.updateTime!)));
  const lots = (await s.db.collection(`wallets/${s.owner.uid}/fundingLots`).get()).docs;
  assert(lots.every((d) => d.updateTime!.isEqual(saved.updateTime!)));
  if (n === 0) assert.equal((await s.db.doc(`wallets/${s.owner.uid}`).get()).exists, false);
  else { const after = await financeSnapshot(s.db); for (let k = 0; k < after.length; k++) if (k !== 3) assert.deepEqual(after[k], financial[k]); }
  const before = await state(s); pin = await s.pin(); const noop = await measureWriter(s.db, () => migrate(s, pin));
  assert.equal(noop.metrics.calls, 11 + 3 * n); assert.equal(noop.metrics.writes, 0); assert.deepEqual(await state(s), before);
  t.diagnostic(JSON.stringify({ writer: `migration-noop-${n}`, committedWrites: 0, ...noop.metrics }));
});
test("migration-fence boundary N=129 rejects without audit, lots or fence writes", async () => {
  const s = await setup(); await legacy(s, 129);
  const before = await state(s); await assert.rejects(migrate(s), (e: unknown) => e instanceof FundingError && e.code === "migration-limit-exceeded");
  assert.deepEqual(await state(s), before);
});
test("migration-fence partial existing valid lots are retained and actual D writes measured", async (t) => {
  const s = await setup(); const ids = await legacy(s, 3, 2); const existing = await s.db.doc(`wallets/${s.owner.uid}/fundingLots/${ids[2]}`).get();
  const pin = await s.pin(); const m = await measureWriter(s.db, () => migrate(s, pin)); assert.equal(m.result.createdLots, 2);
  assert.equal(m.metrics.calls, 21); assert.equal(m.metrics.writes, 6);
  assert((await existing.ref.get()).updateTime!.isEqual(existing.updateTime!)); t.diagnostic(JSON.stringify({ writer: "migration-partial", committedWrites: 6, ...m.metrics }));
});
for (const target of ["policy", "scope"] as const) test(`migration-fence ${target} frozen rejects first audit and permits complete genuine no-op`, async () => {
  const s = await setup(); await migrate(s); await s.fence.change(await s.current(), {
    kind: target === "policy" ? "policy-mode" : "scope-mode", requestId: writerId(80), mode: "frozen" });
  const before = await state(s); await migrate(s); assert.deepEqual(await state(s), before);
  await auditRef(s).delete(); await unchanged(s, () => migrate(s));
});
test("migration-fence exhausted watermark permits complete no-op and rejects new audit", async () => {
  const s = await setup(); await migrate(s); const control = { ...(await s.current()).scope!.control, eligibilityVersion: Number.MAX_SAFE_INTEGER };
  const b = s.db.batch(); b.set(s.db.doc(s.fence.paths.scopeControl), control); b.set(s.db.doc(s.fence.paths.scopeRegistration), control); await b.commit();
  const before = await state(s); await migrate(s); assert.deepEqual(await state(s), before); await auditRef(s).delete(); await unchanged(s, () => migrate(s));
});
test("migration-fence stale, forged, cross-UID, cross-DB and environment pins fail closed", async () => {
  const s = await setup(["good-a", "good-b"]); const old = await s.pin(); await s.credit();
  const other = createWalletDatabase(deployment); databases.push(other); installWriterEnrollment(other, issueWriterEnrollment(other, s.owner, deployment, { policy: writerId(101), scope: writerId(102) }));
  for (const p of [old, await s.pin("owner-b"), await pinWriter(other, s.owner.uid, "test"), { kind: "writer-pin" } as WriterPin])
    await unchanged(s, () => migrate(s, p));
  await unchanged(s, () => migrateHistoricalFunding(s.db, s.owner, { ...deployment, environment: "production" }));
});
test("migration-fence ABA and restored old controls do not revive stale pin", async () => {
  const s = await setup(); const pin = await s.pin(); const old = await s.current();
  for (const [n, mode] of [[80, "frozen"], [81, "v1"]] as const)
    await s.fence.change(await s.current(), { kind: "scope-mode", requestId: writerId(n), mode });
  await unchanged(s, () => migrate(s, pin));
  const b = s.db.batch(); for (const key of ["scopeControl", "scopeRegistration"] as const) b.set(s.db.doc(s.fence.paths[key]), old.scope!.control);
  await b.commit(); await unchanged(s, () => migrate(s, pin));
});
test("migration-fence real commit abort leaves lots, audit and fence unchanged", async () => {
  const s = await setup(); await legacy(s); const pin = await s.pin(); const sentinel = s.db.doc("failureInjection/existing"); await sentinel.create({ unchanged: true });
  const run = s.db.runTransaction.bind(s.db); let reached = 0;
  s.db.runTransaction = (body, options) => run(async (tx) => { const result = await body(tx); reached++; tx.create(sentinel, {}); return result; }, options);
  try { await unchanged(s, () => migrate(s, pin)); } finally { s.db.runTransaction = run; } assert.equal(reached, 1);
});
test("migration-fence lost ACK recovery is zero-write and preserves durable plan", async () => {
  const s = await setup(); await legacy(s); const pin = await s.pin(); const run = s.db.runTransaction.bind(s.db); let committed = 0;
  s.db.runTransaction = async (body, options) => { await run(body, options); committed++; throw new Error("synthetic-lost-ack"); };
  try { await assert.rejects(migrate(s, pin)); } finally { s.db.runTransaction = run; } assert.equal(committed, 1);
  assert.equal((await s.current()).scope!.control.eligibilityVersion, 2); const before = await state(s); await migrate(s); assert.deepEqual(await state(s), before);
});
for (const lost of ["audit", "lot", "both"] as const) test(`migration-fence existing receipt cannot reconstruct lost ${lost}`, async () => {
  const s = await setup(); const [id] = await legacy(s); await migrate(s);
  if (lost !== "lot") await auditRef(s).delete(); if (lost !== "audit") await s.db.doc(`wallets/${s.owner.uid}/fundingLots/${id}`).delete();
  await unchanged(s, () => migrate(s));
});
test("migration-fence a later complete source snapshot gets its own domain-separated identity", async () => {
  const s = await setup(); await migrate(s); const first = (await auditRef(s).get()).data()!; await seedFunding(s.db, 1); await migrate(s);
  const next = (await auditRef(s).get()).data()!; assert.notEqual(next.sourceDigest, first.sourceDigest); assert.equal(next.walletVersion, 1);
  assert.equal((await s.current()).scope!.control.eligibilityVersion, 3); const before = await state(s); await migrate(s); assert.deepEqual(await state(s), before);
});
test("migration-fence a different missing-lot write plan cannot reuse an existing source receipt", async () => {
  const s = await setup(); const ids = await legacy(s, 2, 1); await migrate(s); await auditRef(s).delete();
  await s.db.doc(`wallets/${s.owner.uid}/fundingLots/${ids[1]}`).delete(); await unchanged(s, () => migrate(s));
});
for (const problem of ["refund", "tombstone", "review-outbox", "missing-outbox", "missing-ledger", "orphan-lot", "allocation", "audit"] as const)
  test(`migration-fence ${problem} rejection leaves full financial and fence state unchanged`, async () => {
    const s = await setup(); const [id] = await legacy(s); const wallet = s.db.doc(`wallets/${s.owner.uid}`);
    if (problem === "refund") await s.db.doc("refunds/synthetic").set({ purchaseId: id });
    if (problem === "tombstone") await s.db.doc(`tokenTombstones/${id}`).set({ blocked: true });
    if (problem === "review-outbox") await s.db.doc(`consumptionOutbox/${id}`).update({ state: "review_required" });
    if (problem === "missing-outbox") await s.db.doc(`consumptionOutbox/${id}`).delete();
    if (problem === "missing-ledger") await wallet.collection("ledger").doc(`purchase_credit_${id}`).delete();
    if (problem === "orphan-lot") await wallet.collection("fundingLots").doc(writerId(999)).set({ purchaseId: writerId(999) });
    if (problem === "allocation") {
      await seedFunding(s.db, 1, "owner-b");
      const lot = (await s.db.collection("wallets/owner-b/fundingLots").get()).docs[0]!.data();
      await wallet.collection("fundingLots").doc(id!).set({ ...lot, uid: s.owner.uid, purchaseId: id, availableCoins: 300, allocatedCoins: 200 });
    }
    if (problem === "audit") { await migrate(s); await auditRef(s).update({ sourceDigest: writerId(999) }); }
    await unchanged(s, () => migrate(s));
  });
test("migration-fence consumed credit and unchanged valid allocation snapshot are retained", async () => {
  const s = await setup(); const [id] = await legacy(s, 1, 0); await s.db.doc(`consumptionOutbox/${id}`).update({ state: "consumed", attempts: 1 });
  const lot = await s.db.doc(`wallets/${s.owner.uid}/fundingLots/${id}`).get(); await migrate(s);
  assert.deepEqual((await lot.ref.get()).data(), lot.data()); assert((await lot.ref.get()).updateTime!.isEqual(lot.updateTime!));
});
test("migration-fence concurrent same-plan shared pin commits at most once then explicitly recovers", async () => {
  const s = await setup(); await legacy(s); const pin = await s.pin(); const before = await state(s);
  const results = await Promise.allSettled([migrate(s, pin), migrate(s, pin)]); const successes = results.filter((r) => r.status === "fulfilled").length;
  assert(successes <= 1); if (!successes) assert.deepEqual(await state(s), before);
  await migrate(s); assert.equal((await s.current()).scope!.control.eligibilityVersion, 2);
  const done = await state(s); await migrate(s); assert.deepEqual(await state(s), done);
});
test("migration-fence shared-pin migration-credit-spend race has no partial or duplicate effects", async () => {
  const s = await setup(); await seedFunding(s.db, 1); await seedCatalog(s.db); const pin = await s.pin(); const before = await state(s);
  const results = await Promise.allSettled([migrate(s, pin), s.credit(99, {}, pin), s.service.purchase(s.owner, request(), pin)]);
  const winners = results.map((r, i) => r.status === "fulfilled" ? i : -1).filter((i) => i >= 0); assert(winners.length <= 1);
  if (!winners.length) { assert.deepEqual(await state(s), before); return; }
  const winner = winners[0]!; const wallet = await s.db.doc(`wallets/${s.owner.uid}`).get();
  assert.equal((await s.current()).scope!.control.eligibilityVersion, 2);
  assert.equal(wallet.get("paidBalance"), winner === 1 ? 1000 : winner === 2 ? 200 : 500);
  assert.equal((await auditRef(s).get()).exists, winner === 0);
  assert.equal((await s.db.collection("purchases").get()).size, winner === 1 ? 2 : 1);
  assert.equal((await s.db.collectionGroup("spendReceipts").get()).size, winner === 2 ? 1 : 0);
});
