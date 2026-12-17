import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { createApi } from "../src/api.js";
import { TRANSPORT_LIMITS } from "../src/http_transport.js";
import { validateApiConfiguration } from "../src/api_contracts.js";
import { PurchaseCreditService } from "../src/purchase_credit_service.js";
import { PlayClient } from "../src/play_client.js";
import { validateResultDto, validateEntitlementsDto } from "../src/paid_api_contracts.js";
import { financeSnapshot, request as unlock, seedCatalog, seedFunding } from "./paid_unlock_fixtures.js";
import { auth, clearEmulator, deployment, emulatorDatabase, newIntent, playResponse, syntheticToken, testKeys } from "./verification-fixtures.js";
import { abortAfterDispatch, controlledHandlers, envelope, listen, request, wire as rawWire } from "./http_transport_fixtures.js";
const db = emulatorDatabase();
beforeEach(clearEmulator); after(() => db.terminate());
const configuration = { mode: "local-test" as const, deployment };

test("legacy HTTP composition rejects authority injection before provider or financial work",async t=>{
 const counts={play:0,key:0,credit:0},before=await financeSnapshot(db),{port}=await listen(t,api(counts));
 envelope(await wire(port,request("/v1/paid-unlocks",JSON.stringify({...unlock(),backend:"relational"}))),400);
 assert.deepEqual(await financeSnapshot(db),before);assert.deepEqual(counts,{play:0,key:0,credit:0});
});

/** The client watchdog must exceed the actual server deadline, including transaction contention. */
const wire = (port: number, bytes: Buffer | string): Promise<string> => rawWire(port, bytes, false, TRANSPORT_LIMITS.handlerMs + 1000);

function api(counter: { play: number; key: number; credit: number }, playValue: unknown = {}) {
  const keys = testKeys();
  const purchases = new PurchaseCreditService(db, auth, new PlayClient({ async request() { counter.play++; return playValue; } }), {
    async wrap(k) { counter.key++; return keys.wrap(k); }, async unwrap(k, v) { counter.key++; return keys.unwrap(k, v); },
  }, deployment);
  const verify = purchases.verifyAndCredit.bind(purchases);
  purchases.verifyAndCredit = async (r) => { counter.credit++; return verify(r); };
  return createApi({ db, auth, purchases, configuration, clock: () => 1_800_000_010_000 });
}

test("real API rejects malformed/unauthorized wire requests without financial/Auth-provider side effects", async (t) => {
  await seedCatalog(db); await seedFunding(db);
  const counts = { play: 0, key: 0, credit: 0 }; const { port } = await listen(t, api(counts));
  const before = await financeSnapshot(db);
  for (const [bytes, status] of [
    [request("/v1/paid-unlocks", '{"x":1,"x":2}'), 400],
    [request("/v1/paid-unlocks", JSON.stringify({ ...unlock(), catalogVersion: 9007199254740992 })), 400],
    [request("/v1/paid-unlocks", JSON.stringify({ ...unlock(), catalogVersion: 1e100 })), 400],
    [request("/v1/paid-unlocks", JSON.stringify(unlock()), "Authorization: Bearer second\r\n"), 400],
    [request("/v1/paid-unlocks", JSON.stringify(unlock()), "Content-Encoding: gzip\r\n"), 415],
    [request("/v1/paid-unlocks", "{}", "", "DELETE"), 405],
    [request("/v1/%70aid-unlocks", "{}"), 404],
    [request("/v1/paid-unlocks?purchaseToken=SYNTHETIC_QUERY", "{}"), 404],
    [request("/v1/paid-unlocks/", "{}"), 404],
    [request("/v1/paid-unlocks", "{}").toString().replace("Bearer good-a", "Bearer SYNTHETIC_AUTH"), 401],
  ] as const) {
    const raw = await wire(port, bytes); envelope(raw, status); assert.equal(raw.includes("SYNTHETIC"), false);
  }
  assert.deepEqual(counts, { play: 0, key: 0, credit: 0 });
  assert.deepEqual(await financeSnapshot(db), before); assert.equal((await db.collection("apiRateLimits").get()).size, 0);
});

test("socket POST and exact replay preserve paid receipts, FIFO debit, FULL projection and conflicts", async (t) => {
  await seedCatalog(db); await seedFunding(db, 2);
  const counts = { play: 0, key: 0, credit: 0 }; const { port } = await listen(t, api(counts));
  const post = request("/v1/paid-unlocks", JSON.stringify(unlock()));
  const results = await Promise.all([wire(port, post), wire(port, post)]);
  for (const raw of results) { const dto = envelope(raw, 200); validateResultDto(dto); assert.equal(dto.currentWallet.paidBalance, 700); }
  const before = await financeSnapshot(db);
  const receipt = envelope(await wire(port, request(`/v1/paid-unlocks/${unlock().requestId}`, "", "", "GET")), 200);
  assert.deepEqual(receipt, envelope(results[0]!, 200));
  const full = envelope(await wire(port, request("/v1/paid-entitlements", "", "", "GET")), 200);
  validateEntitlementsDto(full); assert.equal(full.items.length, 1);
  envelope(await wire(port, request("/v1/paid-unlocks", JSON.stringify(unlock(1, "halt")))), 409);
  assert.deepEqual(await financeSnapshot(db), before); assert.deepEqual(counts, { play: 0, key: 0, credit: 0 });
});

