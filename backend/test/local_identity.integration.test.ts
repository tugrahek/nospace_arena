import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { prepareLazyEnrollment } from "../src/identity/lazy_enrollment.js";
import { LocalEnrollmentJournal } from "../src/identity/local/journal.js";
import { enrollLocalIdentity } from "../src/identity/local/enrollment.js";
import { localIdentityFixture, register } from "./local_identity_fixtures.js";
import { id, principal, request } from "./identity_contract_fixtures.js";
import { identityPermissions } from "./local_identity_permissions.js";
import { identityFaults } from "./local_identity_faults.js";

type Fixture = Awaited<ReturnType<typeof localIdentityFixture>>;
type Run = ReturnType<typeof runner>;
function runner(f: Fixture) {
  const journalDb = f.makeDatabase("journal"), enrollerDb = f.makeDatabase("enroller");
  return { journalDb, enrollerDb, journal: new LocalEnrollmentJournal(journalDb),
    prepare: async (uid: string, n = 1) => prepareLazyEnrollment(await principal("anonymous", uid), request(n), new LocalEnrollmentJournal(journalDb)),
    enroll: async (uid: string, n = 1) => enrollLocalIdentity(await principal("anonymous", uid), id(n), enrollerDb) };
}

test("owned local PostgreSQL registry/journal/enrollment; no production or provider acceptance",
  { skip: !process.env.NOSPACE_IDENTITY_LOCAL_FIXTURE }, async t => {
    const f = await localIdentityFixture(t), r = runner(f);
    await basic(t, f, r); await concurrent(t, f, r); await crossOwnerConcurrent(t, f, r); await conflicts(t, f, r);
    await historical(t, f, r); await identityFaults(t, f); await identityPermissions(t, f);
  });

async function basic(t: TestContext, f: Fixture, r: Run): Promise<void> {
  await t.test("anonymous authentication/startup creates no registry, journal or wallet", async () => {
    await principal(); await principal();
    for (const table of ["identity_local.owners", "identity_local.requests", "finance.accounts"]) {
      assert.equal((await f.admin.query(`SELECT count(*)::text n FROM ${table}`)).rows[0].n, "0");
    }
    await assert.rejects(r.prepare("unregistered"), /ownership-unverified/u);
  });
  await t.test("positive registrar eligibility prepares durably without financial enrollment", async () => {
    const facts = await register(f, "durable-guest", 100);
    const result = await r.prepare(facts.uid);
    assert.equal(result.state, "enrollment_required"); assert.equal(result.receipt.enrollmentId, facts.enrollmentId);
    assert.equal((await f.admin.query("SELECT count(*)::text n FROM finance.accounts")).rows[0].n, "0");
    assert.deepEqual(await r.prepare(facts.uid), result);
  });
  await t.test("explicit local enrollment creates one zero account and immutable execution receipt", async () => {
    const first = await r.enroll("durable-guest"); assert.equal(first.outcome, "enrolled");
    assert.deepEqual(await r.enroll("durable-guest"), first);
    const a = (await f.admin.query("SELECT enrollment,balance::text,wallet_version::text,entitlement_version::text FROM finance.accounts WHERE uid='durable-guest'")).rows[0];
    assert.deepEqual(a, { enrollment: id(101), balance: "0", wallet_version: "0", entitlement_version: "0" });
    await f.admin.query("SELECT finance.audit_all('durable-guest')");
    for (const table of ["purchases", "commands", "ledger", "receipts", "grants"]) {
      assert.equal((await f.admin.query(`SELECT count(*)::text n FROM finance.${table}`)).rows[0].n, "0");
    }
  });
  await linkAndDuplicate(t, f, r);
}

