import assert from "node:assert/strict";
import { test } from "node:test";

const endpoint = "http://127.0.0.1:5001/demo-nospace-wallet/us-central1/walletApi/v1/account-binding";

test("real Functions emulator entry stays closed without production adapters and has no CORS", async () => {
  assert.equal(process.env.GCLOUD_PROJECT, "demo-nospace-wallet");
  assert.equal(process.env.FIRESTORE_EMULATOR_HOST, "127.0.0.1:8080");
  const result = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json",
    authorization: "Bearer private-synthetic-token", origin: "https://untrusted.invalid" }, body: "{}" });
  assert.equal(result.status, 503);
  assert.deepEqual(await result.json(), { error: "service-not-configured" });
  assert.equal(result.headers.get("cache-control"), "no-store");
  assert.equal(result.headers.has("access-control-allow-origin"), false);
});

test("real Functions emulator measures actual bytes even when content length is not provided by caller", async () => {
  const result = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" },
    body: `{${" ".repeat(32 * 1024 - 1)}}` });
  assert.equal(result.status, 413);
  assert.deepEqual(await result.json(), { error: "request-too-large" });
  assert.equal(result.headers.get("cache-control"), "no-store");
});

test("Functions truncated JSON sample does not reflect its request secret", async () => {
  const result = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" },
    body: '{"purchaseToken":"synthetic-redaction-marker"' });
  const body = await result.text();
  assert.ok(result.status >= 400);
  assert.equal(body.includes("synthetic-redaction-marker"), false);
});
