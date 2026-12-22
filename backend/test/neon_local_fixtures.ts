import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { randomBytes } from "node:crypto";
import type { TestContext } from "node:test";
import { Pool } from "pg";
import { NeonDatabase } from "../src/neon/connection.js";
import { parseNeonConfig } from "../src/neon/config.js";
import { rawNeonConfig } from "./neon_fixtures.js";

/** Explicitly owned, new loopback cluster only; never read an existing financial fixture descriptor. */
export async function localNeonFixture(t: TestContext) {
  const file = process.env.NEOSPACE_NEON_LOCAL_FIXTURE; assert.ok(file);
  const input = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(input.kind, "owned-neon-local-tls-fixture-v1"); assert.equal(input.host, "127.0.0.1");
  assert.ok(Number.isInteger(input.port) && input.port >= 1024 && input.port <= 65535);
  const directory = realpathSync(input.directory);
  assert.equal(readFileSync(resolve(directory, "fixture-owner.txt"), "utf8"), input.owner);
  const ca = readFileSync(resolve(directory, "server.crt"));
  const options = { host: "127.0.0.1", port: input.port, user: "postgres", max: 1,
    connectionTimeoutMillis: 1000, query_timeout: 30000, ssl: { rejectUnauthorized: true, ca, servername: input.tlsHost } };
  const control = new Pool({ ...options, database: "postgres" }); t.after(() => control.end());
  const actual = (await control.query("SHOW data_directory")).rows[0].data_directory;
  assert.equal(realpathSync(actual), realpathSync(resolve(directory, "data")), "Stop before DDL if this is not the new owned cluster");
  const suffix = randomBytes(6).toString("hex"), database = "p2_neon_test_" + suffix, user = "p2_neon_reader_" + suffix;
  await control.query(`CREATE DATABASE ${database}`);
  const admin = new Pool({ ...options, database }); t.after(() => admin.end());
  await prepareSchema(admin, database, user);
  const version = Number((await admin.query("SHOW server_version_num")).rows[0].server_version_num);
  const config = parseNeonConfig({ ...rawNeonConfig(), database, user, postgresVersion: version });
  const db = new NeonDatabase(config, async () => "synthetic-local-fixture", value => new Pool({ ...value,
    host: "127.0.0.1", port: input.port, ssl: { ...(value.ssl as object), ca } }));
  t.after(() => db.close());
  return { admin, db, database, user, config, directory };
}

async function prepareSchema(admin: Pool, database: string, user: string): Promise<void> {
  const scripts = ["001_financial_core.sql", "002_financial_guards.sql", "003_financial_lifecycle.sql",
    "004_lifecycle_audit.sql", "005_lifecycle_mutations.sql", "006_consumption_guards.sql", "007_migration_rehearsal.sql"];
  for (const file of scripts) await admin.query(readFileSync(resolve("sql", file), "utf8"));
  await admin.query("INSERT INTO finance.deployment VALUES(true,$1,'demo-nospace-wallet','test','diagnostic',1)", ["a".repeat(64)]);
  await admin.query(`CREATE ROLE ${user} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
  await admin.query(`REVOKE CREATE,TEMPORARY ON DATABASE ${database} FROM PUBLIC; REVOKE CREATE ON SCHEMA public FROM PUBLIC`);
  await admin.query("REVOKE ALL ON ALL FUNCTIONS IN SCHEMA finance FROM PUBLIC");
  await admin.query(`GRANT USAGE ON SCHEMA finance TO ${user}; GRANT SELECT ON ALL TABLES IN SCHEMA finance TO ${user};
    GRANT EXECUTE ON FUNCTION finance.api_guard(text),finance.audit_projection(text) TO ${user}`);
}
