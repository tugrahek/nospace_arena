import { test } from "node:test";
import assert from "node:assert/strict";
import type { PoolClient } from "pg";
import { publicationFixture, request } from "./staging_publication_fixtures.js";
import { publishEmptyStaging, lookupStagingPublication, renewStagingSession } from "../src/staging/publication.js";
import { parseStagingConfig, parseStagingRecoveryConfig, stagingConfigDigest } from "../src/staging/config.js";
import { stagingReadiness } from "../src/staging/authority.js";

test("real empty initialization audits and publishes atomically; unchanged guard/readiness open only afterward", async () => {
  const f = await publicationFixture(); const reader = f.reader(); assert.equal(await stagingReadiness(reader), false); await reader.close();
  const r = request(); const c = await f.issuer(); await publishEmptyStaging(c, f.config, r); await c.end();
  await f.withAdmin(async db => {
    assert.equal((await db.query("SELECT state FROM finance.migration_stage")).rows[0].state, "published");
    assert.equal((await db.query("SELECT count(*)::int n FROM finance.accounts WHERE balance=0 AND NOT frozen")).rows[0].n, 1);
    await db.query("SELECT finance.audit_all($1)", [f.config.syntheticUids[0]]);
    assert.equal((await db.query("SELECT count(*)::int n FROM finance.commands")).rows[0].n, 0);
  });
  const ready = f.reader(); assert.equal(await stagingReadiness(ready), true); await ready.close();
  const again = await f.issuer(); await assert.rejects(publishEmptyStaging(again, f.config, request()), /rejected/u); await again.end();
});
function lostCommit(client: PoolClient, after: boolean): PoolClient {
  return new Proxy(client, { get(target, key) {
    if (key !== "query") { const v = Reflect.get(target, key); return typeof v === "function" ? v.bind(target) : v; }
    return async (q: { text: string }) => {
      if (q.text === "COMMIT" && !after) throw new Error("SYNTHETIC_BEFORE_COMMIT");
      const result = await target.query(q);
      if (q.text === "COMMIT") throw new Error("SYNTHETIC_AFTER_COMMIT"); return result;
    };
  } });
}
for (const after of [false, true]) test(`real transaction COMMIT loss after=${after}: fresh exact lookup, no financial retry`, async () => {
  const f = await publicationFixture(); const r = request(); const c = await f.issuer();
  await assert.rejects(publishEmptyStaging(lostCommit(c, after), f.config, r), /unknown/u); await c.end();
  const lookup = await f.issuer(); assert.equal(await lookupStagingPublication(lookup, f.config, r), after ? "published" : "unknown");
  assert.equal(await lookupStagingPublication(lookup, f.config, { ...r, token: "0".repeat(64) }), "unknown"); await lookup.end();
  await f.withAdmin(async a => { assert.equal((await a.query("SELECT count(*)::int n FROM finance.accounts")).rows[0].n, after ? 1 : 0); });
});
test("owner renewal of an expired session retains publication and never initializes data again", async () => {
  const f = await publicationFixture(); const r = request(); let c = await f.issuer();
  await publishEmptyStaging(c, f.config, r); await c.end();
  const previous = { ...f.config, sessionExpiresAt: "2000-01-01T00:00:00.000Z" };
  await f.withAdmin(async a => {
    await a.query("UPDATE ops.publication_approval SET config=$1::jsonb,config_digest=$2", [JSON.stringify(previous), stagingConfigDigest(previous)]);
    await a.query("UPDATE ops.publication_sessions SET expires_at='2000-01-01'");
  });
  const expired = f.reader(); assert.equal(await stagingReadiness(expired), false); await expired.close();
  const next = parseStagingConfig({ ...f.config, sessionExpiresAt: new Date(Date.now() + 7200000).toISOString() });
  c = await f.issuer(); const renewal = { id: request().id, token: r.token };
  await renewStagingSession(c, previous, next, renewal); await c.end();
  c = await f.issuer(); assert.equal(await lookupStagingPublication(c, next, renewal), "published"); await c.end();
  const active = f.reader(next); assert.equal(await stagingReadiness(active), true); await active.close();
  const stale = f.reader(); assert.equal(await stagingReadiness(stale), false); await stale.close();
  await f.withAdmin(async a => {
    assert.equal((await a.query("SELECT id FROM ops.staging_publication")).rows[0].id, r.id);
    assert.equal((await a.query("SELECT count(*)::int n FROM finance.migration_stage")).rows[0].n, 1);
    assert.equal((await a.query("SELECT count(*)::int n FROM ops.publication_sessions")).rows[0].n, 2);
    assert.equal((await a.query("SELECT config_digest FROM ops.staging_deployment")).rows[0].config_digest, stagingConfigDigest(next));
  });
});