async function linkAndDuplicate(t: TestContext, f: Fixture, r: Run): Promise<void> {
  await t.test("same UID Google link and second request retain the original enrollment identity", async () => {
    const linked = await principal("google.com", "durable-guest");
    const replay = await prepareLazyEnrollment(linked, request(), r.journal);
    assert.equal(replay.state, "already_enrolled"); assert.equal(replay.receipt.enrollmentId, id(101));
    await prepareLazyEnrollment(linked, request(2), r.journal);
    const result = await enrollLocalIdentity(linked, id(2), r.enrollerDb);
    assert.equal(result.outcome, "already_enrolled"); assert.equal(result.enrollmentId, id(101));
  });
  await t.test("request reason conflict rejects without replacing the durable original", async () => {
    await assert.rejects(prepareLazyEnrollment(await principal("anonymous", "durable-guest"),
      { ...request(), reason: "pending_purchase_recovery" }, r.journal), /enrollment-conflict/u);
    assert.equal((await f.admin.query("SELECT reason FROM identity_local.requests WHERE uid='durable-guest' AND request_id=$1", [id(1)])).rows[0].reason, "purchase_preparation");
  });
  await t.test("enroller cannot invent a preparation even for a known registered UID", async () => {
    await register(f, "no-request", 120); await assert.rejects(r.enroll("no-request"), /ownership-unverified/u);
    assert.equal((await f.admin.query("SELECT count(*)::text n FROM finance.accounts WHERE uid='no-request'")).rows[0].n, "0");
  });
}

async function concurrent(t: TestContext, f: Fixture, r: Run): Promise<void> {
  await t.test("concurrent duplicate preparation is create-only; explicit replay reconciles serialization", async () => {
    await register(f, "concurrent-guest", 200);
    const results = await Promise.allSettled([r.prepare("concurrent-guest"), r.prepare("concurrent-guest")]);
    assert.ok(results.some(x => x.status === "fulfilled"));
    for (const result of results) if (result.status === "rejected") assert.match(result.reason.message, /outcome-unknown/u);
    await r.prepare("concurrent-guest");
    assert.equal((await f.admin.query("SELECT count(*)::text n FROM identity_local.requests WHERE uid='concurrent-guest'")).rows[0].n, "1");
  });
  await t.test("concurrent exact enrollment creates one account; explicit retry retains exact outcome", async () => {
    const results = await Promise.allSettled([r.enroll("concurrent-guest"), r.enroll("concurrent-guest")]);
    assert.ok(results.some(x => x.status === "fulfilled"));
    for (const result of results) if (result.status === "rejected") assert.match(result.reason.message, /outcome-unknown/u);
    const result = await r.enroll("concurrent-guest"); assert.equal(result.enrollmentId, id(201));
    for (const table of ["finance.accounts", "identity_local.executions"]) {
      assert.equal((await f.admin.query(`SELECT count(*)::text n FROM ${table} WHERE uid='concurrent-guest'`)).rows[0].n, "1");
    }
  });
  await t.test("concurrent distinct requests for one owner cannot create a second account", async () => {
    await r.prepare("concurrent-guest", 2); await r.prepare("concurrent-guest", 3);
    await Promise.allSettled([r.enroll("concurrent-guest", 2), r.enroll("concurrent-guest", 3)]);
    const a = await r.enroll("concurrent-guest", 2), b = await r.enroll("concurrent-guest", 3);
    assert.equal(a.enrollmentId, b.enrollmentId);
    assert.equal((await f.admin.query("SELECT count(*)::text n FROM finance.accounts WHERE uid='concurrent-guest'")).rows[0].n, "1");
  });
}

