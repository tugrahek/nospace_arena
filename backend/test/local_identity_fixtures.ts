import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Pool } from "pg";
import type { PoolConfig } from "pg";
import type { TestContext } from "node:test";
import { LocalIdentityDatabase } from "../src/identity/local/connection.js";
import { id } from "./identity_contract_fixtures.js";

/** Ownership/data-directory checks precede ANY DDL; old fixture kinds and arbitrary targets reject. */
async function ownedCluster(t: TestContext) {
  const file = process.env.NOSPACE_IDENTITY_LOCAL_FIXTURE; assert.ok(file);
  const input = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(input.kind, "owned-local-identity-postgres-v1"); assert.equal(input.host, "127.0.0.1");
  assert.ok(Number.isInteger(input.port) && input.port >= 1024 && input.port <= 65535);
  const root = dirname(realpathSync(file)), directory = realpathSync(input.directory);
  assert.ok(directory.startsWith(resolve(root, "local-cluster-")));
  assert.equal(readFileSync(resolve(directory, "fixture-owner.txt"), "utf8"), input.owner);
  const options = { host: "127.0.0.1", port: input.port as number, user: "postgres", max: 1,
    connectionTimeoutMillis: 1000, query_timeout: 30000, application_name: "nospace-owned-local-identity-tests" };
  const control = new Pool({ ...options, database: "postgres" }); t.after(() => control.end());
  const actual = (await control.query("SHOW data_directory")).rows[0].data_directory;
  assert.equal(realpathSync(actual), realpathSync(resolve(directory, "data")), "Stop before DDL: unowned server");
  assert.equal(resolve(input.databaseRecord), resolve(root, input.phase + "-database.json"));
  return { input, options, control, root, directory };
}

export async function localIdentityFixture(t: TestContext, restart = false) {
  const cluster = await ownedCluster(t);
  let record: { database: string; identity: string };
  if (restart) record = JSON.parse(readFileSync(cluster.input.databaseRecord, "utf8"));
  else {
    assert.equal(existsSync(cluster.input.databaseRecord), false, "Never overwrite prior fixture descriptor");
    record = { database: "p2_staging_c3local_" + randomBytes(6).toString("hex"), identity: randomBytes(32).toString("hex") };
    await cluster.control.query(`CREATE DATABASE ${record.database}`);
  }
  assert.match(record.database, /^p2_staging_c3local_[a-f0-9]+$/u); assert.match(record.identity, /^[a-f0-9]{64}$/u);
  const admin = new Pool({ ...cluster.options, database: record.database }); t.after(() => admin.end());
  if (!restart) {
    await schema(admin, record.identity); await roles(admin);
    writeFileSync(cluster.input.databaseRecord, JSON.stringify(record));
  }
  const makeDatabase = (purpose: "journal" | "enroller", factory?: (options: PoolConfig) => Pool) => {
    const db = new LocalIdentityDatabase({ host: "127.0.0.1", port: cluster.options.port, ...record,
      projectId: "demo-nospace-wallet", purpose }, factory);
    t.after(() => db.close()); return db;
  };
  const pool = (user: string) => { const p = new Pool({ ...cluster.options, database: record.database, user }); t.after(() => p.end()); return p; };
  return { ...cluster, ...record, admin, makeDatabase, pool, registrar: pool("p3_identity_registrar_app") };
}

async function schema(admin: Pool, identity: string): Promise<void> {
  const old = ["001_financial_core.sql", "002_financial_guards.sql", "003_financial_lifecycle.sql", "004_lifecycle_audit.sql",
    "005_lifecycle_mutations.sql", "006_consumption_guards.sql", "007_migration_rehearsal.sql"];
  for (const file of old) await admin.query(readFileSync(resolve("sql", file), "utf8"));
  await admin.query("INSERT INTO finance.deployment VALUES(true,$1,'demo-nospace-wallet','test','diagnostic',1)", [identity]);
  for (const file of ["008_staging_bootstrap.sql", "009_staging_publication.sql", "010_local_identity_registry.sql", "011_local_identity_enrollment.sql"]) {
    await admin.query(readFileSync(resolve("sql", file), "utf8"));
  }
  await admin.query("INSERT INTO identity_local.deployment VALUES(true,$1,(SELECT oid FROM pg_database WHERE datname=current_database()),true)", [identity]);
}

async function roles(admin: Pool): Promise<void> {
  for (const purpose of ["journal", "enroller", "registrar"]) {
    await admin.query(`CREATE ROLE p3_identity_${purpose}_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOREPLICATION NOBYPASSRLS`);
    await admin.query(`GRANT p3_identity_${purpose} TO p3_identity_${purpose}_app`);
  }
  await admin.query("CREATE ROLE p3_untrusted_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS");
  await admin.query("CREATE ROLE p1_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOREPLICATION NOBYPASSRLS; GRANT p1_runtime TO p1_app");
}

/** Synthetic independent registrar assertions only, never token-derived production ownership. */
export async function register(f: Awaited<ReturnType<typeof localIdentityFixture>>, uid: string, n: number, qualification = "new_guest") {
  const facts = { uid, gameAccountId: id(n), enrollmentId: id(n + 1), ownershipRevision: id(n + 2), evidenceId: id(n + 3), qualification };
  await f.registrar.query("SELECT identity_local.register_ownership($1,$2,$3,$4,$5,$6)", Object.values(facts));
  return facts;
}