test("real socket verification credits once and preserves consumption outbox, token secrecy and multibyte identity", async (t) => {
  const intent = await newIntent(db); const counts = { play: 0, key: 0, credit: 0 };
  const { port } = await listen(t, api(counts, playResponse(intent)));
  const token = syntheticToken + "\u011f\u6f22\u{1f600}";
  assert.ok(Buffer.byteLength(token) > token.length);
  const bytes = request("/v1/purchases/verify", JSON.stringify({ intentId: intent.intentId, sku: intent.sku, purchaseToken: token }));
  const first = await wire(port, bytes); envelope(first, 200); assert.equal(first.includes(token), false);
  envelope(await wire(port, bytes), 200);
  assert.equal((await db.collection("purchases").get()).size, 1);
  assert.equal((await db.collectionGroup("fundingLots").get()).size, 1);
  assert.equal((await db.collection("consumptionOutbox").get()).size, 1);
  assert.equal((await db.doc("wallets/owner-a").get()).get("paidBalance"), 500);
  const status = envelope(await wire(port, request(`/v1/checkout-intents/${intent.intentId}/status`, "", "", "GET")), 200);
  assert.equal(JSON.stringify(status).includes(token), false);
  assert.throws(() => validateApiConfiguration(db, { mode: "production", deployment }), /production-adapters-unavailable/u);
});


test("lost result after committed debit stays ambiguous; explicit receipt reconciliation never repeats debit", async (t) => {
  await seedCatalog(db); await seedFunding(db, 2);
  const counts = { play: 0, key: 0, credit: 0 }; const handler = api(counts);
  let release!: () => void; let hold = true; let posts = 0;
  const { port } = await listen(t, async (req) => {
    const result = await handler(req);
    if (req.method === "POST") {
      posts++;
      if (hold) await new Promise<void>((resolve) => { release = resolve; });
    }
    return result;
  }, { headersMs: 1000, bodyMs: 1000, handlerMs: 500 });
  envelope(await wire(port, request("/v1/paid-unlocks", JSON.stringify(unlock()))), 503);
  assert.equal(posts, 1); assert.equal((await db.doc("wallets/owner-a").get()).get("paidBalance"), 700);
  const receipt = envelope(await wire(port, request(`/v1/paid-unlocks/${unlock().requestId}`, "", "", "GET")), 200);
  validateResultDto(receipt); assert.equal(receipt.historicalOutcome.outcome, "purchased");
  hold = false; release();
  envelope(await wire(port, request("/v1/paid-unlocks", JSON.stringify(unlock()))), 200);
  assert.equal(posts, 2); assert.equal((await db.collectionGroup("spendAllocations").get()).size, 1);
  assert.equal((await db.doc("wallets/owner-a").get()).get("paidBalance"), 700);
});


test("admission saturation rejects actual paid API before dispatch with no financial side effects", { timeout: 15000 }, async (t) => {
  await seedCatalog(db); await seedFunding(db);
  const c = controlledHandlers(t, TRANSPORT_LIMITS.handlers); const blocker = await listen(t, c.handler);
  const counts = { play: 0, key: 0, credit: 0 }; const actual = api(counts); let dispatches = 0;
  const paid = await listen(t, (req) => { dispatches++; return actual(req); });
  for (let n = 0; n < TRANSPORT_LIMITS.handlers; n++) await abortAfterDispatch(blocker.server, blocker.port, c.gates[n]!.entered.promise);
  const before = await financeSnapshot(db); const post = request("/v1/paid-unlocks", JSON.stringify(unlock()));
  const saturated = await wire(paid.port, post); envelope(saturated, 503);
  assert.equal(saturated.includes(unlock().requestId), false); assert.equal(dispatches, 0);
  assert.deepEqual(counts, { play: 0, key: 0, credit: 0 });
  assert.deepEqual(await financeSnapshot(db), before); assert.equal((await db.collection("apiRateLimits").get()).size, 0);
  c.gates[0]!.finish.resolve(); await c.gates[0]!.settled.promise;
  const result = envelope(await wire(paid.port, post), 200); validateResultDto(result);
  assert.equal(result.historicalOutcome.outcome, "purchased"); assert.equal(result.currentWallet.paidBalance, 200);
  assert.equal(dispatches, 1);
  await abortAfterDispatch(blocker.server, blocker.port, c.gates[TRANSPORT_LIMITS.handlers]!.entered.promise);
  const committed = await financeSnapshot(db);
  envelope(await wire(paid.port, request(`/v1/paid-unlocks/${unlock().requestId}`, "", "", "GET")), 503);
  assert.equal(dispatches, 1); assert.deepEqual(await financeSnapshot(db), committed);
  await c.settleAll(); envelope(await wire(paid.port, request(`/v1/paid-unlocks/${unlock().requestId}`, "", "", "GET")), 200);
  assert.equal((await db.collectionGroup("spendAllocations").get()).size, 1);
});
