import assert from "node:assert/strict";
import { test } from "node:test";
import { qualificationBootstrap } from "../src/qualification/bootstrap.js";
import { a3Config } from "./qualification_a3_fixtures.js";

test("bootstrap renders fresh exact-target phases without password, login activation or existing financial migrations", () => {
  const c = a3Config(); const b = qualificationBootstrap(c);
  assert.equal(b.executable, false); assert.ok(b.status.startsWith("BLOCKED"));
  assert.equal(b.createDatabaseSql, 'CREATE DATABASE "p2_neon_arena" TEMPLATE template0;');
  assert.match(b.initializeSql, /^BEGIN;/u); assert.match(b.initializeSql, /COMMIT;$/u);
  assert.equal((b.initializeSql.match(/CREATE TABLE /gu) ?? []).length, 2);
  assert.match(b.initializeSql, /CREATE ROLE "p2_neon_reader_arena" NOLOGIN/u);
  assert.match(b.initializeSql, /GRANT SELECT ON finance.deployment,finance.lifecycle_schema/u);
  assert.match(b.initializeSql, /demo-nospace-wallet/u); assert.match(b.initializeSql, new RegExp(c.neon.deploymentIdentity, "u"));
  for (const forbidden of ["IF NOT EXISTS", "ON CONFLICT", "DROP ", "PASSWORD ", '" LOGIN', "CREATE FUNCTION", "finance.accounts",
    "finance.purchases", "finance.entitlements", "GRANT SELECT ON ALL", "GRANT EXECUTE", "neon_superuser", "SQL001"]) {
    assert.ok(!b.initializeSql.includes(forbidden));
  }
  assert.ok(b.activation.startsWith("BLOCKED")); assert.ok(b.boundaries.some(v => v.includes("PASSWORD NULL")));
});
