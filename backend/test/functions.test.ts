import assert from "node:assert/strict";
import { test } from "node:test";
import { dispatchHttp, normalizeNativeRequest } from "../src/functions.js";
import type { ApiRequest } from "../src/api_contracts.js";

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

for (const [path, method] of [["/v1/paid-catalog", "GET"], ["/v1/paid-unlocks", "POST"],
  [`/v1/paid-unlocks/${"a".repeat(64)}`, "GET"], ["/v1/paid-entitlements", "GET"]] as const) {
  test(`new paid route remains fail-closed at real Functions entry: ${path}`, async () => {
    const url = `http://127.0.0.1:5001/demo-nospace-wallet/us-central1/walletApi${path}`;
    const result = await fetch(url, { method, headers: { "content-type": "application/json", authorization: "Bearer synthetic-only" }, ...(method === "POST" ? { body: "{}" } : {}) });
    assert.equal(result.status, 503); assert.deepEqual(await result.json(), { error: "service-not-configured" });
    assert.equal(result.headers.get("cache-control"), "no-store"); assert.equal(result.headers.has("access-control-allow-origin"), false);
  });
}

test("native empty GET normalization preserves strict actual-body/framing checks", async () => {
  const missing: ApiRequest = { method: "GET", path: "/v1/paid-catalog", headers: {}, rawBody: undefined as unknown as Buffer };
  for (const headers of [{}, { "content-length": "0" }]) {
    const normalized = normalizeNativeRequest({ ...missing, headers }, "1.1");
    assert.ok(Buffer.isBuffer(normalized.rawBody)); assert.equal(normalized.rawBody.length, 0);
    assert.equal((await dispatchHttp(normalized)).status, 503);
  }
  for (const headers of [{ "content-length": "1" }, { "content-length": "00" }, { "content-length": ["0"] }, { "transfer-encoding": "chunked" }]) {
    const normalized = normalizeNativeRequest({ ...missing, headers }, "1.1");
    assert.equal(normalized.rawBody, undefined); assert.equal((await dispatchHttp(normalized)).status, 400);
  }
  for (const protocol of ["2.0", "", undefined]) assert.equal(normalizeNativeRequest(missing, protocol), missing);
  const payload = { ...missing, rawBody: Buffer.from("{}") }; assert.equal(normalizeNativeRequest(payload, "1.1"), payload);
  const post = { ...missing, method: "POST" }; assert.equal(normalizeNativeRequest(post, "1.1"), post);
  const malformed = { ...missing, rawBody: "bad" as unknown as Buffer }; assert.equal(normalizeNativeRequest(malformed, "1.1"), malformed);
});
