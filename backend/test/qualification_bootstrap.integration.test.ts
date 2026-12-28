import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { qualificationLocalFixture } from "./qualification_local_fixtures.js";
import { metrics } from "../src/relational/connection.js";
import { MARKER_QUERY, SESSION_QUERY, validateNeonMarker, validateNeonSession } from "../src/neon/session.js";
import { parseQualificationConfig } from "../src/qualification/config.js";
import { qualificationBootstrap } from "../src/qualification/bootstrap.js";

type Fixture = Awaited<ReturnType<typeof qualificationLocalFixture>>;

test("A3 owned local PostgreSQL/TLS minimal bootstrap; not Neon reset/provider acceptance",
  { skip: !process.env.NOSPACE_QUALIFICATION_LOCAL_FIXTURE }, async t => {
    const f = await qualificationLocalFixture(t);
    await preflight(t, f); await passwordSequence(t, f); await readerAcceptance(t, f); await drift(t, f);
  });

async function preflight(t: TestContext, f: Fixture): Promise<void> {
  await t.test("version, database ownership and effective/session identity mismatches fail before bootstrap", async () => {
    const wrong = parseQualificationConfig({ ...f.config, neon: { ...f.config.neon, postgresVersion: f.config.neon.postgresVersion + 1 } });
    await assert.rejects(f.admin.query(qualificationBootstrap(wrong).initializeSql), /qualification-bootstrap-target-rejected/u);
    await f.admin.query("ROLLBACK");
    await assert.rejects(f.inspect.query(f.bootstrap.initializeSql), /qualification-bootstrap-target-rejected/u);
    await f.inspect.query("ROLLBACK");
    await f.inspect.query("SET ROLE qual_local_owner");
    try { await assert.rejects(f.inspect.query(f.bootstrap.initializeSql), /qualification-bootstrap-target-rejected/u); }
    finally { await f.inspect.query("ROLLBACK; RESET ROLE"); }
  });
  await t.test("wrong database and dirty target fail before creating the reader or adopting objects", async () => {
    await assert.rejects(f.owner.query(f.bootstrap.initializeSql), /qualification-bootstrap-target-rejected/u);
    await f.owner.query("ROLLBACK");
    await f.admin.query("CREATE TABLE public.local_canary(id integer)");
    await assert.rejects(f.admin.query(f.bootstrap.initializeSql), /qualification-bootstrap-target-rejected/u);
    await f.admin.query("ROLLBACK");
    assert.equal((await f.control.query("SELECT count(*)::integer n FROM pg_roles WHERE rolname=$1", [f.config.neon.user])).rows[0].n, 0);
    await f.admin.query("DROP TABLE public.local_canary");
  });
  await t.test("fresh bootstrap commits exactly two singleton marker tables with reader still NOLOGIN", async () => {
    await f.admin.query(f.bootstrap.initializeSql);
    const tables = await f.admin.query("SELECT tablename FROM pg_tables WHERE schemaname='finance' ORDER BY tablename");
    assert.deepEqual(tables.rows.map(r => r.tablename), ["deployment", "lifecycle_schema"]);
    const marker = await f.admin.query(MARKER_QUERY); validateNeonMarker(f.config.neon, marker.rows, marker.rowCount);
    assert.equal((await f.admin.query("SELECT rolcanlogin FROM pg_roles WHERE rolname=$1", [f.config.neon.user])).rows[0].rolcanlogin, false);
    await assert.rejects(f.admin.query("INSERT INTO finance.lifecycle_schema VALUES(false,2)"));
    await assert.rejects(f.admin.query("INSERT INTO finance.lifecycle_schema VALUES(true,2)"));
  });
  await t.test("repeated database/bootstrap fails without changing original marker rows", async () => {
    await assert.rejects(f.owner.query(f.bootstrap.createDatabaseSql));
    await assert.rejects(f.admin.query(f.bootstrap.initializeSql), /qualification-bootstrap-target-rejected/u);
    await f.admin.query("ROLLBACK");
    const r = await f.admin.query(MARKER_QUERY); validateNeonMarker(f.config.neon, r.rows, r.rowCount);
  });
}

