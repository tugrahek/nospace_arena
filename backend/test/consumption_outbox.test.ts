import { issueWorkerTarget } from "../src/financial_writer_fence.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, beforeEach, test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import { ConsumptionOutboxStore, LEASE_MS, MAX_ATTEMPTS, MAX_RECONCILIATION_ATTEMPTS } from "../src/consumption_outbox.js";
import { clearEmulator, deployment, emulatorDatabase, principal } from "./verification-fixtures.js";

const db = emulatorDatabase();
const id = "a".repeat(64);
const ref = db.doc(`consumptionOutbox/${id}`);
let now: number;
let target: ReturnType<typeof issueWorkerTarget>;
const targets = (job: string) => job === id ? target : undefined;
beforeEach(async () => { await clearEmulator(); now = Date.now(); target = issueWorkerTarget(db, await principal(), deployment, id); });
after(() => db.terminate());
const clock = () => Timestamp.fromMillis(now);
const store = (jitter = 0) => new ConsumptionOutboxStore(db, deployment, clock, () => jitter, targets);
async function seed(fields: Record<string, unknown> = {}) {
  await ref.create({ purchaseId: id, uid: "owner-a", state: "pending", attempts: 0,
    nextAttemptAt: clock(), acknowledgementDeadlineAt: Timestamp.fromMillis(now + 3_600_000), ...fields });
}

test("concurrent legacy job claims yield exactly one lease and one increment", async () => {
  await seed();
  const claims = await Promise.all(Array.from({ length: 4 }, () => store().claim(id)));
  assert.equal(claims.filter(Boolean).length, 1);
  const work = (await ref.get()).data()!;
  assert.equal(work.attempts, 1); assert.equal(work.leaseGeneration, 1);
  assert.equal(work.leaseExpiresAt.toMillis(), now + LEASE_MS);
  assert.ok(work.nextAttemptAt.isEqual(work.leaseExpiresAt));
});

test("expired lease can be reclaimed, old worker cannot complete/retry/review", async () => {
  await seed(); const first = (await store().claim(id))!;
  now += LEASE_MS;
  for (const outcome of ["consumed", "review_required", "retry"] as const) {
    assert.equal(await store().finish(first, outcome), false);
  }
  const second = (await store().claim(id))!;
  assert.equal(second.generation, 2); assert.notEqual(second.token, first.token);
  for (const outcome of ["consumed", "review_required", "retry"] as const) {
    assert.equal(await store().finish(first, outcome), false);
  }
  assert.equal(await store().finish(second, "consumed"), true);
  const before = await ref.get();
  assert.equal(await store().finish(second, "retry"), false);
  assert.ok(before.updateTime!.isEqual((await ref.get()).updateTime!));
  assert.equal(before.data()!.leaseToken, undefined); assert.equal(before.data()!.leaseExpiresAt, undefined);
  assert.equal(before.data()!.leaseGeneration, 2);
});

test("future due times and active leases are skipped; wrong fence is rejected", async () => {
  await seed({ nextAttemptAt: Timestamp.fromMillis(now + 1) });
  assert.equal(await store().claim(id), null); now++;
  const lease = (await store().claim(id))!;
  assert.equal(await store().claim(id), null);
  assert.equal(await store().finish({ ...lease, generation: 2 }, "consumed"), false);
  assert.equal(await store().finish({ ...lease, token: "b".repeat(64) }, "retry"), false);
});

test("retry exponential delay and jitter are bounded, generation survives lease clear", async () => {
  await seed();
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const lease = (await store(1).claim(id))!;
    assert.equal(lease.reconciliationOnly, false);
    assert.equal(await store(1).finish(lease, "retry"), true);
    const work = (await ref.get()).data()!;
    assert.equal(work.nextAttemptAt.toMillis() - now, Math.min(300_000, 5_000 * 2 ** Math.min(attempt - 1, 6) * 2));
    assert.equal(work.leaseToken, undefined); assert.equal(work.leaseGeneration, attempt);
    assert.equal(work.reconciliationAttempts, 0);
    now = work.nextAttemptAt.toMillis();
  }
  const final = (await store().claim(id))!;
  assert.equal(final.reconciliationOnly, true);
  assert.equal((await ref.get()).data()!.attempts, 8);
  assert.equal((await ref.get()).data()!.reconciliationAttempts, 1);
});

