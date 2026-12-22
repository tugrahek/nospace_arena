import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { metrics, transaction } from "../src/relational/connection.js";
import { TransactionFault } from "../src/relational/contracts.js";
import { localNeonFixture } from "./neon_local_fixtures.js";

test("owned local PostgreSQL/TLS exercises real SQL and pg lifecycle; this is NOT Neon provider acceptance",
  { skip: !process.env.NEOSPACE_NEON_LOCAL_FIXTURE }, async t => {
    const f = await localNeonFixture(t);
    await t.test("direct TLS checkout and shared read-only transaction admit empty diagnostic lineage", async () => {
      const m = metrics();
      const r = await transaction(f.db, m, async client => {
        return (await client.query("SELECT current_setting('transaction_isolation') isolation,current_setting('transaction_read_only') ro,count(*)::text n FROM finance.accounts")).rows[0];
      }, true);
      assert.deepEqual(r, { isolation: "serializable", ro: "on", n: "0" }); assert.equal(m.disposition, "confirmed");
    });
    await t.test("actual read-only server rejects writes and rolls back with no retry", async () => {
      let attempts = 0; const m = metrics();
      await assert.rejects(transaction(f.db, m, async client => { attempts++; await client.query("DELETE FROM finance.accounts"); }),
        error => error instanceof TransactionFault && error.disposition === "aborted");
      assert.equal(attempts, 1); assert.equal(m.disposition, "aborted");
    });
    await privilegeDrift(t, f);
    await t.test("lost lineage denies admission; restoration does not fabricate publication or accounts", async () => {
      await f.admin.query("UPDATE finance.deployment SET identity=$1", ["b".repeat(64)]);
      try { await assert.rejects(f.db.connect(metrics())); }
      finally { await f.admin.query("UPDATE finance.deployment SET identity=$1", [f.config.deploymentIdentity]); }
      assert.equal((await f.admin.query("SELECT count(*)::text n FROM finance.accounts")).rows[0].n, "0");
      assert.equal((await f.admin.query("SELECT count(*)::text n FROM finance.migration_stage")).rows[0].n, "0");
    });
    await t.test("pool closes once and cannot be reopened", async () => {
      const a = f.db.close(); assert.equal(f.db.close(), a); await a; await assert.rejects(f.db.connect(metrics()));
    });
  });

async function privilegeDrift(t: TestContext, f: Awaited<ReturnType<typeof localNeonFixture>>): Promise<void> {
    const drift = [
      [`GRANT p1_runtime TO ${f.user}`, `REVOKE p1_runtime FROM ${f.user}`],
      [`GRANT UPDATE(balance) ON finance.accounts TO ${f.user}`, `REVOKE UPDATE(balance) ON finance.accounts FROM ${f.user}`],
      [`GRANT CREATE ON SCHEMA public TO ${f.user}`, `REVOKE CREATE ON SCHEMA public FROM ${f.user}`],
      [`GRANT MAINTAIN ON finance.accounts TO ${f.user}`, `REVOKE MAINTAIN ON finance.accounts FROM ${f.user}`],
      ["CREATE FUNCTION public.neon_probe() RETURNS integer LANGUAGE sql AS 'SELECT 1'", "DROP FUNCTION public.neon_probe()"],
      ["ALTER DEFAULT PRIVILEGES FOR ROLE p1_owner IN SCHEMA finance GRANT INSERT ON TABLES TO PUBLIC",
        "ALTER DEFAULT PRIVILEGES FOR ROLE p1_owner IN SCHEMA finance REVOKE INSERT ON TABLES FROM PUBLIC"],
      [`GRANT SET ON PARAMETER default_transaction_read_only TO ${f.user}`, `REVOKE SET ON PARAMETER default_transaction_read_only FROM ${f.user}`]
    ];
    for (const [grant, revoke] of drift) await t.test("actual privilege drift denies checkout: " + grant, async () => {
      await f.admin.query(grant!);
      try { await assert.rejects(f.db.connect(metrics()), error => error instanceof TransactionFault && error.disposition === "aborted"); }
      finally { await f.admin.query(revoke!); }
    });
}
