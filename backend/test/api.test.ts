import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, beforeEach, mock, test } from "node:test";
import { createApi } from "../src/api.js";
import type { ApiDependencies } from "../src/api.js";
import { MAX_BODY_BYTES, validateApiConfiguration } from "../src/api_contracts.js";
import type { ApiConfiguration, ApiRequest, ApiResponse } from "../src/api_contracts.js";
import { dispatchHttp } from "../src/functions.js";
import { PlayClient } from "../src/play_client.js";
import { PurchaseCreditService } from "../src/purchase_credit_service.js";
import type { TokenVerifier } from "../src/auth.js";
import { claimCheckoutIntent } from "../src/account_binding.js";
import { Timestamp } from "firebase-admin/firestore";
import { auth, clearEmulator, deployment, emulatorDatabase, fakePlay, newIntent, playResponse,
  principal, syntheticToken, testKeys, tokenContext } from "./verification-fixtures.js";

const db = emulatorDatabase();
beforeEach(clearEmulator);
after(() => db.terminate());
const configuration = { mode: "local-test" as const, deployment };
const request = (path: string, body: unknown = {}, token = "good-a", method = "POST"): ApiRequest => ({
  path, method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  rawBody: method === "GET" ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body)),
});
function handler(play = fakePlay({}), extra: Partial<ApiDependencies> = {}) {
  return createApi({ db, auth, purchases: new PurchaseCreditService(db, auth, play, testKeys(), deployment), configuration, ...extra });
}
const bodyOf = (result: ApiResponse): Record<string, unknown> => result.body as Record<string, unknown>;
const statusRequest = (id: string, token = "good-a") => request(`/v1/checkout-intents/${id}/status`, {}, token, "GET");

async function unchangedFinancials(): Promise<string> {
  const results = [];
  for (const path of ["wallets", "purchases", "consumptionOutbox", "purchaseTokens", "checkoutIntents"]) {
    results.push((await db.collection(path).get()).docs.map((doc) => [doc.ref.path, doc.data(), doc.updateTime.toMillis()]));
  }
  results.push((await db.collectionGroup("ledger").get()).docs.map((doc) => [doc.ref.path, doc.data(), doc.updateTime.toMillis()]));
  return JSON.stringify(results);
}

test("binding initialization is stable under concurrency and issues no checkout or wallet", async () => {
  const api = handler();
  const results = await Promise.all(Array.from({ length: 3 }, () => api(request("/v1/account-binding"))));
  results.forEach((result) => assert.equal(result.status, 200));
  assert.equal(new Set(results.map((result) => bodyOf(result).accountBinding)).size, 1);
  assert.match(String(bodyOf(results[0]!).accountBinding), /^[a-f0-9]{64}$/u);
  for (const name of ["checkoutIntents", "wallets", "purchases"]) assert.equal((await db.collection(name).get()).size, 0);
});

test("shared financial dispatcher never accepts body-selected backend or wallet authority",async()=>{
 const api=handler(),before=await unchangedFinancials();
 for(const body of [{backend:"relational"},{uid:"owner-b"},{authority:"v2"}]){
  assert.equal((await api(request("/v1/account-binding",body))).status,400);
 }
 assert.equal(await unchangedFinancials(),before);
 assert.equal((await db.collection("apiRateLimits").get()).size,0);
});

test("intent contract preserves stable account and exact profile binding plus 15-minute lifetime", async () => {
  const api = handler();
  const binding = bodyOf(await api(request("/v1/account-binding"))).accountBinding;
  const result = await api(request("/v1/checkout-intents", { sku: "coins_500" }));
  assert.equal(result.status, 200);
  const body = bodyOf(result);
  assert.equal(body.obfuscatedAccountId, binding);
  assert.equal(body.obfuscatedProfileId, body.intentId);
  assert.equal(Object.hasOwn(body, "uid"), false);
  const saved = (await db.doc(`checkoutIntents/${body.intentId}`).get()).data()!;
  assert.equal(saved.expiresAt.toMillis() - saved.createdAt.toMillis(), 900_000);
  assert.equal(Date.parse(String(body.expiresAt)), saved.expiresAt.toMillis());
});

test("wallet missing projection is read-only; malformed stored wallet is unavailable, never zero", async () => {
  const api = handler(); const req = request("/v1/paid-wallet", {}, "good-a", "GET");
  assert.deepEqual(bodyOf(await api(req)), { paidBalance: 0, version: 0, status: "active", updatedAt: null });
  assert.equal((await db.doc("wallets/owner-a").get()).exists, false);
  await db.doc("wallets/owner-a").set({ paidBalance: "500", version: 1 });
  const before = await unchangedFinancials();
  assert.equal((await api(req)).status, 503);
  assert.equal(await unchangedFinancials(), before);
});

