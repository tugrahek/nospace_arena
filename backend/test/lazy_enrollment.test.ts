import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { AuthenticationError, requireGooglePrincipal } from "../src/auth.js";
import type { VerifiedIdentityPrincipal } from "../src/identity/verified_principal.js";
import { EnrollmentContractError, prepareLazyEnrollment } from "../src/identity/lazy_enrollment.js";
import { claims, fixture, id, JournalModel, ownership, principal, request } from "./identity_contract_fixtures.js";

test("authentication and ordinary anonymous restart do not invoke enrollment", async () => {
  const journal = fixture();
  await principal(); await principal(); await principal("google.com");
  assert.equal(journal.calls, 0); assert.equal(journal.writes, 0);
});

test("forged and legacy Google principals fail before journal access", async () => {
  const journal = fixture();
  const p = await principal();
  const old = await requireGooglePrincipal("Bearer synthetic", { verifyIdToken: async () => claims("google.com") });
  for (const value of [{ ...p }, JSON.parse(JSON.stringify(p)), old]) {
    await assert.rejects(prepareLazyEnrollment(value as VerifiedIdentityPrincipal, request(), journal), AuthenticationError);
  }
  assert.equal(journal.calls, 0);
});

test("only bounded explicit financial requests are accepted; caller cannot select owner or merge", async () => {
  const p = await principal(), journal = fixture();
  for (const value of [null, {}, [], { ...request(), uid: "foreign" }, { ...request(), merge: true },
    { ...request(), reason: "gameplay" }, { ...request(), reason: "anonymous_sign_in" },
    { ...request(), reason: "account_link" }, { ...request(), reason: "account_recovery" },
    { ...request(), requestId: "x".repeat(65) }, { ...request(), requestId: "" }]) {
    await assert.rejects(prepareLazyEnrollment(p, value, journal), /invalid-request/u);
  }
  for (const budget of [0, -1, 1.5, 1001, Infinity]) {
    await assert.rejects(prepareLazyEnrollment(p, request(), journal, budget), /invalid-request/u);
  }
  assert.equal(journal.calls, 0);
});

test("positive authoritative new-guest eligibility prepares a journal entry, not an account", async () => {
  const journal = fixture(), result = await prepareLazyEnrollment(await principal(), request(), journal);
  assert.equal(result.state, "enrollment_required");
  assert.deepEqual(result.receipt, { ...request(), uid: "guest-a", gameAccountId: id(10), ownershipRevision: id(30), enrollmentId: id(20) });
  assert.equal(journal.writes, 1); assert.equal(journal.callbacks, 1);
  assert.equal(journal.owners.get("guest-a")?.financialState, "eligible_new");
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.receipt));
});

test("missing game-account ownership is UNKNOWN, never eligibility from absence", async () => {
  const journal = new JournalModel();
  await assert.rejects(prepareLazyEnrollment(await principal(), request(), journal), /ownership-unverified/u);
  assert.equal(journal.writes, 0);
});

test("unverified, foreign and malformed authority records fail without writes", async () => {
  for (const change of [{ ownership: "firebase_only" }, { uid: "foreign" }, { gameAccountId: "" },
    { ownershipRevision: "" }, { enrollmentId: "" }, { financialState: "unknown" }]) {
    const journal = fixture();
    journal.owners.set("guest-a", { ...ownership(), ...change } as ReturnType<typeof ownership>);
    await assert.rejects(prepareLazyEnrollment(await principal(), request(), journal), EnrollmentContractError);
    assert.equal(journal.writes, 0);
  }
});

test("Google recovery alone cannot establish actual game-account ownership", async () => {
  const journal = fixture();
  const recovered = await principal("google.com", "recovered-owner");
  await assert.rejects(prepareLazyEnrollment(recovered, request(), journal), /ownership-unverified/u);
  assert.equal(journal.writes, 0);
  assert.equal(journal.owners.get("guest-a")?.uid, "guest-a");
});

