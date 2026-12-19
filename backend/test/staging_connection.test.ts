import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { PoolClient, PoolConfig } from "pg";
import { metrics, transaction } from "../src/relational/connection.js";
import { FinancialDatabase } from "../src/relational/connection.js";
import { StagingDatabase, validateMarker } from "../src/staging/connection.js";
import { parseStagingConfig, stagingConfigDigest, stagingPublicationBinding } from "../src/staging/config.js";
import { stagingReadiness } from "../src/staging/authority.js";

function fixture() {
  const raw = JSON.parse(readFileSync("ops/staging-config.example.json", "utf8"));
  const c = parseStagingConfig({ ...raw, deploymentIdentity: "a".repeat(64), schemaDigest: "b".repeat(64),
    image: raw.image.replace("REPLACE_WITH_REVIEWED_IMAGE_DIGEST", "c".repeat(64)), proxyImage: raw.proxyImage.replace("REPLACE_WITH_REVIEWED_PROXY_DIGEST", "d".repeat(64)),
    sessionExpiresAt: new Date(Date.now() + 3600000).toISOString(), invokerExceptionApproved: true });
  const marker = { project_id: c.projectId, firebase_project_id: c.projectId, sql_instance: c.sqlInstance, database_name: c.database,
    runtime_identity: c.runtimeServiceAccount, deployment_identity: c.deploymentIdentity, image: c.image, schema_digest: c.schemaDigest,
    lineage_identity: c.deploymentIdentity, lineage_project: "demo-nospace-wallet", environment: "test", mode: "diagnostic",
    schema_version: 1, lifecycle: 2, synthetic_only: true, config_digest: stagingConfigDigest(c),
    publication_id: "e".repeat(64), binding: stagingPublicationBinding(c), publication_valid: true };
  return { c, marker };
}
test("staging rejects every wrong marker/lineage/configuration field and ambiguous row cardinality", () => {
  const { c, marker } = fixture(); validateMarker(c, [marker], 1);
  for (const field of Object.keys(marker)) assert.throws(() => validateMarker(c, [{ ...marker, [field]: null }], 1));
  assert.throws(() => validateMarker(c, [], 0)); assert.throws(() => validateMarker(c, [marker, marker], 2));
});
test("staging checks actual session privileges before body and destroys denied sessions; fixed P1 constructor unchanged", async () => {
  const { c, marker } = fixture(); let options: PoolConfig | undefined; let destroyed = false; let bodyCalls = 0;
  const safe = { db: c.database, role: c.runtimeServiceAccount.replace(/\.gserviceaccount\.com$/u, ""), elevated: false,
    owner_member: false, enroller_member: false, cloudsql_super: false, schema_writer: false, ops_writer: false, direct_writer: false, runtime_member: false,
    publisher_member: false, reader_isolated: true };
  let row: Record<string, unknown> = safe;
  const client = { query: async (q: { text?: string } | string) => {
    const text = typeof q === "string" ? q : q.text!;
    return { rowCount: 1, rows: [text.includes("CROSS JOIN") ? marker : row] };
  }, release: (broken?: boolean) => { destroyed = !!broken; } } as unknown as PoolClient;
  const db = new StagingDatabase(c, p => { options = p; return { connect: async () => client, end: async () => {} }; });
  assert.equal(options!.connectionTimeoutMillis, 1000); assert.equal(options!.max, 8); assert.equal(options!.password, undefined);
  assert.equal(await db.connect(metrics()), client); client.release();
  for (const field of ["elevated", "owner_member", "enroller_member", "cloudsql_super", "schema_writer", "ops_writer", "direct_writer", "runtime_member", "publisher_member", "reader_isolated"]) {
    row = { ...safe, [field]: field === "reader_isolated" ? false : true }; destroyed = false;
    await assert.rejects(transaction(db, metrics(), async () => { bodyCalls++; }), /unavailable/u); assert.equal(destroyed, true);
  }
  assert.equal(bodyCalls, 0); await db.close();
  assert.throws(() => new FinancialDatabase(db.deployment), /unavailable/u);
});
test("shared transaction keeps SERIALIZABLE, deadline setup, no callback retry and uncertain COMMIT semantics", async () => {
  const { c } = fixture(); const calls: string[] = []; let executions = 0; let destroyed = false;
  const client = { query: async (q: string | { text: string }) => {
    const text = typeof q === "string" ? q : q.text; calls.push(text);
    if (text === "COMMIT") throw new Error("CANARY_QUERY_LOSS"); return { rows: [] };
  }, release: (broken?: boolean) => { destroyed = !!broken; } } as unknown as PoolClient;
  const db = { deployment: { host: "127.0.0.1" as const, port: 5432, database: c.database, user: "test", projectId: "demo-nospace-wallet", identity: c.deploymentIdentity },
    connect: async () => client, close: async () => {} };
  const m = metrics(); await assert.rejects(transaction(db, m, async q => { executions++; await q.query("SELECT 1"); }), /unavailable/u);
  assert.equal(executions, 1); assert.equal(m.disposition, "uncertain"); assert.equal(destroyed, true);
  assert.equal(calls[0], "BEGIN ISOLATION LEVEL SERIALIZABLE"); assert.match(calls[1]!, /25s.*5s/u);
  assert.equal(calls.filter(x => x === "COMMIT").length, 1); assert.ok(!calls.includes("ROLLBACK"));
});
test("readiness never substitutes the staging marker for the original publication/compatibility guard", async () => {
  const { c } = fixture(); const queries: string[] = [];
  const client = { query: async (q: string | { text: string }) => {
    const text = typeof q === "string" ? q : q.text; queries.push(text);
    if (text === "SELECT finance.api_guard($1)") throw new Error("api-version-incompatible"); return { rows: [] };
  }, release: () => {} } as unknown as PoolClient;
  const db = { config: c, connect: async () => client } as unknown as StagingDatabase;
  assert.equal(await stagingReadiness(db), false);
  assert.equal(queries[0], "BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY");
  assert.ok(queries.includes("SELECT finance.api_guard($1)")); assert.ok(queries.includes("ROLLBACK"));
});