test("every endpoint requires verified Google principal; outages differ from invalid/revoked sessions", async () => {
  const id = "a".repeat(64);
  const requests = [request("/v1/account-binding"), request("/v1/checkout-intents", { sku: "coins_500" }),
    request("/v1/purchases/verify", { intentId: id, sku: "coins_500", purchaseToken: "token" }),
    request("/v1/paid-wallet", {}, "good-a", "GET"), statusRequest(id)];
  for (const code of ["auth/id-token-revoked", "auth/id-token-expired", "auth/user-disabled", "auth/invalid-id-token", "auth/network-request-failed"]) {
    const invalidAuth: TokenVerifier = { async verifyIdToken(_token, revoke) {
      assert.equal(revoke, true); throw { code, message: "private-secret" };
    } };
    const api = handler(undefined, { auth: invalidAuth });
    for (const req of requests) {
      const result = await api(req);
      assert.equal(result.status, code === "auth/network-request-failed" ? 503 : 401);
      assert.equal(JSON.stringify(result).includes("private"), false);
    }
  }
  assert.equal((await db.collection("apiRateLimits").get()).empty, true);
});

test("exact body schemas, primitive types, routes, headers and actual UTF-8 byte limits", async () => {
  const api = handler();
  for (const body of [null, [], "x", { uid: "owner-a" }, { amount: 500 }, { package: "x" }, { environment: "test" }]) {
    assert.equal((await api(request("/v1/account-binding", body))).status, 400);
  }
  for (const sku of [["coins_500"], null, 1, {}, "unknown", true]) {
    assert.equal((await api(request("/v1/checkout-intents", { sku }))).status, 400);
  }
  for (const field of ["uid", "amount", "package", "environment", "coins", "extra"]) {
    assert.equal((await api(request("/v1/purchases/verify", { intentId: "a".repeat(64), sku: "coins_500", purchaseToken: "x", [field]: "x" }))).status, 400);
  }
  const binding = request("/v1/account-binding");
  const raw = Buffer.from(`{${" ".repeat(MAX_BODY_BYTES - 2)}}`);
  assert.equal((await api({ ...binding, rawBody: raw })).status, 200);
  assert.equal((await api({ ...binding, rawBody: Buffer.concat([raw, Buffer.from(" ")]) })).status, 413);
  assert.equal((await api({ ...binding, rawBody: Buffer.from(`{"x":"${"ğ".repeat(17_000)}"}`) })).status, 413);
  for (const bytes of [Buffer.from("{"), Buffer.from([0xff]), Buffer.from("")]) {
    assert.equal((await api({ ...binding, rawBody: bytes })).status, 400);
  }
  assert.equal((await api({ ...binding, headers: { authorization: `Bearer ${"x".repeat(8192)}` } })).status, 401);
  assert.equal((await api({ ...binding, headers: { authorization: ["Bearer good-a", "Bearer good-b"] } })).status, 401);
  assert.equal((await api({ ...binding, headers: { authorization: "Bearer good-a", "content-type": "text/plain" } })).status, 415);
  assert.equal((await api({ ...binding, headers: { ...binding.headers, "content-encoding": "gzip" } })).status, 415);
  assert.equal((await api({ ...binding, method: "DELETE" })).status, 405);
  assert.equal((await api({ ...binding, path: "/v1/account-binding?uid=x" })).status, 404);
  assert.equal((await api({ ...binding, path: "/v1/checkout-intents/../status", method: "GET" })).status, 404);
  assert.equal((await api({ ...binding, path: "/v1/paid-wallet", method: "GET" })).status, 400);
});

test("purchase token maximum is exact and validated before external calls", async () => {
  const intent = await newIntent(db); let calls = 0;
  const api = handler(new PlayClient({ async request() { calls++; return { purchaseStateContext: { purchaseState: "PENDING" } }; } }));
  const claim = { intentId: intent.intentId, sku: "coins_500", purchaseToken: "x".repeat(16_384) };
  assert.deepEqual(bodyOf(await api(request("/v1/purchases/verify", claim))), { outcome: "pending" });
  assert.equal(calls, 1);
  for (const token of ["x".repeat(16_385), "", " x", "x\n", ["x"], null, 5]) {
    assert.equal((await api(request("/v1/purchases/verify", { ...claim, purchaseToken: token }))).status, 400);
  }
  assert.equal(calls, 1);
});

