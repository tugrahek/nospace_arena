import assert from "node:assert/strict";
import { after } from "node:test";
import { execFileSync } from "node:child_process";
import { createServer } from "node:net";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, mkdtempSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client } from "pg";
import type { PoolClient } from "pg";
import { parseStagingConfig, stagingConfigDigest } from "../src/staging/config.js";
import { fixtureCatalog } from "./paid_unlock_fixtures.js";
import { StagingDatabase } from "../src/staging/connection.js";

export const request = () => ({ id: randomBytes(32).toString("hex"), token: randomBytes(32).toString("hex") });
const evidence = resolve("../.godot/p2-staging-publication-implementation-20261218-01");
const bin = "C:/Program Files/PostgreSQL/18/bin/";
const sqlNames = ["001_financial_core.sql", "002_financial_guards.sql", "003_financial_lifecycle.sql", "004_lifecycle_audit.sql",
  "005_lifecycle_mutations.sql", "006_consumption_guards.sql", "007_migration_rehearsal.sql", "008_staging_bootstrap.sql", "009_staging_publication.sql"];
let boot: Promise<{ directory: string; data: string; port: number }> | undefined;
let shutdown: (() => void) | undefined;
after(() => { shutdown?.(); });
async function cluster() {
  if (!boot) boot = startCluster(); return boot;
}
async function startCluster() {
  mkdirSync(evidence, { recursive: true }); const directory = mkdtempSync(resolve(evidence, "sql-")); const data = resolve(directory, "pgdata");
  const sock = createServer(); await new Promise<void>(yes => sock.listen(0, "127.0.0.1", yes));
  const address = sock.address(); assert.ok(address && typeof address !== "string"); const port = address.port;
  await new Promise<void>(yes => sock.close(() => yes()));
  const run = (name: string, args: string[]) => execFileSync(bin + name, args, { encoding: "utf8", windowsHide: true, timeout: 35000,
    stdio: name === "pg_ctl.exe" ? "ignore" : "pipe" }) ?? "";
  writeFileSync(resolve(directory, "initdb.log"), run("initdb.exe", ["-D", data, "-U", "postgres", "--auth=trust", "--encoding=UTF8", "--locale=C"]));
  shutdown = () => { run("pg_ctl.exe", ["-D", data, "-m", "fast", "-w", "-t", "30", "stop"]); };
  run("pg_ctl.exe", ["-D", data, "-l", resolve(directory, "postgres.log"), "-o", `-h 127.0.0.1 -p ${port} -c max_connections=20 -c shared_buffers=32MB`, "-w", "-t", "30", "start"]);
  writeFileSync(resolve(directory, "ownership.json"), JSON.stringify({ directory, data: realpathSync(data), port, postgres: "18.1", localOnly: true }));
  return { directory, data, port };
}
/** Every database is fresh, in a newly owned cluster, with no retained diagnostic data access. */
export async function publicationFixture() {
  const owned = await cluster(); const raw = JSON.parse(readFileSync("ops/staging-config.example.json", "utf8"));
  const manifest = sqlNames.map(name => ({ name, sha256: createHash("sha256").update(readFileSync("sql/" + name)).digest("hex") }));
  const config = parseStagingConfig({ ...raw, database: "p2_staging_" + randomBytes(6).toString("hex"), deploymentIdentity: randomBytes(32).toString("hex"),
    schemaDigest: createHash("sha256").update(JSON.stringify(manifest)).digest("hex"), image: raw.image.replace("REPLACE_WITH_REVIEWED_IMAGE_DIGEST", "c".repeat(64)),
    proxyImage: raw.proxyImage.replace("REPLACE_WITH_REVIEWED_PROXY_DIGEST", "d".repeat(64)), sessionExpiresAt: new Date(Date.now() + 3600000).toISOString(), invokerExceptionApproved: true });
  const runtime = config.runtimeServiceAccount.replace(/\.gserviceaccount\.com$/u, ""); const publisher = `nospace-stg-publisher@${config.projectId}.iam`;
  const connect = async (user: string, database = config.database) => { const c = new Client({ host: "127.0.0.1", port: owned.port, database, user,
    connectionTimeoutMillis: 5000, statement_timeout: 120000, query_timeout: 125000 }); await c.connect(); return c; };
  const root = await connect("postgres", "postgres");
  assert.equal(realpathSync((await root.query("SHOW data_directory")).rows[0].data_directory), realpathSync(owned.data));
  await root.query('CREATE DATABASE "' + config.database + '" TEMPLATE template0'); await root.end();
  const admin = await connect("postgres");
  for (const name of sqlNames) {
    if (name.startsWith("008")) await admin.query("INSERT INTO finance.deployment VALUES(true,$1,'demo-nospace-wallet','test','diagnostic',1)", [config.deploymentIdentity]);
    await admin.query(readFileSync("sql/" + name, "utf8"));
  }
  await createLogins(admin, runtime, publisher);
  await approve(admin, config, runtime, publisher); await admin.end();
  const withAdmin = async <T>(body: (c: Client) => Promise<T>) => { const c = await connect("postgres"); try { return await body(c); } finally { await c.end(); } };
  const issuer = async () => await connect(publisher) as unknown as PoolClient;
  const reader = (active = config) => { const closing: Promise<void>[] = []; return new StagingDatabase(active, () => ({ connect: async () => {
    const c = await connect(runtime); return Object.assign(c, { release: () => { closing.push(c.end()); } }) as unknown as PoolClient;
  }, end: async () => { await Promise.all(closing); } })); };
  return { config, runtime, publisher, withAdmin, issuer, reader, connect, owned };
}
async function createLogins(c: Client, runtime: string, publisher: string) {
  for (const name of [runtime, publisher, "cloudsqlsuperuser"]) {
    if (!(await c.query("SELECT FROM pg_roles WHERE rolname=$1", [name])).rowCount) await c.query('CREATE ROLE "' + name + '" ' + (name === "cloudsqlsuperuser" ? "NOLOGIN" : "LOGIN"));
  }
  await c.query('GRANT p2_staging_reader TO "' + runtime + '"'); await c.query('GRANT p2_staging_publisher TO "' + publisher + '"');
  await c.query('GRANT CONNECT ON DATABASE "' + c.database + '" TO "' + runtime + '","' + publisher + '"');
}
async function approve(c: Client, config: ReturnType<typeof parseStagingConfig>, runtime: string, publisher: string) {
  const digest = stagingConfigDigest(config);
  await c.query(`INSERT INTO ops.staging_deployment VALUES(true,$1,$1,$2,$3,$4,$5,$6,$7,$8,true)`,
    [config.projectId, config.sqlInstance, config.database, config.runtimeServiceAccount, config.deploymentIdentity, config.image, config.schemaDigest, digest]);
  const evidence = { kind: "verified-empty-owned-staging/v1", upstream: "verified-empty",
    creationEvidence: { localOwnedCluster: true, database: config.database }, writerExclusion: { onlyPublisher: publisher, inspectedBy: "postgres" } };
  await c.query(`INSERT INTO ops.publication_approval(singleton,id,config,config_digest,catalog,publisher,runtime_login,trusted_administrators,source_evidence,schema_inventory,database_oid)
    SELECT true,$1,$2::jsonb,$3,$4::jsonb,$5,$6,ARRAY['postgres']::name[],$7::jsonb,ops.publication_inventory(),oid FROM pg_database WHERE datname=current_database()`,
    [request().id, JSON.stringify(config), digest, JSON.stringify(fixtureCatalog()), publisher, runtime, JSON.stringify(evidence)]);
}
