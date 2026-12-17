import assert from "node:assert/strict";
import { test } from "node:test";
import { dispatchHttp, normalizeNativeRequest, walletApi } from "../src/functions.js";
import type { ApiRequest } from "../src/api_contracts.js";

test("legacy Functions declaration is omitted, private and internal-only", () => {
  assert.equal(walletApi.__endpoint.omit, true);
  assert.equal(walletApi.__endpoint.ingressSettings, "ALLOW_INTERNAL_ONLY");
  assert.deepEqual(walletApi.__endpoint.httpsTrigger?.invoker, ["private"]);
});

test("retired adapter preserves byte limits without an exposed Functions route", async () => {
  const result = await dispatchHttp({ method: "POST", path: "/v1/purchases/verify", headers: {}, rawBody: Buffer.alloc(32769) });
  assert.equal(result.status, 413);
  assert.deepEqual(result.body, { error: "request-too-large" });
  assert.equal(result.headers["Cache-Control"], "no-store");
});

for (const [path, method] of [["/v1/account-binding", "POST"], ["/v1/checkout-intents", "POST"],
  ["/v1/purchases/verify", "POST"], ["/v1/paid-wallet", "GET"],
  [`/v1/checkout-intents/${"a".repeat(64)}/status`, "GET"], ["/v1/paid-catalog", "GET"], ["/v1/paid-unlocks", "POST"],
  [`/v1/paid-unlocks/${"a".repeat(64)}`, "GET"], ["/v1/paid-entitlements", "GET"]] as const) {
  test(`retired adapter has no financial composition: ${path}`, async () => {
    const result = await dispatchHttp({ method, path, headers: {}, rawBody: Buffer.from(method === "POST" ? "{}" : "") });
    assert.equal(result.status, 503); assert.deepEqual(result.body, { error: "service-not-configured" });
    assert.equal(result.headers["Cache-Control"], "no-store"); assert.equal(result.headers["Access-Control-Allow-Origin"], undefined);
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