async function passwordSequence(t: TestContext, f: Fixture): Promise<void> {
  const reader = f.config.neon.user;
  await t.test("NOLOGIN begins with NULL password; local seed and reset emulation preserve flags, OID and membership direction", async () => {
    const before = (await f.admin.query("SELECT oid,rolcanlogin,rolinherit,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=$1", [reader])).rows;
    assert.equal((await f.control.query("SELECT rolpassword IS NULL missing FROM pg_authid WHERE rolname=$1", [reader])).rows[0].missing, true);
    await f.admin.query(`ALTER ROLE "${reader}" PASSWORD 'SYNTHETIC_LOCAL_THROWAWAY_42!'`);
    // PostgreSQL-only emulation; this is deliberately NOT a mock claiming the Neon control plane was exercised.
    await f.admin.query(`ALTER ROLE "${reader}" PASSWORD 'SYNTHETIC_LOCAL_FINAL_42!'`);
    const after = await f.admin.query("SELECT oid,rolcanlogin,rolinherit,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=$1", [reader]);
    assert.deepEqual(after.rows, before);
    const outgoing = await f.admin.query("SELECT count(*)::integer n FROM pg_auth_members WHERE member=$1", [before[0].oid]);
    assert.equal(outgoing.rows[0].n, 0);
    const incoming = await f.admin.query("SELECT admin_option,inherit_option,set_option FROM pg_auth_members WHERE roleid=$1", [before[0].oid]);
    assert.deepEqual(incoming.rows, [{ admin_option: true, inherit_option: false, set_option: false }]);
    const p = f.direct("SYNTHETIC_LOCAL_FINAL_42!");
    try { await assert.rejects(p.query("SELECT 1")); } finally { await p.end(); }
  });
  await t.test("explicit local-only activation accepts final SCRAM password and refuses old seed; ACLs remain read-only", async () => {
    await f.admin.query(`ALTER ROLE "${reader}" LOGIN`);
    const old = f.direct("SYNTHETIC_LOCAL_THROWAWAY_42!");
    try { await assert.rejects(old.query("SELECT 1")); } finally { await old.end(); }
    const p = f.direct("SYNTHETIC_LOCAL_FINAL_42!");
    try {
      const session = await p.query(SESSION_QUERY); validateNeonSession(f.config.neon, session.rows, session.rowCount);
      const marker = await p.query(MARKER_QUERY); validateNeonMarker(f.config.neon, marker.rows, marker.rowCount);
      const functions = await p.query("SELECT count(*)::integer n FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='finance'");
      assert.equal(functions.rows[0].n, 0);
    } finally { await p.end(); }
  });
}

async function readerAcceptance(t: TestContext, f: Fixture): Promise<void> {
  await t.test("existing direct-TLS Neon checkout accepts the minimal schema without financial functions or tables", async () => {
    const client = await f.db.connect(metrics()); client.release();
  });
  await t.test("turning off read-only does not permit writes, temp tables, schema creation or privilege escalation", async () => {
    const p = f.direct("SYNTHETIC_LOCAL_FINAL_42!");
    try {
      await p.query("SET default_transaction_read_only=off");
      for (const sql of ["UPDATE finance.deployment SET mode='diagnostic'", "DELETE FROM finance.lifecycle_schema",
        "CREATE TEMP TABLE forbidden(id integer)", "CREATE TABLE public.forbidden(id integer)", "CREATE SCHEMA forbidden",
        "SET ROLE qual_local_owner"]) await assert.rejects(p.query(sql));
    } finally { await p.end(); }
  });
  await t.test("lineage loss and missing marker SELECT deny admission; restoration grants no financial publication", async () => {
    await f.admin.query("UPDATE finance.deployment SET identity=$1", ["b".repeat(64)]);
    try { await assert.rejects(f.db.connect(metrics())); }
    finally { await f.admin.query("UPDATE finance.deployment SET identity=$1", [f.config.neon.deploymentIdentity]); }
    await f.admin.query(`REVOKE SELECT ON finance.deployment FROM "${f.config.neon.user}"`);
    try { await assert.rejects(f.db.connect(metrics())); }
    finally { await f.admin.query(`GRANT SELECT ON finance.deployment TO "${f.config.neon.user}"`); }
  });
}

async function drift(t: TestContext, f: Fixture): Promise<void> {
  const reader = `"${f.config.neon.user}"`;
  await f.admin.query("CREATE ROLE qual_local_drift NOLOGIN");
  const cases = [
    [`GRANT qual_local_drift TO ${reader}`, `REVOKE qual_local_drift FROM ${reader}`],
    [`GRANT UPDATE(mode) ON finance.deployment TO ${reader}`, `REVOKE UPDATE(mode) ON finance.deployment FROM ${reader}`],
    [`GRANT TEMPORARY ON DATABASE p2_neon_arena TO ${reader}`, `REVOKE TEMPORARY ON DATABASE p2_neon_arena FROM ${reader}`],
    ["GRANT CREATE ON SCHEMA public TO PUBLIC", "REVOKE CREATE ON SCHEMA public FROM PUBLIC"],
    ["CREATE FUNCTION public.qual_local_unsafe() RETURNS integer LANGUAGE sql AS 'SELECT 1'; GRANT EXECUTE ON FUNCTION public.qual_local_unsafe() TO PUBLIC", "DROP FUNCTION public.qual_local_unsafe()"],
    ["ALTER DEFAULT PRIVILEGES IN SCHEMA finance GRANT INSERT ON TABLES TO PUBLIC", "ALTER DEFAULT PRIVILEGES IN SCHEMA finance REVOKE INSERT ON TABLES FROM PUBLIC"],
    [`GRANT SET ON PARAMETER default_transaction_read_only TO ${reader}`, `REVOKE SET ON PARAMETER default_transaction_read_only FROM ${reader}`],
    [`GRANT MAINTAIN ON finance.deployment TO ${reader}`, `REVOKE MAINTAIN ON finance.deployment FROM ${reader}`],
  ];
  for (const [grant, revoke] of cases) await t.test("minimal reader rejects effective privilege drift: " + grant, async () => {
    const issuer = grant!.includes("ON PARAMETER") ? f.control : f.admin;
    await issuer.query(grant!);
    try { await assert.rejects(f.db.connect(metrics())); } finally { await issuer.query(revoke!); }
  });
  await t.test("restored reader passes unchanged guards and pool closes without retry or reopening", async () => {
    const client = await f.db.connect(metrics()); client.release();
    await f.db.close(); await assert.rejects(f.db.connect(metrics()));
  });
}
