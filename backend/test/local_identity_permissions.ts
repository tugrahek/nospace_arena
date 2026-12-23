import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { metrics } from "../src/relational/connection.js";
import type { LocalIdentityDatabase } from "../src/identity/local/connection.js";
import { boundedIdentityOperation } from "../src/identity/local/budget.js";
import type { localIdentityFixture } from "./local_identity_fixtures.js";
import { id } from "./identity_contract_fixtures.js";
type Fixture = Awaited<ReturnType<typeof localIdentityFixture>>;

export async function identityPermissions(t: TestContext, f: Fixture): Promise<void> {
  const journal = f.pool("p3_identity_journal_app"), enroller = f.pool("p3_identity_enroller_app");
  const legacy = f.pool("p1_app"), stranger = f.pool("p3_untrusted_app");
  const tests = [
    ["journal cannot enroll", journal, "SELECT identity_local.enroll_prepared('durable-guest',$1)", [id(1)]],
    ["journal cannot register ownership", journal, "SELECT identity_local.register_ownership('foreign',$1,$1,$1,$1,'new_guest')", [id(1)]],
    ["journal cannot call diagnostic enrollment", journal, "SELECT finance.enroll('foreign',$1)", [id(1)]],
    ["journal cannot directly read other owners", journal, "SELECT * FROM identity_local.owners", []],
    ["journal cannot directly insert request", journal, "INSERT INTO identity_local.requests(uid) VALUES('foreign')", []],
    ["enroller cannot write preparation", enroller, "SELECT identity_local.create_request('foreign',$1,'purchase_preparation',$1,$1,$1)", [id(1)]],
    ["enroller cannot call diagnostic enrollment", enroller, "SELECT finance.enroll('foreign',$1)", [id(1)]],
    ["enroller cannot rewrite ownership", enroller, "UPDATE identity_local.owners SET active=false", []],
    ["enroller cannot mutate wallet", enroller, "UPDATE finance.accounts SET balance=100", []],
    ["registrar cannot enroll", f.registrar, "SELECT identity_local.enroll_prepared('durable-guest',$1)", [id(1)]],
    ["legacy financial runtime cannot enter new registry", legacy, "SELECT identity_local.read_ownership('durable-guest')", []],
    ["PUBLIC stranger cannot use new functions", stranger, "SELECT identity_local.read_ownership('durable-guest')", []],
  ] as const;
  for (const [name, pool, sql, values] of tests) await t.test(name, async () => {
    await assert.rejects(pool.query(sql, [...values]), (e: unknown) => {
      assert.equal((e as { code: string }).code, "42501"); return true;
    });
  });
  await defaultFunctionIsolation(t, f); await admissionDrift(t, f);
}

async function defaultFunctionIsolation(t: TestContext, f: Fixture): Promise<void> {
  await t.test("new owner function defaults do not grant PUBLIC execution", async () => {
    await f.admin.query("SET ROLE p3_identity_owner; CREATE FUNCTION identity_local.future_probe() RETURNS integer LANGUAGE sql AS 'SELECT 1'; RESET ROLE");
    try {
      const r = await f.admin.query("SELECT has_function_privilege('p3_untrusted_app','identity_local.future_probe()','EXECUTE') allowed");
      assert.equal(r.rows[0].allowed, false);
    } finally { await f.admin.query("DROP FUNCTION identity_local.future_probe()"); }
  });
}

async function admitted(db: LocalIdentityDatabase): Promise<void> {
  await boundedIdentityOperation(1000, async budget => { const c = await db.connect(metrics(1000), budget); c.release(); });
}

async function admissionDrift(t: TestContext, f: Fixture): Promise<void> {
  const app = "p3_identity_journal_app", db = f.makeDatabase("journal");
  const drift = [
    ["owner column write", `GRANT UPDATE(active) ON identity_local.owners TO ${app}`, `REVOKE UPDATE(active) ON identity_local.owners FROM ${app}`],
    ["unexpected owner SELECT", `GRANT SELECT ON identity_local.owners TO ${app}`, `REVOKE SELECT ON identity_local.owners FROM ${app}`],
    ["SET-reachable financial role", `GRANT p1_runtime TO ${app} WITH INHERIT FALSE, SET TRUE`, `REVOKE p1_runtime FROM ${app}`],
    ["cross-profile enroller authority", `GRANT p3_identity_enroller TO ${app}`, `REVOKE p3_identity_enroller FROM ${app}`],
    ["schema CREATE", `GRANT CREATE ON SCHEMA identity_local TO ${app}`, `REVOKE CREATE ON SCHEMA identity_local FROM ${app}`],
    ["default PUBLIC writer", "ALTER DEFAULT PRIVILEGES FOR ROLE p3_identity_owner IN SCHEMA identity_local GRANT INSERT ON TABLES TO PUBLIC",
      "ALTER DEFAULT PRIVILEGES FOR ROLE p3_identity_owner IN SCHEMA identity_local REVOKE INSERT ON TABLES FROM PUBLIC"],
    ["PUBLIC function", "CREATE FUNCTION public.identity_probe() RETURNS integer LANGUAGE sql AS 'SELECT 1'", "DROP FUNCTION public.identity_probe()"],
    ["parameter authority", `GRANT SET ON PARAMETER default_transaction_read_only TO ${app}`, `REVOKE SET ON PARAMETER default_transaction_read_only FROM ${app}`],
  ];
  for (const [name, grant, revoke] of drift) await t.test("checkout denies privilege drift: " + name, async () => {
    await f.admin.query(grant!);
    try { await assert.rejects(admitted(db), /outcome-unknown/u); }
    finally { await f.admin.query(revoke!); }
    await admitted(db);
  });
  await t.test("wrong deployment identity fails without fallback", async () => {
    await f.admin.query("UPDATE identity_local.deployment SET identity=$1", [id(998)]);
    try { await assert.rejects(admitted(db), /outcome-unknown/u); }
    finally { await f.admin.query("UPDATE identity_local.deployment SET identity=$1", [f.identity]); }
    await admitted(db);
  });
}