test("foreign and nonexistent intents return identical 404 for verify and status", async () => {
  const intent = await newIntent(db); const api = handler();
  const foreignStatus = await api(statusRequest(intent.intentId, "good-b"));
  assert.deepEqual(foreignStatus, await api(statusRequest("f".repeat(64), "good-b")));
  const claim = { sku: "coins_500", purchaseToken: syntheticToken };
  const foreignVerify = await api(request("/v1/purchases/verify", { ...claim, intentId: intent.intentId }, "good-b"));
  assert.deepEqual(foreignVerify, await api(request("/v1/purchases/verify", { ...claim, intentId: "f".repeat(64) }, "good-b")));
  assert.equal(foreignVerify.status, 404); assert.equal(foreignStatus.status, 404);
  assert.equal((await db.collection("purchases").get()).empty, true);
});

test("parallel API retries credit once; status separates history/current wallet/consumption without external calls", async () => {
  const intent = await newIntent(db); let playCalls = 0;
  const api = handler(new PlayClient({ async request() { playCalls++; return playResponse(intent); } }));
  const claim = request("/v1/purchases/verify", { intentId: intent.intentId, sku: intent.sku, purchaseToken: syntheticToken });
  const results = await Promise.all(Array.from({ length: 3 }, () => api(claim)));
  results.forEach((result) => assert.equal(result.status, 200));
  results.forEach((result) => assert.ok(["credited", "already_credited"].includes(String(bodyOf(result).outcome))));
  results.forEach((result) => assert.deepEqual(bodyOf(result).credit, bodyOf(results[0]!).credit));
  assert.equal((await db.collectionGroup("ledger").get()).size, 1);
  const historical = bodyOf(results[0]!).credit;
  const id = tokenContext().purchaseId;
  // Simulate a later authoritative mutation, preserving historical delivery.
  await db.doc("wallets/owner-a").update({ paidBalance: 20, version: 2 });
  await db.doc(`purchases/${id}`).update({ status: "refunded" });
  await db.doc(`consumptionOutbox/${id}`).update({ state: "review_required" });
  const before = await unchangedFinancials(); const calls = playCalls;
  const status = await api(statusRequest(intent.intentId));
  assert.equal(status.status, 200);
  assert.deepEqual(bodyOf(status).historicalCredit, historical);
  assert.equal(bodyOf(status).purchaseStatus, "refunded");
  assert.equal(bodyOf(status).consumptionStatus, "review_required");
  assert.equal((bodyOf(status).wallet as { paidBalance: number }).paidBalance, 20);
  assert.equal(playCalls, calls); assert.equal(await unchangedFinancials(), before);
  const json = JSON.stringify(status);
  for (const secret of [syntheticToken, "wrappedDek", "ciphertext", "leaseToken", "owner-a"]) assert.equal(json.includes(secret), false);
});

test("uncredited open/claimed/cancelled status never implies unpaid or calls Play/KMS", async () => {
  const intent = await newIntent(db);
  const api = handler(new PlayClient({ async request() { throw new Error("must-never-call"); } }));
  for (const state of ["open", "claimed", "cancelled"]) {
    if (state === "claimed") await claimCheckoutIntent(db, await principal(), intent.intentId, intent.sku, deployment, tokenContext().purchaseId, Timestamp.now());
    if (state === "cancelled") await db.doc(`checkoutIntents/${intent.intentId}`).update({ status: "cancelled", purchaseId: (await import("firebase-admin/firestore")).FieldValue.delete() });
    const result = await api(statusRequest(intent.intentId));
    assert.equal(result.status, 200); assert.equal(bodyOf(result).historicalCredit, null);
    assert.equal(Object.hasOwn(bodyOf(result), "paid"), false);
  }
});

test("pending/cancelled/review outcomes never write financial value", async () => {
  const intent = await newIntent(db);
  for (const state of ["PENDING", "CANCELLED"]) {
    const api = handler(fakePlay({ purchaseStateContext: { purchaseState: state } }));
    const result = await api(request("/v1/purchases/verify", { intentId: intent.intentId, sku: intent.sku, purchaseToken: syntheticToken }));
    assert.deepEqual(bodyOf(result), { outcome: state.toLowerCase() });
  }
  const api = handler(fakePlay({ ...playResponse(intent), obfuscatedExternalAccountId: "bad-binding" }));
  assert.deepEqual(bodyOf(await api(request("/v1/purchases/verify", { intentId: intent.intentId, sku: intent.sku, purchaseToken: syntheticToken }))), { outcome: "review" });
  assert.equal((await db.collection("wallets").get()).empty, true);
  assert.equal((await db.collection("consumptionOutbox").get()).empty, true);
});

