import { test } from "node:test";
import assert from "node:assert/strict";
import type { PoolClient } from "pg";
import { readFileSync } from "node:fs";
import { parseStagingConfig, parseStagingRecoveryConfig, assertStagingConfig, stagingConfigDigest, stagingPublicationBinding } from "../src/staging/config.js";
import { captureInitialization, initializationScope, assertPublicationRequest } from "../src/staging/publication_contracts.js";
import { publishEmptyStaging, lookupStagingPublication, renewStagingSession } from "../src/staging/publication.js";

function config() {
  const raw = JSON.parse(readFileSync("ops/staging-config.example.json", "utf8"));
  return parseStagingConfig({ ...raw, deploymentIdentity: "a".repeat(64), schemaDigest: "b".repeat(64),
    image: raw.image.replace("REPLACE_WITH_REVIEWED_IMAGE_DIGEST", "c".repeat(64)), proxyImage: raw.proxyImage.replace("REPLACE_WITH_REVIEWED_PROXY_DIGEST", "d".repeat(64)),
    sessionExpiresAt: new Date(Date.now() + 3600000).toISOString(), invokerExceptionApproved: true });
}
test("initialization proof rejects serialized copies, wrong clients and wrong source/target bindings", async () => {
  const c = config(); const row = { approval: "e".repeat(64), publisher: `nospace-stg-publisher@${c.projectId}.iam`, config: c, configDigest: stagingConfigDigest(c), databaseOid: 123 };
  let returned: unknown = row;
  const client = { query: async () => ({ rows: [{ proof: returned }] }) } as unknown as PoolClient;
  const proof = await captureInitialization(client, c); assert.equal(initializationScope(client, proof), c);
  assert.throws(() => initializationScope(client, JSON.parse(JSON.stringify(proof))), /rejected/u);
  assert.throws(() => initializationScope({} as PoolClient, proof), /rejected/u);
  for (const patch of [{ publisher: "unknown" }, { configDigest: "0".repeat(64) }, { config: { ...c, database: "wrong" } }, { approval: "x" }]) {
    returned = { ...row, ...patch }; await assert.rejects(captureInitialization(client, c), /rejected/u);
  }
  assert.throws(() => assertPublicationRequest({ id: "x", token: "y" }), /rejected/u);
});
test("COMMIT loss is unknown with no rollback, callback retry or fallback; missing receipt stays unknown", async () => {
  const c = config(); const calls: string[] = []; const request = { id: "d".repeat(64), token: "e".repeat(64) };
  const client = { query: async (q: { text: string } | string) => {
    const text = typeof q === "string" ? q : q.text; calls.push(text);
    if (text === "COMMIT") throw new Error("SYNTHETIC_COMMIT_LOSS");
    return { rows: [{ proof: { approval: "f".repeat(64), publisher: `nospace-stg-publisher@${c.projectId}.iam`, config: c, configDigest: stagingConfigDigest(c), databaseOid: 7 } }] };
  } } as unknown as PoolClient;
  await assert.rejects(publishEmptyStaging(client, c, request), /unknown/u);
  assert.equal(calls.filter(x => x.startsWith("SELECT ops.initialize_empty")).length, 1);
  assert.equal(calls.filter(x => x === "COMMIT").length, 1); assert.equal(calls.includes("ROLLBACK"), false);
  const absent = { query: async () => ({ rows: [{ result: null }] }) } as unknown as PoolClient;
  assert.equal(await lookupStagingPublication(absent, c, request), "unknown");
});
test("renewal permits expiry changes only and rejects immutable publication rebinding before SQL", async () => {
  const c = config(); const next = parseStagingConfig({ ...c, sessionExpiresAt: new Date(Date.now() + 7200000).toISOString() });
  assert.deepEqual(stagingPublicationBinding(c), stagingPublicationBinding(next));
  const changed = parseStagingConfig({ ...next, syntheticUids: ["other-test-user"] }); let calls = 0;
  const client = { query: async () => { calls++; } } as unknown as PoolClient;
  await assert.rejects(renewStagingSession(client, c, changed, { id: "a".repeat(64), token: "b".repeat(64) }), /rejected/u);
  assert.equal(calls, 0);
});

test("retained expired config issues recovery-only provenance, never active publication authority", async () => {
  const c = config(); const expired = { ...c, sessionExpiresAt: "2000-01-01T00:00:00.000Z" };
  assert.throws(() => parseStagingConfig(expired));
  const recovery = parseStagingRecoveryConfig(expired); assert.throws(() => assertStagingConfig(recovery));
  let queries = 0; const client = { query: async () => { queries++; return { rows: [{ result: null }] }; } } as unknown as PoolClient;
  const r = { id: "a".repeat(64), token: "b".repeat(64) };
  assert.equal(await lookupStagingPublication(client, recovery, r), "unknown"); const before = queries;
  await assert.rejects(publishEmptyStaging(client, recovery, r));
  await assert.rejects(renewStagingSession(client, recovery, recovery, r));
  await assert.rejects(captureInitialization(client, recovery));
  await assert.rejects(lookupStagingPublication(client, { ...recovery }, r));
  assert.equal(queries, before);
  assert.throws(() => parseStagingRecoveryConfig({ ...expired, database: "production" }));
  assert.throws(() => parseStagingRecoveryConfig({ ...expired, sessionExpiresAt: "2099-01-01" }));
});