test("expired exact recovery authenticates SQL issuer and provenance without reactivating the session", async () => {
  const f = await publicationFixture(); const r = request(); let c = await f.issuer();
  try { await publishEmptyStaging(c, f.config, r); } finally { await c.end(); }
  const clock = Date.now; Date.now = () => Date.parse(f.config.sessionExpiresAt) + 1;
  try {
    const retained = parseStagingRecoveryConfig(JSON.parse(JSON.stringify(f.config)));
    c = await f.issuer();
    try {
      assert.equal(await lookupStagingPublication(c, f.config, r), "published");
      assert.equal(await lookupStagingPublication(c, retained, r), "published");
      for (const bad of [{ ...r, id: request().id }, { ...r, token: request().token }]) assert.equal(await lookupStagingPublication(c, retained, bad), "unknown");
      const wrong = parseStagingRecoveryConfig({ ...retained, database: "p2_staging_other" });
      assert.equal(await lookupStagingPublication(c, wrong, r), "unknown");
      await assert.rejects(publishEmptyStaging(c, retained, request()));
      await assert.rejects(renewStagingSession(c, retained, retained, request()));
      await assert.rejects(c.query("SELECT ops.publication_outcome($1,$2)", [r.id, r.token]), /issuer/u);
    } finally { await c.end(); }
    const reader = f.reader; assert.throws(() => reader());
    const runtime = await f.connect(f.runtime);
    try { await assert.rejects(lookupStagingPublication(runtime as unknown as PoolClient, retained, r), /rejected/u); } finally { await runtime.end(); }
  } finally { Date.now = clock; }
  await f.withAdmin(async a => { await a.query("UPDATE ops.publication_approval SET source_evidence='{}'"); });
  c = await f.issuer(); try { assert.equal(await lookupStagingPublication(c, f.config, r), "unknown"); } finally { await c.end(); }
});

for (const after of [false, true]) test(`renewal COMMIT loss after=${after} reconciles after expiry without financial retry`, async () => {
  const f = await publicationFixture(); const r = request(); let c = await f.issuer();
  try { await publishEmptyStaging(c, f.config, r); } finally { await c.end(); }
  const next = parseStagingConfig({ ...f.config, sessionExpiresAt: new Date(Date.now() + 7200000).toISOString() });
  const renewal = { id: request().id, token: r.token }; c = await f.issuer();
  try { await assert.rejects(renewStagingSession(lostCommit(c, after), f.config, next, renewal), /unknown/u); } finally { await c.end(); }
  const clock = Date.now; Date.now = () => Date.parse(next.sessionExpiresAt) + 1;
  c = await f.issuer(); try { assert.equal(await lookupStagingPublication(c, next, renewal), after ? "published" : "unknown"); }
  finally { Date.now = clock; await c.end(); }
  await f.withAdmin(async a => {
    assert.equal((await a.query("SELECT count(*)::int n FROM finance.migration_stage")).rows[0].n, 1);
    assert.equal((await a.query("SELECT count(*)::int n FROM finance.accounts")).rows[0].n, 1);
  });
});