test("timeout and durable-envelope crash recover by same claim, without duplicate credit", async () => {
  const intent = await newIntent(db); let mode = "timeout";
  const play = new PlayClient({ async request() { if (mode === "timeout") throw { code: "ETIMEDOUT", message: syntheticToken }; return playResponse(intent); } });
  const keys = testKeys(); let wrapping = true;
  const failingKeys = { wrap: keys.wrap, async unwrap(...args: Parameters<typeof keys.unwrap>) {
    if (wrapping) { wrapping = false; throw new Error("private-KMS-url"); } return keys.unwrap(...args);
  } };
  const api = handler(play, { purchases: new PurchaseCreditService(db, auth, play, failingKeys, deployment) });
  const req = request("/v1/purchases/verify", { intentId: intent.intentId, sku: intent.sku, purchaseToken: syntheticToken });
  assert.equal((await api(req)).status, 503); mode = "purchase";
  const crash = await api(req); assert.equal(crash.status, 503);
  assert.equal((await db.collection("purchaseTokens").get()).size, 1);
  assert.equal((await db.collection("purchases").get()).size, 0);
  assert.equal(bodyOf(await api(req)).outcome, "credited");
  assert.equal(bodyOf(await api(req)).outcome, "already_credited");
  assert.equal((await db.collectionGroup("ledger").get()).size, 1);
  assert.equal(JSON.stringify(crash).includes(syntheticToken), false);
});

test("malformed status records fail closed and preserve every financial document", async () => {
  const intent = await newIntent(db); const api = handler(fakePlay(playResponse(intent)));
  await api(request("/v1/purchases/verify", { intentId: intent.intentId, sku: intent.sku, purchaseToken: syntheticToken }));
  const ref = db.doc(`consumptionOutbox/${tokenContext().purchaseId}`);
  await ref.update({ state: ["consumed"] });
  const before = await unchangedFinancials();
  assert.equal((await api(statusRequest(intent.intentId))).status, 503);
  assert.equal(await unchangedFinancials(), before);
});

test("shared read quota and limiter failures stop handler before external or financial work", async () => {
  const intent = await newIntent(db); const api = handler();
  for (let index = 0; index < 60; index++) {
    const req = index % 2 ? statusRequest(intent.intentId) : request("/v1/paid-wallet", {}, "good-a", "GET");
    assert.equal((await api(req)).status, 200);
  }
  const limited = await api(statusRequest(intent.intentId));
  assert.equal(limited.status, 429); assert.ok(Number(limited.headers["Retry-After"]) >= 1);
  const before = await unchangedFinancials();
  const fault = mock.method(db, "runTransaction", async () => { throw new Error(syntheticToken); });
  try {
    const result = await api(request("/v1/account-binding"));
    assert.equal(result.status, 503); assert.equal(JSON.stringify(result).includes(syntheticToken), false);
  } finally { fault.mock.restore(); }
  assert.equal(await unchangedFinancials(), before);
});

test("production/configuration gates reject fake adapters and mutable deployment changes", async () => {
  assert.throws(() => validateApiConfiguration(db, { mode: "production", deployment }), /production-adapters-unavailable/u);
  assert.throws(() => createApi({ db, auth, purchases: {} as PurchaseCreditService,
    configuration: { mode: "production", deployment } }), /production-adapters-unavailable/u);
  assert.throws(() => handler(undefined, { configuration: { ...configuration, deployment: { ...deployment, projectId: "different-project" } } }), /deployment-mismatch/u);
  const config: { mode: ApiConfiguration["mode"]; deployment: { environment: "test"; projectId: string; otherEnvironmentProjectId: string } } =
    { ...configuration, deployment: { ...deployment } };
  const api = handler(undefined, { configuration: config }); config.deployment.projectId = "different-project";
  assert.equal((await api(request("/v1/account-binding"))).status, 200);
  assert.equal((await dispatchHttp(request("/v1/account-binding"))).status, 503);
});

test("localhost HTTP transport emits JSON no-store and no CORS, catches raw exceptions", async () => {
  const api = handler();
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const result = await dispatchHttp({ method: req.method!, path: req.url!, headers: req.headers, rawBody: Buffer.concat(chunks) }, api);
    res.writeHead(result.status, result.headers).end(JSON.stringify(result.body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address(); assert.ok(address && typeof address !== "string");
    const result = await fetch(`http://127.0.0.1:${address.port}/v1/account-binding`, {
      method: "POST", headers: { authorization: "Bearer good-a", "content-type": "application/json", origin: "https://untrusted.invalid" }, body: "{}",
    });
    assert.equal(result.status, 200); assert.equal(result.headers.get("cache-control"), "no-store");
    assert.equal(result.headers.has("access-control-allow-origin"), false);
    assert.match((await result.json() as { accountBinding: string }).accountBinding, /^[a-f0-9]{64}$/u);
    const failure = await dispatchHttp(request("/v1/account-binding"), async () => { throw new Error(syntheticToken); });
    assert.equal(failure.status, 503); assert.equal(JSON.stringify(failure).includes(syntheticToken), false);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});
