import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { assertNeonConfig, NEON_LIMITS, parseNeonConfig } from "../src/neon/config.js";
import { NeonDatabase } from "../src/neon/connection.js";
import { FinancialDatabase } from "../src/relational/connection.js";
import { rawNeonConfig, connectedNeon } from "./neon_fixtures.js";

test("Neon template is inactive; exact immutable synthetic profile cannot be forged by a serialized copy", () => {
  assert.throws(() => parseNeonConfig(JSON.parse(readFileSync("ops/neon-config.example.json", "utf8"))));
  const config = parseNeonConfig(rawNeonConfig()); assert.ok(Object.isFrozen(config)); assertNeonConfig(config);
  assert.throws(() => assertNeonConfig({ ...config }));
  assert.throws(() => assertNeonConfig(config, Date.parse(config.sessionExpiresAt)));
  assert.throws(() => assertNeonConfig(config, NaN));
  assert.throws(() => parseNeonConfig({ ...rawNeonConfig(), sessionExpiresAt: new Date(Date.now() + NEON_LIMITS.sessionMs + 60000).toISOString() }));
});

test("Neon configuration rejects alternate transports, arbitrary targets, production modes, credentials and SSL overrides", () => {
  const changes = [ { provider: "cloudsql" }, { mode: "production" }, { transport: "pooled" }, { syntheticOnly: false },
    { endpointId: "ep-example-000001-pooler", host: "ep-example-000001-pooler.eu-central-1.aws.neon.tech" },
    { host: "127.0.0.1" }, { host: "localhost" }, { host: "ep-example-000001.eu-central-1.aws.neon.tech.evil.invalid" },
    { host: "ep-other-000001.eu-central-1.aws.neon.tech" }, { host: "EP-example-000001.eu-central-1.aws.neon.tech" },
    { host: "ep-example-000001.eu-central-1.aws.neon.tech:5432" }, { host: "postgres://user:secret@invalid" },
    { database: "production" }, { database: "p1_lifecycle_preserved" }, { user: "postgres" }, { user: "neon_superuser" },
    { projectId: "../other" }, { branchId: "main" }, { deploymentIdentity: "0".repeat(64) },
    { postgresVersion: "180001" }, { postgresVersion: 190000 }, { sessionExpiresAt: "invalid" },
    { sessionExpiresAt: new Date(Date.now() - 1000).toISOString() }, { password: "private" },
    { ssl: { rejectUnauthorized: false } }, { connectionString: "postgres://private" }, { port: 5433 } ];
  for (const patch of changes) assert.throws(() => parseNeonConfig({ ...rawNeonConfig(), ...patch }), /invalid-neon/u);
  for (const value of [null, [], false, "profile", {}]) assert.throws(() => parseNeonConfig(value));
  const incomplete = rawNeonConfig(); delete incomplete.host; assert.throws(() => parseNeonConfig(incomplete));
});

test("existing pg receives explicit direct TLS, bounded pool, private password callback and no ambient URL", async () => {
  const f = connectedNeon(); const options = f.options();
  assert.deepEqual([options.host, options.port, options.user, options.database], [f.config.host, 5432, f.config.user, f.config.database]);
  assert.deepEqual(options.ssl, { rejectUnauthorized: true, minVersion: "TLSv1.2", servername: f.config.host });
  assert.equal(options.connectionString, undefined); assert.equal(options.sslnegotiation, "postgres");
  assert.equal(options.enableChannelBinding, true);
  assert.deepEqual([options.max, options.connectionTimeoutMillis, options.idleTimeoutMillis, options.query_timeout], [8, 1000, 1000, 30000]);
  assert.match(options.options!, /default_transaction_read_only=on.*search_path=pg_catalog.*statement_timeout=5000/u);
  assert.equal(typeof options.password, "function"); assert.ok(!JSON.stringify(f.db).includes("synthetic-not-a-provider-secret"));
  assert.equal("deployment" in f.db, false, "Neon never pretends its hostname is an approved loopback FinancialSession");
  await f.db.close();
});

test("invalid provenance and missing credentials reject before pool construction; loopback constructor remains strict", () => {
  let created = 0; const config = parseNeonConfig(rawNeonConfig());
  const factory = () => { created++; throw new Error("must-not-construct"); };
  assert.throws(() => new NeonDatabase({ ...config }, async () => "synthetic", factory));
  assert.throws(() => new NeonDatabase(config, undefined as never, factory)); assert.equal(created, 0);
  assert.throws(() => new FinancialDatabase({ host: config.host as "127.0.0.1", port: 5432,
    database: config.database, user: config.user, identity: config.deploymentIdentity, projectId: "demo-nospace-wallet", lifecycle: 2 }));
});

test("empty or failing password providers do not expose credential contents", async () => {
  for (const password of [async () => "", async () => { throw new Error("PRIVATE_CREDENTIAL_CANARY"); }]) {
    let callback: unknown;
    const db = new NeonDatabase(parseNeonConfig(rawNeonConfig()), password, options => {
      callback = options.password;
      return { connect: async () => { await (callback as () => Promise<string>)(); throw new Error("unreachable"); }, end: async () => {} };
    });
    await assert.rejects(db.connect({ poolWaitMs: 0 } as never), error => {
      assert.ok(error instanceof Error); assert.equal(error.message, "spending-unavailable"); return true;
    });
    await db.close();
  }
});
