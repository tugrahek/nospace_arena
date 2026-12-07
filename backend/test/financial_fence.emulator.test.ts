import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import type { ReadWriteTransactionOptions, Transaction } from "firebase-admin/firestore";
import { FinancialFence } from "../src/financial_fence.js";
import { FenceError, FENCE_LIMIT } from "../src/financial_fence_contracts.js";
import type { FenceCommand, FenceObservation } from "../src/financial_fence_contracts.js";
import { clearEmulator, deployment, emulatorDatabase, principal } from "./verification-fixtures.js";
import { financeSnapshot, seedFunding } from "./paid_unlock_fixtures.js";

const db = emulatorDatabase(); beforeEach(clearEmulator); after(() => db.terminate());
const id = (n: number) => n.toString(16).padStart(64, "0");
const empty = (): FenceObservation => ({ policy: null, scope: null });
const command = (n: number): FenceCommand => ({ kind: "invalidate", requestId: id(n) });
async function setup(scoped = true) {
  const f = new FinancialFence(db, await principal(), deployment);
  const policyCommand: FenceCommand = { kind: "register-policy", requestId: id(1), registrationId: id(101) };
  const policyReceipt = await f.change(empty(), policyCommand);
  const policy = await f.observe({ policy: id(101), scope: null });
  if (scoped) await f.change(policy, { kind: "register-scope", requestId: id(2), registrationId: id(102) });
  const enrollment = { policy: id(101), scope: scoped ? id(102) : null };
  return { f, policy, policyCommand, policyReceipt, enrollment, current: await f.observe(enrollment) };
}
async function state(f: FinancialFence) {
  return (await db.getAll(...Object.values(f.paths).map((p) => db.doc(p)))).map((d) => [d.ref.path, d.data(), d.updateTime]);
}
async function rejectedUnchanged(f: FinancialFence, action: () => Promise<unknown>) {
  const before = await state(f); await assert.rejects(action(), FenceError); assert.deepEqual(await state(f), before);
}
test("fence unregistered V1 check is read-only and leaves financial state unchanged", async () => {
  await seedFunding(db, 1); const before = await financeSnapshot(db);
  const f = new FinancialFence(db, await principal(), deployment);
  assert.deepEqual(await f.observe({ policy: null, scope: null }), empty());
  await db.runTransaction((tx) => f.check(tx, empty()));
  assert.deepEqual(await financeSnapshot(db), before); assert((await state(f)).every((v) => v[1] === undefined));
});
test("fence registration preserves V1 data and restart requires explicit enrollment", async () => {
  await seedFunding(db, 1); const before = await financeSnapshot(db); const s = await setup();
  const restart = new FinancialFence(db, await principal(), deployment);
  assert.deepEqual(await restart.observe(s.enrollment), s.current);
  await assert.rejects(restart.observe({ policy: null, scope: null }), FenceError);
  await db.runTransaction((tx) => restart.check(tx, s.current)); assert.deepEqual(await financeSnapshot(db), before);
});
test("fence registered expectation rejects total local control loss instead of legacy fallback", async () => {
  const s = await setup(); const batch = db.batch(); Object.values(s.f.paths).forEach((p) => batch.delete(db.doc(p))); await batch.commit();
  await assert.rejects(s.f.observe(s.enrollment), FenceError);
  await rejectedUnchanged(s.f, () => s.f.change(s.current, command(3)));
  await assert.rejects(db.runTransaction((tx) => s.f.check(tx, s.current)), FenceError);
});
for (const field of ["policyControl", "policyRegistration", "policyEnrollment", "scopeControl", "scopeRegistration", "scopeEnrollment"] as const) {
  test(`fence missing ${field} cannot fall back, replay or re-register`, async () => {
    const s = await setup(); await db.doc(s.f.paths[field]).delete();
    await assert.rejects(s.f.observe(s.enrollment), FenceError);
    await rejectedUnchanged(s.f, () => s.f.change(empty(), s.policyCommand));
    await rejectedUnchanged(s.f, () => s.f.change(s.current, command(3)));
  });
  test(`fence corrupted ${field} blocks without repairing financial state`, async () => {
    const s = await setup(); await db.doc(s.f.paths[field]).update({ eligibilityVersion: "1" });
    await assert.rejects(s.f.observe(s.enrollment), FenceError);
    await rejectedUnchanged(s.f, () => s.f.change(s.current, command(3)));
  });
  if (field !== "policyEnrollment" && field !== "scopeEnrollment") test(`fence valid-looking single-record rewrite of ${field} is detected`, async () => {
    const s = await setup(); const ref = db.doc(s.f.paths[field]); const saved = (await ref.get()).data()!;
    await ref.set({ ...saved, mode: saved.mode === "v1" ? "frozen" : "v1" }); await assert.rejects(s.f.observe(s.enrollment), FenceError);
  });
}
test("fence concurrent policy registrations have one winner without replacing registration identity", async () => {
  const f = new FinancialFence(db, await principal(), deployment);
  const results = await Promise.allSettled([101, 102].map((n) => f.change(empty(), {
    kind: "register-policy", requestId: id(n), registrationId: id(n),
  })));
  const committed = results.filter((r) => r.status === "fulfilled"); assert(committed.length <= 1);
  if (committed.length === 0) {
    assert.deepEqual(await f.observe({ policy: null, scope: null }), empty());
    await f.change(empty(), { kind: "register-policy", requestId: id(101), registrationId: id(101) });
    await rejectedUnchanged(f, () => f.change(empty(), { kind: "register-policy", requestId: id(102), registrationId: id(102) }));
    return;
  }
  const winner = committed[0]!;
  if (winner.status === "fulfilled") assert.equal((await f.observe({ policy: winner.value.after.registrationId, scope: null })).policy!.control.epoch, 1);
});
test("fence permanent scope enrollment rejects lost control pair and stale unregistered re-enrollment", async () => {
  const s = await setup(); const batch = db.batch();
  batch.delete(db.doc(s.f.paths.scopeControl)); batch.delete(db.doc(s.f.paths.scopeRegistration)); await batch.commit();
  await assert.rejects(s.f.observe({ policy: id(101), scope: null }), FenceError);
  await rejectedUnchanged(s.f, () => s.f.change(s.policy, { kind: "register-scope", requestId: id(9), registrationId: id(109) }));
  await assert.rejects(db.runTransaction((tx) => s.f.check(tx, s.policy)), FenceError);
});
test("fence concurrent scope registrations cannot reset or double-enroll", async () => {
  const s = await setup(false); const results = await Promise.allSettled([102, 103].map((n) => s.f.change(s.current, {
    kind: "register-scope", requestId: id(n), registrationId: id(n),
  })));
  const committed = results.filter((r) => r.status === "fulfilled"); assert(committed.length <= 1);
  if (committed.length === 0) {
    assert.deepEqual(await s.f.observe(s.enrollment), s.current);
    await s.f.change(s.current, { kind: "register-scope", requestId: id(102), registrationId: id(102) });
  }
  await rejectedUnchanged(s.f, () => s.f.change(s.current, { kind: "register-scope", requestId: id(104), registrationId: id(104) }));
  const receipts = await db.collection(`${s.f.paths.scopeControl}/receipts`).get(); assert.equal(receipts.size, 1);
});
test("fence concurrent writers on one observation commit at most once", async () => {
  const s = await setup(); const results = await Promise.allSettled([3, 4].map((n) => s.f.change(s.current, command(n))));
  const committed = results.filter((r) => r.status === "fulfilled"); assert(committed.length <= 1);
  if (committed.length === 0) {
    assert.deepEqual(await s.f.observe(s.enrollment), s.current); await s.f.change(s.current, command(3));
  }
  await rejectedUnchanged(s.f, () => s.f.change(s.current, command(5)));
  assert.equal((await s.f.observe(s.enrollment)).scope!.control.eligibilityVersion, 2);
});
test("fence stale epoch and eligibilityVersion reject, including same-mode ABA", async () => {
  const s = await setup(); await s.f.change(s.current, command(3));
  await rejectedUnchanged(s.f, () => s.f.change(s.current, command(4)));
  const second = await s.f.observe(s.enrollment);
  await s.f.change(second, { kind: "scope-mode", requestId: id(5), mode: "v1" });
  await rejectedUnchanged(s.f, () => s.f.change(second, command(6)));
  const last = await s.f.observe(s.enrollment); assert.equal(last.scope!.control.mode, "v1"); assert.equal(last.scope!.control.epoch, 2);
});
test("fence identical-value pair restoration rejects old revision pin", async () => {
  const s = await setup(); await s.f.change(s.current, command(3)); const batch = db.batch();
  for (const path of [s.f.paths.scopeControl, s.f.paths.scopeRegistration]) batch.set(db.doc(path), s.current.scope!.control);
  await batch.commit(); const restored = await s.f.observe(s.enrollment);
  assert.deepEqual(restored.scope!.control, s.current.scope!.control); assert.notEqual(restored.scope!.revision, s.current.scope!.revision);
  await rejectedUnchanged(s.f, () => s.f.change(s.current, command(3)));
});
test("fence rollback of both scope records rejects newer pin and previously committed replay", async () => {
  const s = await setup(); const receipt = await s.f.change(s.current, command(3)); const advanced = await s.f.observe(s.enrollment);
  const batch = db.batch(); for (const p of [s.f.paths.scopeControl, s.f.paths.scopeRegistration]) batch.set(db.doc(p), s.current.scope!.control);
  await batch.commit(); await rejectedUnchanged(s.f, () => s.f.change(advanced, command(4)));
  await rejectedUnchanged(s.f, () => s.f.change(s.current, receipt.command));
});
test("fence scope registration loses race to global freeze", async () => {
  const s = await setup(false); await s.f.change(s.current, { kind: "policy-mode", requestId: id(3), mode: "frozen" });
  await rejectedUnchanged(s.f, () => s.f.change(s.current, { kind: "register-scope", requestId: id(4), registrationId: id(102) }));
  const frozen = await s.f.observe(s.enrollment);
  await rejectedUnchanged(s.f, () => s.f.change(frozen, { kind: "register-scope", requestId: id(5), registrationId: id(102) }));
});
test("fence global freeze blocks check and scope thaw but permits further invalidation", async () => {
  const s = await setup(); await s.f.change(s.current, { kind: "policy-mode", requestId: id(3), mode: "frozen" });
  const frozen = await s.f.observe(s.enrollment);
  await assert.rejects(db.runTransaction((tx) => s.f.check(tx, frozen)), FenceError);
  await rejectedUnchanged(s.f, () => s.f.change(frozen, { kind: "scope-mode", requestId: id(4), mode: "v1" }));
  await s.f.change(frozen, command(5)); assert.equal((await s.f.observe(s.enrollment)).scope!.control.eligibilityVersion, 2);
});
test("fence scope freeze/thaw rotates epoch and keeps old writers stale", async () => {
  const s = await setup(); await s.f.change(s.current, { kind: "scope-mode", requestId: id(3), mode: "frozen" });
  const frozen = await s.f.observe(s.enrollment); await assert.rejects(db.runTransaction((tx) => s.f.check(tx, frozen)), FenceError);
  await s.f.change(frozen, { kind: "scope-mode", requestId: id(4), mode: "v1" });
  await assert.rejects(db.runTransaction((tx) => s.f.check(tx, s.current)), FenceError);
  const thawed = await s.f.observe(s.enrollment); await db.runTransaction((tx) => s.f.check(tx, thawed));
});
test("fence lost-response replay returns original receipt without granting a fresh transition", async () => {
  const s = await setup(); const receipt = await s.f.change(s.current, command(3));
  await s.f.change(await s.f.observe(s.enrollment), command(4)); const before = await state(s.f);
  assert.deepEqual(await s.f.change(s.current, command(3)), receipt); assert.deepEqual(await state(s.f), before);
  await rejectedUnchanged(s.f, () => s.f.change(s.current, { kind: "scope-mode", requestId: id(3), mode: "frozen" }));
  await rejectedUnchanged(s.f, async () => s.f.change(await s.f.observe(s.enrollment), command(3)));
});
test("fence registration replay cannot reset counters and a new registration body conflicts", async () => {
  const s = await setup(); await s.f.change(s.current, command(3)); const before = await state(s.f);
  assert.deepEqual(await s.f.change(empty(), s.policyCommand), s.policyReceipt); assert.deepEqual(await state(s.f), before);
  await rejectedUnchanged(s.f, () => s.f.change(empty(), { ...s.policyCommand, registrationId: id(999) } as FenceCommand));
});
test("fence frozen replay remains read-only and permanent enrollment stays immutable", async () => {
  const s = await setup(); const enrollment = await db.doc(s.f.paths.scopeEnrollment).get();
  const r = await s.f.change(s.current, command(3));
  await s.f.change(await s.f.observe(s.enrollment), { kind: "scope-mode", requestId: id(4), mode: "frozen" });
  await s.f.change(await s.f.observe(s.enrollment), { kind: "policy-mode", requestId: id(5), mode: "frozen" });
  const before = await state(s.f); assert.deepEqual(await s.f.change(s.current, command(3)), r);
  assert.deepEqual(await state(s.f), before); const after = await db.doc(s.f.paths.scopeEnrollment).get();
  assert.deepEqual(after.data(), enrollment.data()); assert(after.updateTime!.isEqual(enrollment.updateTime!));
});
test("fence replay rejects corrupt receipt and never overwrites or repairs it", async () => {
  const s = await setup(); await s.f.change(s.current, command(3));
  await db.doc(`${s.f.paths.scopeControl}/receipts/${id(3)}`).update({ after: s.current.scope!.control });
  await rejectedUnchanged(s.f, () => s.f.change(s.current, command(3)));
});
test("fence scope/principal substitution rejects another wallet pin", async () => {
  const s = await setup(); const other = new FinancialFence(db, await principal("good-b"), deployment);
  await assert.rejects(other.change(s.current, command(3)), FenceError);
  await assert.rejects(other.observe(s.enrollment), FenceError);
});
test("fence caller mutation during await cannot change captured command or expected pins", async () => {
  const s = await setup(); const expected = structuredClone(s.current); const input = command(3);
  const pending = s.f.change(expected, input); input.requestId = id(9); Object.assign(expected.scope!.control, { epoch: 99 });
  const receipt = await pending; assert.equal(receipt.command.requestId, id(3)); assert(Object.isFrozen(receipt.after));
});
test("fence participant and synthetic effect commit atomically, abort preserves both", async () => {
  const s = await setup(); const effect = db.doc(`${s.f.paths.scopeControl}/effects/${id(3)}`); const before = await state(s.f);
  await assert.rejects(db.runTransaction(async (tx) => {
    const ticket = await s.f.prepare(tx, s.current, command(3)); tx.create(effect, { synthetic: true }); s.f.apply(tx, ticket); throw new Error("abort");
  }));
  assert.equal((await effect.get()).exists, false); assert.deepEqual(await state(s.f), before);
  await db.runTransaction(async (tx) => {
    const ticket = await s.f.prepare(tx, s.current, command(3)); tx.create(effect, { synthetic: true }); s.f.apply(tx, ticket);
  });
  const docs = await db.getAll(effect, db.doc(s.f.paths.scopeControl)); assert(docs[0]!.updateTime!.isEqual(docs[1]!.updateTime!));
});
test("fence forged and cross-transaction tickets fail before any staging", async () => {
  const s = await setup(); await assert.rejects(db.runTransaction(async (tx) => s.f.apply(tx, { kind: "financial-fence-ticket", replay: false })), FenceError);
  const ticket = await db.runTransaction((tx) => s.f.prepare(tx, s.current, command(3)));
  await assert.rejects(db.runTransaction(async (tx) => s.f.apply(tx, ticket)), FenceError);
});
test("fence ticket is single-use and second application aborts the whole transaction", async () => {
  const s = await setup(); await rejectedUnchanged(s.f, () => db.runTransaction(async (tx) => {
    const ticket = await s.f.prepare(tx, s.current, command(3)); s.f.apply(tx, ticket); s.f.apply(tx, ticket);
  }));
});
test("fence multiple preparations across instances cannot lose an invalidation in one transaction", async () => {
  const s = await setup(); const other = new FinancialFence(db, await principal(), deployment);
  await rejectedUnchanged(s.f, () => db.runTransaction(async (tx) => {
    const one = await s.f.prepare(tx, s.current, command(3));
    const two = await other.prepare(tx, s.current, command(4)); s.f.apply(tx, one); other.apply(tx, two);
  }));
});
test("fence replay capability is explicit and immutable before application", async () => {
  const s = await setup(); await s.f.change(s.current, command(3)); const before = await state(s.f);
  await db.runTransaction(async (tx) => {
    const ticket = await s.f.prepare(tx, s.current, command(3)); assert.equal(ticket.replay, true); assert(Object.isFrozen(ticket)); s.f.apply(tx, ticket);
  });
  assert.deepEqual(await state(s.f), before);
});
test("fence policy replacement cannot adopt a scope enrolled under another registration", async () => {
  const s = await setup(); const changed = { ...s.current.policy!.control, registrationId: id(999), policyRegistrationId: id(999) };
  const { format, kind, identity, registrationId, policyRegistrationId } = changed;
  const batch = db.batch(); for (const p of [s.f.paths.policyControl, s.f.paths.policyRegistration]) batch.set(db.doc(p), changed);
  batch.set(db.doc(s.f.paths.policyEnrollment), { format, kind, identity, registrationId, policyRegistrationId }); await batch.commit();
  await assert.rejects(s.f.observe({ policy: id(999), scope: id(102) }), FenceError);
});
test("fence rejects forged principal and production deployment before persistence", async () => {
  assert.throws(() => new FinancialFence(db, { uid: "owner-a", provider: "google.com" }, deployment));
  const p = await principal(); assert.throws(() => new FinancialFence(db, p, { ...deployment, environment: "production" }));
});
test("fence unregistered transaction serializes with registration without a post-registration legacy effect", async () => {
  const f = new FinancialFence(db, await principal(), deployment); const effect = db.doc(`${f.paths.scopeControl}/effects/${id(3)}`);
  const results = await Promise.allSettled([
    db.runTransaction(async (tx) => { await f.check(tx, empty()); tx.create(effect, { synthetic: true }); }, { maxAttempts: 1 }),
    f.change(empty(), { kind: "register-policy", requestId: id(1), registrationId: id(101) }),
  ]);
  assert(results.some((r) => r.status === "fulfilled")); const e = await effect.get(); const registered = await db.doc(f.paths.policyControl).get();
  if (e.exists && registered.exists) assert(e.updateTime!.toMillis() <= registered.updateTime!.toMillis());
});
test("fence safe-integer overflow aborts control and receipt writes", async () => {
  const s = await setup(); const batch = db.batch(); const high = { ...s.current.scope!.control, eligibilityVersion: Number.MAX_SAFE_INTEGER };
  for (const p of [s.f.paths.scopeControl, s.f.paths.scopeRegistration]) batch.set(db.doc(p), high); await batch.commit();
  await rejectedUnchanged(s.f, async () => s.f.change(await s.f.observe(s.enrollment), command(3)));
  assert.equal((await db.doc(`${s.f.paths.scopeControl}/receipts/${id(3)}`).get()).exists, false);
});
test("fence oversized stored document rejects before transition writes", async () => {
  const s = await setup(); await db.doc(s.f.paths.scopeControl).update({ padding: "x".repeat(FENCE_LIMIT.documentBytes) });
  await rejectedUnchanged(s.f, () => s.f.change(s.current, command(3)));
});
test("fence exact operation SDK budget is seven reads and three writes; replay writes zero", async (t) => {
  const s = await setup(); const original = db.runTransaction.bind(db); let reads = 0; let writes = 0;
  const counted = async <T>(callback: (tx: Transaction) => Promise<T>, options?: ReadWriteTransactionOptions): Promise<T> => original(async (tx) => {
    const get = tx.get.bind(tx); const getAll = tx.getAll.bind(tx); const create = tx.create.bind(tx); const set = tx.set.bind(tx);
    tx.get = ((...args: Parameters<typeof get>) => { reads++; return get(...args); }) as typeof tx.get;
    tx.getAll = ((...args: Parameters<typeof getAll>) => { reads += args.length; return getAll(...args); }) as typeof tx.getAll;
    tx.create = ((...args: Parameters<typeof create>) => { writes++; return create(...args); }) as typeof tx.create;
    tx.set = ((...args: Parameters<typeof set>) => { writes++; return set(...args); }) as typeof tx.set;
    return callback(tx);
  }, options ?? { maxAttempts: 1 });
  db.runTransaction = counted as typeof db.runTransaction;
  try {
    await s.f.change(s.current, command(3)); assert.equal(reads, 7); assert.equal(writes, 3);
    reads = 0; writes = 0; await s.f.change(s.current, command(3)); assert.equal(reads, 7); assert.equal(writes, 0);
    const other = new FinancialFence(db, await principal("good-b"), deployment);
    const observation = await other.observe({ policy: id(101), scope: null }); reads = 0; writes = 0;
    await other.change(observation, { kind: "register-scope", requestId: id(6), registrationId: id(106) });
    assert.equal(reads, 7); assert.equal(writes, 4);
    t.diagnostic(JSON.stringify({ reads, replayWrites: 0, transitionWrites: 3, registrationWrites: writes, limits: FENCE_LIMIT }));
  } finally { db.runTransaction = original; }
});
