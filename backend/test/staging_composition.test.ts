import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { PoolClient } from "pg";
import type { DecodedIdToken } from "firebase-admin/auth";
import type { FinancialSession } from "../src/relational/connection.js";
import { ApiError } from "../src/api_contracts.js";
import { parseStagingConfig } from "../src/staging/config.js";
import { composeStaging } from "../src/staging/composition.js";
import { stagingEvent } from "../src/staging/telemetry.js";

test("staging composition retains Auth/limiter/compatibility order and cannot enter financial mutation/provider paths", async () => {
  const raw = JSON.parse(readFileSync("ops/staging-config.example.json", "utf8"));
  const c = parseStagingConfig({ ...raw, deploymentIdentity: "a".repeat(64), schemaDigest: "b".repeat(64),
    image: raw.image.replace("REPLACE_WITH_REVIEWED_IMAGE_DIGEST", "c".repeat(64)), proxyImage: raw.proxyImage.replace("REPLACE_WITH_REVIEWED_PROXY_DIGEST", "d".repeat(64)),
    sessionExpiresAt: new Date(Date.now() + 3600000).toISOString(), invokerExceptionApproved: true });
  const queries: string[] = []; const order: string[] = []; let limited = false; let keyCalls = 0;
  const client = { query: async (input: string | { text: string }) => {
    const text = typeof input === "string" ? input : input.text; queries.push(text);
    return { rows: text.includes("FROM finance.accounts") ? [{ balance: "0", wallet_version: "0", status: "active" }] : [] };
  }, release: () => {} } as unknown as PoolClient;
  const db: FinancialSession = { deployment: { host: "127.0.0.1", port: 5432, database: c.database,
    user: c.runtimeServiceAccount.replace(/\.gserviceaccount\.com$/u, ""), projectId: "demo-nospace-wallet", identity: c.deploymentIdentity, lifecycle: 2 },
    connect: async () => { order.push("session"); return client; }, close: async () => {} };
  const api = composeStaging(c, db, { verifyIdToken: async (token, revoked) => { order.push("auth"); assert.equal(revoked, true);
    if (token !== "synthetic") throw new Error("CANARY_AUTH");
    return { uid: c.syntheticUids[0], firebase: { sign_in_provider: "google.com" } } as DecodedIdToken;
  } }, async () => { order.push("limit"); if (limited) throw new ApiError(429, "rate-limited"); },
  { wrap: async () => { keyCalls++; throw new Error(); }, unwrap: async () => { keyCalls++; throw new Error(); } });
  const request = (path: string, body?: unknown, auth = "synthetic") => api({ method: body === undefined ? "GET" : "POST", path,
    headers: { authorization: "Bearer " + auth, "content-type": "application/json" }, rawBody: Buffer.from(body === undefined ? "" : JSON.stringify(body)) });
  assert.equal((await request("/v1/paid-wallet", undefined, "wrong")).status, 401); assert.equal(queries.length, 0);
  limited = true; assert.equal((await request("/v1/paid-wallet")).status, 429); assert.equal(queries.length, 0); limited = false; order.length = 0;
  const wallet = await request("/v1/paid-wallet"); assert.equal(wallet.status, 200); assert.deepEqual(order, ["auth", "limit", "session"]);
  assert.equal(queries[0], "BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY");
  assert.ok(queries.indexOf("SELECT finance.api_guard($1)") < queries.indexOf("SELECT finance.audit_projection($1)"));
  queries.length = 0;
  assert.equal((await request("/v1/account-binding", {})).status, 503);
  assert.equal((await request("/v1/purchases/verify", { intentId: "f".repeat(64), sku: "coins_500", purchaseToken: "synthetic-only" })).status, 503);
  assert.equal((await request("/v1/paid-unlocks", { requestId: "e".repeat(64), itemKind: "character", itemId: "drag", catalogVersion: 1 })).status, 503);
  assert.equal(queries.length, 0); assert.equal(keyCalls, 0);
  assert.throws(() => composeStaging(c, { ...db, deployment: { ...db.deployment, identity: "0".repeat(64) } }, { verifyIdToken: async () => { throw new Error(); } }, async () => {}, { wrap: async () => { throw new Error(); }, unwrap: async () => { throw new Error(); } }), /session-mismatch/u);
});
test("staging telemetry serializes fixed buckets only", () => {
  const log = JSON.parse(stagingEvent("request", 503, 1500));
  assert.deepEqual(log, { severity: "INFO", component: "isolated-staging", event: "request", statusClass: 5, durationBucket: "lt5000" });
  assert.throws(() => stagingEvent("CANARY_SECRET" as "request"));
  assert.equal(stagingEvent("unavailable").includes("ERROR"), true);
});