async function conflicts(t: TestContext, f: Fixture, r: Run): Promise<void> {
  await t.test("registrar cannot reassociate game account, UID or enrollment identity", async () => {
    await assert.rejects(register(f, "durable-guest", 300), /enrollment-conflict/u);
    await assert.rejects(register(f, "foreign-uid", 100), /enrollment-conflict/u);
    assert.equal((await f.admin.query("SELECT enrollment_id FROM identity_local.owners WHERE uid='durable-guest'")).rows[0].enrollment_id, id(101));
  });
  await t.test("ownership revoked after preparation prevents enrollment and retains original journal", async () => {
    await register(f, "blocked-guest", 320); await r.prepare("blocked-guest");
    await f.registrar.query("SELECT identity_local.block_ownership($1,$2,$3)", ["blocked-guest", id(322), id(324)]);
    await assert.rejects(r.enroll("blocked-guest"), /ownership-unverified/u);
    assert.equal((await f.admin.query("SELECT count(*)::text n FROM identity_local.requests WHERE uid='blocked-guest'")).rows[0].n, "1");
    assert.equal((await f.admin.query("SELECT count(*)::text n FROM finance.accounts WHERE uid='blocked-guest'")).rows[0].n, "0");
  });
  await t.test("pending recovery cannot create an empty account for positively new eligibility", async () => {
    await register(f, "new-recovery-denied", 340);
    await assert.rejects(prepareLazyEnrollment(await principal("anonymous", "new-recovery-denied"),
      { ...request(), reason: "pending_purchase_recovery" }, r.journal), /ownership-unverified/u);
  });
  await t.test("ownership and request payloads reject UPDATE/DELETE even from the fixture administrator", async () => {
    await assert.rejects(f.admin.query("UPDATE identity_local.owners SET enrollment_id=$1 WHERE uid='durable-guest'", [id(999)]), /immutable-identity-record/u);
    await assert.rejects(f.admin.query("DELETE FROM identity_local.requests WHERE uid='durable-guest'"), /immutable-identity-record/u);
    await assert.rejects(f.admin.query("DELETE FROM identity_local.executions WHERE uid='durable-guest'"), /immutable-identity-record/u);
  });
}

async function crossOwnerConcurrent(t: TestContext, f: Fixture, r: Run): Promise<void> {
  await t.test("concurrent different owners retain distinct accounts and immutable enrollment IDs", async () => {
    await register(f, "parallel-owner-a", 260); await register(f, "parallel-owner-b", 280);
    await r.prepare("parallel-owner-a"); await r.prepare("parallel-owner-b");
    const results = await Promise.allSettled([r.enroll("parallel-owner-a"), r.enroll("parallel-owner-b")]);
    for (const x of results) if (x.status === "rejected") assert.match(x.reason.message, /outcome-unknown/u);
    const a = await r.enroll("parallel-owner-a"), b = await r.enroll("parallel-owner-b");
    assert.equal(a.enrollmentId, id(261)); assert.equal(b.enrollmentId, id(281));
    assert.notEqual(a.enrollmentId, b.enrollmentId);
    assert.equal((await f.admin.query("SELECT count(*)::text n FROM finance.accounts WHERE uid IN ('parallel-owner-a','parallel-owner-b')")).rows[0].n, "2");
  });
}

async function historical(t: TestContext, f: Fixture, r: Run): Promise<void> {
  await t.test("existing Firebase UID or absent history alone never establishes game ownership", async () => {
    await assert.rejects(register(f, "missing-history", 400, "existing_verified"), /ownership-unverified/u);
    await assert.rejects(r.prepare("missing-history"), /ownership-unverified/u);
    await register(f, "positive-history-sentinel", 420);
    await f.admin.query("UPDATE identity_local.owners SET ever_enrolled=true WHERE uid='positive-history-sentinel'");
    await assert.rejects(f.admin.query("UPDATE identity_local.owners SET ever_enrolled=false WHERE uid='positive-history-sentinel'"), /immutable-identity-record/u);
    await assert.rejects(r.prepare("positive-history-sentinel"), /ownership-unverified/u);
    assert.equal((await f.admin.query("SELECT count(*)::text n FROM finance.accounts WHERE uid='positive-history-sentinel'")).rows[0].n, "0");
  });
  await t.test("verified existing game ownership supports recovery without guest merge or transfer", async () => {
    await f.admin.query("SELECT finance.enroll($1,$2)", ["verified-existing-owner", id(441)]);
    await register(f, "verified-existing-owner", 440, "existing_verified");
    const p = await principal("google.com", "verified-existing-owner");
    const result = await prepareLazyEnrollment(p, { ...request(), reason: "pending_purchase_recovery" }, r.journal);
    assert.equal(result.state, "already_enrolled");
    assert.equal((await enrollLocalIdentity(p, id(1), r.enrollerDb)).outcome, "already_enrolled");
    assert.equal((await f.admin.query("SELECT enrollment FROM finance.accounts WHERE uid='durable-guest'")).rows[0].enrollment, id(101));
  });
}
