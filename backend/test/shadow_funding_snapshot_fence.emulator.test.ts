import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { Firestore, Transaction } from "firebase-admin/firestore";
import { captureFundingSnapshot } from "../src/shadow_funding_snapshot.js";
import { checkWriterDispatch, pinWriter, registeredWriterObservation } from "../src/financial_writer_fence.js";
import { ShadowFundingMigration } from "../src/shadow_funding_migration.js";
import { INDEX_BUDGET } from "../src/funding_index_contracts.js";
import { clearEmulator, deployment } from "./verification-fixtures.js";
import { registeredWriters, writerId as id } from "./financial_writer_fixtures.js";
import { seedFunding } from "./paid_unlock_fixtures.js";
import { measureWriter } from "./financial_writer_metrics.js";
const databases: Firestore[] = []; beforeEach(clearEmulator);
afterEach(async () => { for (const db of databases.splice(0)) await db.terminate(); });
async function setup() { const s = await registeredWriters(); databases.push(s.db); return s; }
for (const count of [0, 31, 32, 33]) test(`snapshot financial anchor and fixed readTime across ${count} sources`, async () => {
  const s = await setup(); if (count) await seedFunding(s.db, count); const pin = await s.pin();
  const c = registeredWriterObservation(pin); let checks = 0; let anchored: unknown; let reserved = 0; let refunded = 0;
  const reservations: number[] = [];
  const result = await measureWriter(s.db, () => captureFundingSnapshot(s.db, s.owner, deployment, null, {
    check: async (tx) => { checks++; await checkWriterDispatch(tx, pin); registeredWriterObservation(pin, c); },
    reserve: async (reads, bytes, _token, previous) => {
      if (reads) reservations.push(reads); reserved += bytes; refunded += previous?.refund ?? 0;
      assert.ok(reads <= INDEX_BUDGET.page); assert.ok(bytes <= INDEX_BUDGET.requestBytes);
    }, pin: async (time) => { anchored = time; },
  }));
  assert.equal(checks, 1); assert.equal(reservations[0], 8); assert.deepEqual(result.result.readTime, anchored);
  assert.equal(result.result.lots.length, count); assert.ok(reserved - refunded >= 6 * INDEX_BUDGET.documentBytes);
  assert.ok(result.metrics.calls >= 8); assert.equal(result.metrics.writes, 0);
});
test("snapshot initial financial transaction rejects a mutation after trusted pin acquisition", async () => {
  const s = await setup(); const pin = await s.pin(); await s.credit(); let pins = 0; const reservations: number[] = [];
  await assert.rejects(captureFundingSnapshot(s.db, s.owner, deployment, null, {
    check: (tx) => checkWriterDispatch(tx, pin), reserve: async (r) => { reservations.push(r); }, pin: async () => { pins++; },
  }));
  assert.equal(pins, 0); assert.deepEqual(reservations, [8]);
});
test("snapshot subsequent mutation preserves historical audit but prevents migration seal", async () => {
  const s = await setup(); await seedFunding(s.db, 33); const m = new ShadowFundingMigration(s.db, s.owner, deployment);
  const lease = await m.begin(id(50)); const run = s.db.runTransaction.bind(s.db); let fired = false;
  s.db.runTransaction = (async (body: (tx: Transaction) => Promise<unknown>, options: { readOnly?: boolean }) => {
    const result = await run(body, options);
    if (options?.readOnly && !fired) { fired = true; await s.credit(); } return result;
  }) as typeof s.db.runTransaction;
  try { await assert.rejects(m.capture(lease)); } finally { s.db.runTransaction = run; }
  assert.equal(fired, true); const old = await m.inspect(id(50)); assert.equal(old.head!.checkpoint.counts.fundingLots, 33);
  assert.equal(old.capture, null); assert.equal(old.phase, "CAPTURING");
  assert.equal((await s.db.doc(m.namespace).get()).get("published"), null);
  const historical = await captureFundingSnapshot(s.db, s.owner, deployment, old.readTime, {
    reserve: async () => {}, pin: async () => {},
  });
  assert.equal(historical.lots.length, 33); assert(historical.readTime.isEqual(old.readTime!));
});
test("snapshot uncertain SDK failure retains whole prepayment and does not settle metadata", async () => {
  const s = await setup(); const pin = await pinWriter(s.db, s.owner.uid, "test"); let reserved = 0; let refunded = 0;
  await assert.rejects(captureFundingSnapshot(s.db, s.owner, deployment, null, {
    reserve: async (_r, bytes, _token, previous) => { reserved += bytes; refunded += previous?.refund ?? 0; },
    check: async (tx) => { await checkWriterDispatch(tx, pin); throw new Error("synthetic uncertain response"); }, pin: async () => assert.fail(),
  }));
  assert.equal(reserved, 8 * INDEX_BUDGET.documentBytes); assert.equal(refunded, 0);
});
