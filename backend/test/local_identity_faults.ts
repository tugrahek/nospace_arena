import assert from "node:assert/strict";
import { Pool } from "pg";
import type { PoolConfig, PoolClient } from "pg";
import type { TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import { prepareLazyEnrollment } from "../src/identity/lazy_enrollment.js";
import { enrollLocalIdentity } from "../src/identity/local/enrollment.js";
import { LocalEnrollmentJournal } from "../src/identity/local/journal.js";
import { boundedIdentityOperation } from "../src/identity/local/budget.js";
import { metrics } from "../src/relational/connection.js";
import { localIdentityFixture, register } from "./local_identity_fixtures.js";
import { id, principal, request } from "./identity_contract_fixtures.js";
type Fixture = Awaited<ReturnType<typeof localIdentityFixture>>;

/** Real COMMIT executes, then the test transport drops the acknowledgement. Core is unchanged. */
export function lostCommitFactory(trace: string[]): (options: PoolConfig) => Pool {
  return options => {
    const pool = new Pool(options);
    return new Proxy(pool, { get(target, key) {
      if (key === "connect") return async () => commitClient(await target.connect(), trace);
      const value = Reflect.get(target, key); return typeof value === "function" ? value.bind(target) : value;
    } });
  };
}
function commitClient(client: PoolClient, trace: string[]): PoolClient {
  return new Proxy(client, { get(target, key) {
    if (key === "query") return async (...args: unknown[]) => {
      const q = args[0] as string | { text: string }, text = typeof q === "string" ? q : q.text;
      trace.push(text); const result = await Reflect.apply(target.query, target, args);
      if (text === "COMMIT") throw Object.assign(new Error("private-commit-ack-loss"), { code: "ECONNRESET" });
      return result;
    };
    if (key === "release") return (broken?: boolean) => { trace.push("release:" + broken); target.release(broken); };
    const value = Reflect.get(target, key); return typeof value === "function" ? value.bind(target) : value;
  } });
}

export async function identityFaults(t: TestContext, f: Fixture): Promise<void> {
  await t.test("journal COMMIT acknowledgement loss remains UNKNOWN; restart reconciles exact request", async () => {
    await register(f, "journal-unknown", 500); const trace: string[] = [];
    const db = f.makeDatabase("journal", lostCommitFactory(trace)), p = await principal("anonymous", "journal-unknown");
    await assert.rejects(prepareLazyEnrollment(p, request(), new LocalEnrollmentJournal(db)), /outcome-unknown/u);
    assert.equal(trace.filter(x => x === "COMMIT").length, 1); assert.equal(trace.includes("ROLLBACK"), false);
    assert.ok(trace.includes("release:true")); await db.close();
    const replay = await prepareLazyEnrollment(p, request(), new LocalEnrollmentJournal(f.makeDatabase("journal")));
    assert.equal(replay.receipt.enrollmentId, id(501));
    assert.equal((await f.admin.query("SELECT count(*)::text n FROM identity_local.requests WHERE uid='journal-unknown'")).rows[0].n, "1");
  });
  await enrollmentUnknown(t, f); await lockTimeout(t, f);
}

async function enrollmentUnknown(t: TestContext, f: Fixture): Promise<void> {
  await t.test("enrollment COMMIT acknowledgement loss is UNKNOWN and never creates another wallet", async () => {
    await register(f, "enrollment-unknown", 520); const p = await principal("anonymous", "enrollment-unknown"), trace: string[] = [];
    await prepareLazyEnrollment(p, request(), new LocalEnrollmentJournal(f.makeDatabase("journal")));
    const db = f.makeDatabase("enroller", lostCommitFactory(trace));
    await assert.rejects(enrollLocalIdentity(p, id(1), db), error => {
      assert.equal((error as Error).message, "outcome-unknown"); assert.equal(JSON.stringify(error).includes("private"), false); return true;
    });
    assert.equal(trace.filter(x => x.includes("enroll_prepared")).length, 1);
    assert.equal(trace.filter(x => x === "COMMIT").length, 1); assert.equal(trace.includes("ROLLBACK"), false);
    assert.ok(trace.includes("release:true")); await db.close();
    const replay = await enrollLocalIdentity(p, id(1), f.makeDatabase("enroller"));
    assert.equal(replay.outcome, "enrolled"); assert.equal(replay.enrollmentId, id(521));
    assert.equal((await f.admin.query("SELECT count(*)::text n FROM finance.accounts WHERE uid='enrollment-unknown'")).rows[0].n, "1");
  });
}

async function lockTimeout(t: TestContext, f: Fixture): Promise<void> {
  await t.test("real lock timeout aborts one attempt; explicit retry uses the same durable request", async () => {
    await register(f, "locked-guest", 540); const p = await principal("anonymous", "locked-guest");
    await prepareLazyEnrollment(p, request(), new LocalEnrollmentJournal(f.makeDatabase("journal")));
    const db = f.makeDatabase("enroller");
    await boundedIdentityOperation(1000, async b => { const c = await db.connect(metrics(1000), b); c.release(); });
    const client = await f.admin.connect();
    try {
      await client.query("BEGIN; SELECT 1 FROM identity_local.owners WHERE uid='locked-guest' FOR UPDATE");
      const rejected = assert.rejects(enrollLocalIdentity(p, id(1), db, 600), /outcome-unknown/u);
      assert.equal(await observedRowLock(f), true, "Real enrollment statement must wait on the owned row lock");
      await rejected;
    } finally { await client.query("ROLLBACK"); client.release(); }
    const result = await enrollLocalIdentity(p, id(1), f.makeDatabase("enroller"));
    assert.equal(result.enrollmentId, id(541));
    assert.equal((await f.admin.query("SELECT count(*)::text n FROM identity_local.executions WHERE uid='locked-guest'")).rows[0].n, "1");
  });
}

async function observedRowLock(f: Fixture): Promise<boolean> {
  for (let attempt = 0; attempt < 80; attempt++) {
    const r = await f.control.query("SELECT 1 FROM pg_stat_activity WHERE datname=$1 AND usename='p3_identity_enroller_app' AND wait_event_type='Lock' AND query LIKE '%enroll_prepared%'", [f.database]);
    if (r.rowCount) return true;
    await setTimeout(5);
  }
  return false;
}