test("verified recovered game owner can prepare existing-only recovery without touching guest journal records", async () => {
  const journal = fixture();
  await prepareLazyEnrollment(await principal(), request(), journal);
  const guestKey = JSON.stringify(["guest-a", request().requestId]);
  const before = JSON.stringify(journal.receipts.get(guestKey));
  journal.owners.set("recovered-owner", { ...ownership("recovered-owner"), gameAccountId: id(11), enrollmentId: id(21), financialState: "enrolled" });
  const result = await prepareLazyEnrollment(await principal("google.com", "recovered-owner"),
    { ...request(), reason: "pending_purchase_recovery" }, journal);
  assert.equal(result.state, "already_enrolled"); assert.equal(result.receipt.uid, "recovered-owner");
  assert.equal(JSON.stringify(journal.receipts.get(guestKey)), before);
  assert.equal(journal.owners.get("guest-a")?.financialState, "eligible_new");
});

test("pending recovery can never create a new financial account", async () => {
  const journal = fixture();
  await assert.rejects(prepareLazyEnrollment(await principal(), { ...request(), reason: "pending_purchase_recovery" }, journal), /ownership-unverified/u);
  assert.equal(journal.writes, 0);
});

test("exact replay is idempotent with a single immutable journal write", async () => {
  const p = await principal(), journal = fixture();
  const first = await prepareLazyEnrollment(p, request(), journal);
  assert.deepEqual(await prepareLazyEnrollment(p, request(), journal), first);
  assert.equal(journal.writes, 1);
});

test("same-UID Google linking reuses the guest enrollment identity and request", async () => {
  const journal = fixture(), before = await prepareLazyEnrollment(await principal(), request(), journal);
  const after = await prepareLazyEnrollment(await principal("google.com"), request(), journal);
  assert.deepEqual(after, before); assert.equal(journal.writes, 1);
});

test("restart replays durable model data with a freshly verified identity", async () => {
  const first = fixture();
  const before = await prepareLazyEnrollment(await principal(), request(), first);
  const restarted = new JournalModel(first.owners, first.receipts);
  assert.deepEqual(await prepareLazyEnrollment(await principal(), request(), restarted), before);
  assert.equal(restarted.writes, 0);
});

test("concurrent exact requests serialize to one receipt and one enrollment identity", async () => {
  const journal = fixture(), p = await principal();
  const results = await Promise.all(Array.from({ length: 8 }, () => prepareLazyEnrollment(p, request(), journal)));
  assert.ok(results.every(r => JSON.stringify(r) === JSON.stringify(results[0])));
  assert.equal(journal.writes, 1); assert.equal(journal.calls, 8); assert.equal(journal.callbacks, 8);
});

test("distinct requests for one UID still target the same immutable enrollment", async () => {
  const journal = fixture(), p = await principal();
  const results = await Promise.all([prepareLazyEnrollment(p, request(1), journal), prepareLazyEnrollment(p, request(2), journal)]);
  assert.equal(results[0]!.receipt.enrollmentId, results[1]!.receipt.enrollmentId);
  assert.equal(journal.writes, 2);
});

test("same request ID with different reason is a conflict, not a replacement", async () => {
  const journal = fixture(), p = await principal();
  journal.owners.set(p.uid, { ...ownership(), financialState: "enrolled" });
  const first = await prepareLazyEnrollment(p, request(), journal);
  await assert.rejects(prepareLazyEnrollment(p, { ...request(), reason: "pending_purchase_recovery" }, journal), /enrollment-conflict/u);
  assert.deepEqual(await prepareLazyEnrollment(p, request(), journal), first);
  assert.equal(journal.writes, 1);
});

test("owner revision, game account and enrollment changes cannot rewrite previous receipts", async () => {
  for (const change of [{ ownershipRevision: id(31) }, { gameAccountId: id(11) }, { enrollmentId: id(21) }]) {
    const journal = fixture(), p = await principal();
    await prepareLazyEnrollment(p, request(), journal);
    const before = JSON.stringify([...journal.receipts]);
    journal.owners.set(p.uid, { ...ownership(), ...change });
    await assert.rejects(prepareLazyEnrollment(p, request(), journal), /enrollment-conflict/u);
    assert.equal(JSON.stringify([...journal.receipts]), before); assert.equal(journal.writes, 1);
  }
});

