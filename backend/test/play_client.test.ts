import assert from "node:assert/strict";
import { test } from "node:test";
import { googlePlayTransport, PlayClient } from "../src/play_client.js";
import { VerificationError } from "../src/verification_contracts.js";

test("V2 client pins trusted host/package, encodes token, disables redirects/retries", async () => {
  const token = "synthetic/?#%token";
  const client = new PlayClient({ async request(options) {
    assert.equal(options.url, "https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.tugrahek.nospace/purchases/productsv2/tokens/" + encodeURIComponent(token));
    assert.equal(options.method, "GET");
    assert.equal(options.maxRedirects, 0);
    assert.equal(options.retry, false);
    assert.equal(options.timeout, 100);
    return { safe: true };
  } }, 100);
  assert.deepEqual(await client.getPurchase(token), { safe: true });
});

for (const [status, code] of [[429, "play-transient"], [500, "play-transient"], [503, "play-transient"],
  [401, "play-auth"], [403, "play-auth"], [400, "play-invalid"], [404, "play-invalid"],
  [410, "play-invalid"], [302, "play-unavailable"]] as const) {
  test(`HTTP ${status} is sanitized as ${code}`, async () => {
    const client = new PlayClient({ async request() {
      throw { response: { status }, message: "secret-token-bearing-url", config: { headers: "private-oauth" } };
    } });
    await assert.rejects(client.getPurchase("secret-purchase-token"), (error: unknown) => {
      assert.ok(error instanceof VerificationError);
      assert.equal(error.code, code);
      assert.equal(error.stack?.includes("secret-purchase-token"), false);
      assert.equal(JSON.stringify(error).includes("private-oauth"), false);
      assert.equal("cause" in error, false);
      return true;
    });
  });
}

test("timeout is bounded even when injected transport ignores abort", async () => {
  const client = new PlayClient({ request: () => new Promise(() => {}) }, 10);
  await assert.rejects(client.getPurchase("synthetic"), (error: unknown) =>
    error instanceof VerificationError && error.code === "play-timeout");
});

test("network errors and invalid tokens do not expose raw errors or call Google", async () => {
  let calls = 0;
  const client = new PlayClient({ async request() { calls++; throw new Error("private-network-details"); } });
  for (const token of ["", " ", "x".repeat(16_385)]) await assert.rejects(client.getPurchase(token), /invalid-request/u);
  assert.equal(calls, 0);
  await assert.rejects(client.getPurchase("synthetic"), /play-unavailable/u);
  assert.throws(() => new PlayClient({ async request() { return {}; } }, 30_001), /invalid-request/u);
});

test("a transient failure can be retried successfully without implicit transport replay", async () => {
  let attempts = 0;
  const client = new PlayClient({ async request() {
    if (++attempts === 1) throw { response: { status: 503 } };
    return { verified: true };
  } });
  await assert.rejects(client.getPurchase("synthetic"), /play-transient/u);
  assert.deepEqual(await client.getPurchase("synthetic"), { verified: true });
  assert.equal(attempts, 2);
});

test("consume pins POST/package/catalog, encodes token, has no body and requires explicit HTTP success", async () => {
  let calls = 0;
  const client = new PlayClient({ async request(options) {
    calls++;
    assert.equal(options.url, "https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.tugrahek.nospace/purchases/products/coins_500/tokens/synthetic%2F%3F:consume");
    assert.equal(options.method, "POST");
    assert.equal(options.retry, false); assert.equal(options.maxRedirects, 0);
    assert.equal("data" in options, false); assert.equal("body" in options, false);
    return { status: 204, data: "" };
  } });
  await client.consumePurchase("coins_500", "synthetic/?");
  await assert.rejects(client.consumePurchase("unknown", "synthetic/?"), /invalid-request/u);
  await assert.rejects(client.consumePurchase("coins_500", " "), /invalid-request/u);
  assert.equal(calls, 1);
});

test("consume rejects absent/invalid statuses and nonempty bodies, never interpreting errors as success", async () => {
  for (const result of [undefined, {}, { status: "200", data: "" }, { status: 403, data: "" },
    { status: 302, data: "" }, { status: 200, data: { secret: "PRIVATE" } }]) {
    const client = new PlayClient({ async request() { return result; } });
    await assert.rejects(client.consumePurchase("coins_500", "synthetic"), /play-unavailable/u);
  }
});

test("consume timeout is bounded; HTTP failures are sanitized and never replayed", async () => {
  await assert.rejects(new PlayClient({ request: () => new Promise(() => {}) }, 5)
    .consumePurchase("coins_500", "synthetic"), /play-timeout/u);
  for (const status of [400, 401, 403, 404, 409, 410, 429, 500]) {
    let calls = 0;
    const client = new PlayClient({ async request() {
      calls++; throw { response: { status }, message: "PRIVATE-token-url-authorization" };
    } });
    await assert.rejects(client.consumePurchase("coins_500", "synthetic"), (error: unknown) => {
      assert.ok(error instanceof VerificationError);
      assert.equal(error.stack?.includes("PRIVATE"), false);
      assert.equal("cause" in error, false); return true;
    });
    assert.equal(calls, 1);
  }
});

test("authenticated adapter dispatches once and cannot replay a 401 consume", async () => {
  let calls = 0;
  const client = new PlayClient(googlePlayTransport({ async getClient() {
    return { async getRequestHeaders() { return new Headers({ authorization: "test-only-secret" }); },
      transporter: { async request(options) {
        calls++; assert.equal(options.retry, false);
        assert.equal(options.headers.get("authorization"), "test-only-secret");
        throw { response: { status: 401 }, config: options };
      } } };
  } }));
  await assert.rejects(client.consumePurchase("coins_500", "synthetic"), (error: unknown) => {
    assert.ok(error instanceof VerificationError); assert.equal(error.code, "play-auth");
    assert.equal(JSON.stringify(error).includes("test-only-secret"), false); return true;
  });
  assert.equal(calls, 1);
});

test("late ADC completion after timeout cannot dispatch a hidden POST", async () => {
  let release!: () => void; let calls = 0;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const transport = googlePlayTransport({ async getClient() {
    await gate;
    return { async getRequestHeaders() { return new Headers(); },
      transporter: { async request() { calls++; return { status: 204, data: "" }; } } };
  } });
  await assert.rejects(new PlayClient(transport, 5).consumePurchase("coins_500", "synthetic"), /play-timeout/u);
  release(); await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 0);
});