test("reconciliation crash claims persist their budget across restarts until atomic review", async () => {
  for (const fields of [{ attempts: 8 }, { acknowledgementDeadlineAt: clock() }]) {
    await clearEmulator(); await seed(fields);
    const originalAttempts = (await ref.get()).data()!.attempts;
    for (let attempt = 1; attempt <= MAX_RECONCILIATION_ATTEMPTS; attempt++) {
      // A fresh store models a restarted worker; no finish models a crash.
      const lease = (await store().claim(id))!;
      assert.equal(lease.reconciliationOnly, true);
      const saved = (await ref.get()).data()!;
      assert.equal(saved.reconciliationAttempts, attempt);
      assert.equal(saved.attempts, originalAttempts);
      now += LEASE_MS;
    }
    assert.equal(await store().claim(id), null);
    const terminal = await ref.get();
    assert.equal(terminal.data()!.state, "review_required");
    assert.equal(terminal.data()!.reconciliationAttempts, 3);
    assert.equal(terminal.data()!.leaseToken, undefined);
    assert.equal(terminal.data()!.leaseExpiresAt, undefined);
    assert.equal(await store().claim(id), null);
    assert.ok(terminal.updateTime!.isEqual((await ref.get()).updateTime!));
  }
});

test("concurrent last reconciliation claims spend one budget unit and preserve the active final lease", async () => {
  await seed({ attempts: 8, reconciliationAttempts: 2 });
  const claims = await Promise.all(Array.from({ length: 3 }, () => store().claim(id)));
  const leases = claims.filter((lease) => lease !== null);
  assert.equal(leases.length, 1);
  const before = await ref.get();
  assert.equal(before.data()!.reconciliationAttempts, 3);
  assert.equal(before.data()!.state, "pending");
  assert.equal(await store().claim(id), null);
  assert.ok(before.updateTime!.isEqual((await ref.get()).updateTime!));
  assert.equal(await store().finish(leases[0]!, "consumed"), true);
  assert.equal((await ref.get()).data()!.state, "consumed");
});

test("invalid reconciliation counters fail closed; safe exhausted counters cannot overflow", async () => {
  for (const value of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1,
    "0", true, false, null, [], [0], {}]) {
    await clearEmulator(); await seed({ reconciliationAttempts: value });
    assert.equal(await store().claim(id), null);
    assert.equal((await ref.get()).data()!.state, "review_required");
  }
  for (const value of [3, 4, Number.MAX_SAFE_INTEGER]) {
    await clearEmulator(); await seed({ reconciliationAttempts: value });
    assert.equal(await store().claim(id), null);
    assert.equal((await ref.get()).data()!.reconciliationAttempts, value);
    assert.equal((await ref.get()).data()!.state, "review_required");
  }
});

test("retry reaches deadline without extending it; expired job allows reconciliation only", async () => {
  const deadline = now + 1_000; await seed({ acknowledgementDeadlineAt: Timestamp.fromMillis(deadline) });
  const lease = (await store().claim(id))!; await store().finish(lease, "retry");
  assert.equal((await ref.get()).data()!.nextAttemptAt.toMillis(), deadline);
  now = deadline;
  assert.equal((await store().claim(id))!.reconciliationOnly, true);
});

test("malformed lease/attempt arithmetic is rejected without overflow", async () => {
  for (const fields of [{ attempts: -1 }, { attempts: Number.MAX_SAFE_INTEGER },
    { attempts: Number.MAX_SAFE_INTEGER + 1 }, { leaseGeneration: Number.MAX_SAFE_INTEGER },
    { leaseGeneration: -1 }, { leaseToken: "a".repeat(64) }, { leaseExpiresAt: clock() },
    { leaseGeneration: [1] }, { attempts: "1" }, { state: ["pending"] }]) {
    await clearEmulator(); await seed(fields);
    assert.equal(await store().claim(id), null);
    assert.equal((await ref.get()).data()!.state, "review_required");
  }
});

test("lease expiry during transactional validation prevents a result write", async () => {
  await seed(); const lease = (await store().claim(id))!;
  assert.equal(await store().finish(lease, "consumed", async () => { now += LEASE_MS; }), false);
  assert.equal((await ref.get()).data()!.state, "pending");
});

test("due query uses declared composite index, bounded batch excludes terminal/future/leased jobs", async () => {
  await seed();
  const second = "b".repeat(64);
  const base = (await ref.get()).data()!;
  await db.doc(`consumptionOutbox/${second}`).create(base);
  await db.doc(`consumptionOutbox/${"c".repeat(64)}`).create({ ...base, state: "consumed" });
  await db.doc(`consumptionOutbox/${"d".repeat(64)}`).create({ ...base, nextAttemptAt: Timestamp.fromMillis(now + 1) });
  assert.equal((await store().due(1)).length, 1);
  assert.deepEqual((await store().due(100)).sort(), [id, second]);
  await store().claim(id);
  assert.deepEqual(await store().due(100), [second]);
  for (const limit of [0, 101, 1.5]) await assert.rejects(store().due(limit), /invalid-request/u);
  const config = JSON.parse(await readFile("firebase.json", "utf8"));
  const indexes = JSON.parse(await readFile(config.firestore.indexes, "utf8"));
  assert.deepEqual(indexes.indexes, [{ collectionGroup: "consumptionOutbox", queryScope: "COLLECTION",
    fields: [{ fieldPath: "state", order: "ASCENDING" }, { fieldPath: "nextAttemptAt", order: "ASCENDING" }] }]);
});