test("same request ID under a different verified owner cannot transfer guest ownership", async () => {
  const journal = fixture();
  const a = await prepareLazyEnrollment(await principal(), request(), journal);
  journal.owners.set("guest-b", { ...ownership("guest-b"), gameAccountId: id(11), enrollmentId: id(21) });
  const b = await prepareLazyEnrollment(await principal("anonymous", "guest-b"), request(), journal);
  assert.notEqual(a.receipt.enrollmentId, b.receipt.enrollmentId);
  assert.equal(journal.receipts.size, 2);
});

test("enrollment becoming ready preserves the receipt; no additional account mutation", async () => {
  const journal = fixture(), p = await principal();
  const before = await prepareLazyEnrollment(p, request(), journal);
  journal.owners.set(p.uid, { ...ownership(), financialState: "enrolled" });
  const after = await prepareLazyEnrollment(p, request(), journal);
  assert.equal(after.state, "already_enrolled"); assert.deepEqual(after.receipt, before.receipt);
  assert.equal(journal.writes, 1);
});

test("commit transport failure is UNKNOWN; exact retry reconciles without a second write", async () => {
  const journal = fixture(), p = await principal(); journal.failAfterCommit = true;
  await assert.rejects(prepareLazyEnrollment(p, request(), journal), error => {
    assert.ok(error instanceof EnrollmentContractError); assert.equal(error.code, "outcome-unknown");
    assert.equal(JSON.stringify(error).includes("private"), false); return true;
  });
  assert.equal(journal.writes, 1); assert.equal(journal.calls, 1);
  const restart = new JournalModel(journal.owners, journal.receipts);
  await prepareLazyEnrollment(await principal(), request(), restart);
  assert.equal(restart.writes, 0);
});

test("bounded stalled read cannot write after timeout or issue a late success", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const journal = fixture(), p = await principal();
  let finish!: () => void;
  journal.beforeRead = () => new Promise(resolve => { finish = resolve; });
  const pending = prepareLazyEnrollment(p, request(), journal, 10);
  const rejected = assert.rejects(pending, /outcome-unknown/u);
  await setImmediate(); t.mock.timers.tick(11); await rejected;
  finish(); await setImmediate();
  assert.equal(journal.writes, 0); assert.equal(journal.calls, 1);
});

test("timeout before commit aborts the staged journal write", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const journal = fixture(), p = await principal();
  let finish!: () => void;
  journal.beforeCommit = () => new Promise(resolve => { finish = resolve; });
  const pending = prepareLazyEnrollment(p, request(), journal, 10);
  const rejected = assert.rejects(pending, /outcome-unknown/u);
  await setImmediate(); t.mock.timers.tick(11); await rejected;
  finish(); await setImmediate(); assert.equal(journal.writes, 0);
});

test("principal expiry during ownership lookup prevents journaling", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const journal = fixture(), p = await principal();
  journal.beforeRead = async () => { t.mock.timers.setTime(p.expiresAtMs); };
  await assert.rejects(prepareLazyEnrollment(p, request(), journal), /outcome-unknown/u);
  assert.equal(journal.writes, 0);
});

test("concurrent ownership revision change aborts preparation without retry or journal replacement", async () => {
  const journal = fixture(), p = await principal();
  journal.beforeCommit = async () => { journal.owners.set(p.uid, { ...ownership(), ownershipRevision: id(31) }); };
  await assert.rejects(prepareLazyEnrollment(p, request(), journal), /outcome-unknown/u);
  assert.equal(journal.writes, 0); assert.equal(journal.calls, 1); assert.equal(journal.callbacks, 1);
});

test("mutable caller input is snapshotted before asynchronous work", async () => {
  const journal = fixture(), input = request();
  const pending = prepareLazyEnrollment(await principal(), input, journal);
  input.requestId = id(99);
  const result = await pending; assert.equal(result.receipt.requestId, id(1));
});
