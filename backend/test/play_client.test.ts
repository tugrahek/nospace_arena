import assert from "node:assert/strict";
import { test } from "node:test";
import { PlayClient } from "../src/play_client.js";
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
