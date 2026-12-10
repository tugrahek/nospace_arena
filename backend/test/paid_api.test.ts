import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import { createApi } from "../src/api.js";
import type { ApiRequest, ApiResponse } from "../src/api_contracts.js";
import type { TokenVerifier } from "../src/auth.js";
import { PaidUnlockService } from "../src/paid_unlock_service.js";
import { PurchaseCreditService } from "../src/purchase_credit_service.js";
import { validateCatalogDto, validateEntitlementsDto, validateResultDto } from "../src/paid_api_contracts.js";
import type { ResultDto, EntitlementsDto } from "../src/paid_api_contracts.js";
import { spendIdentity } from "../src/spending_contracts.js";
import { auth, clearEmulator, deployment, emulatorDatabase, fakePlay, testKeys } from "./verification-fixtures.js";
import { financeSnapshot, fixtureCatalog, request as unlock, seedCatalog, seedFunding } from "./paid_unlock_fixtures.js";
const db = emulatorDatabase(); const wallet = db.doc("wallets/owner-a");
beforeEach(clearEmulator); after(() => db.terminate());
const configuration = { mode: "local-test" as const, deployment }; const now = 1_800_000_010_000;
const req = (path: string, body: unknown = undefined, token = "good-a"): ApiRequest => ({ path, method: body === undefined ? "GET" : "POST",
  headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, rawBody: body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body)) });
const post = (n = 1, item: ReturnType<typeof unlock>["itemId"] = "drag") => req("/v1/paid-unlocks", unlock(n, item));
const receipt = (n = 1, token = "good-a") => req(`/v1/paid-unlocks/${unlock(n).requestId}`, undefined, token);
function handler(verifier: TokenVerifier = auth) {
  return createApi({ db, auth: verifier, purchases: new PurchaseCreditService(db, verifier, fakePlay({}), testKeys(), deployment), configuration, clock: () => now });
}
async function ready(count = 2) { await seedCatalog(db); await seedFunding(db, count); }
function assertReply(r: ApiResponse, status: number) {
  assert.equal(r.status, status); assert.equal(r.headers["Cache-Control"], "no-store");
  assert.equal(r.headers["Content-Type"], "application/json; charset=utf-8"); assert.equal(r.headers["Access-Control-Allow-Origin"], undefined);
}

test("four endpoints return exact catalog/R/entitlement contracts and persist only through service", async () => {
  await ready(); const api = handler(); const c = await api(req("/v1/paid-catalog")); assertReply(c, 200); validateCatalogDto(c.body);
  const p = await api(post()); assertReply(p, 200); validateResultDto(p.body); const result = p.body;
  assert.equal(result.historicalOutcome.outcome, "purchased"); assert.equal(result.currentWallet.paidBalance, 700);
  assert.equal(result.currentEntitlement!.usable, true); assert.equal(result.currentEntitlementVersion, 1);
  const g = await api(receipt()); assertReply(g, 200); assert.deepEqual(g.body, result);
  const e = await api(req("/v1/paid-entitlements")); assertReply(e, 200); validateEntitlementsDto(e.body);
  assert.equal(e.body.items.length, 1); assert.equal(e.body.currentEntitlementVersion, 1);
  const text = JSON.stringify(result);
  for (const key of ['"uid"', '"funding"', '"purchaseIds"', '"catalogDigest"', '"_seconds"']) assert.equal(text.includes(key), false);
});
test("all four endpoints verify revoked/invalid/provider tokens and preserve auth503 distinction", async () => {
  const requests = [req("/v1/paid-catalog"), post(), receipt(), req("/v1/paid-entitlements")];
  for (const code of ["auth/id-token-revoked", "auth/invalid-id-token", "auth/network-request-failed", "provider"]) {
    const verifier: TokenVerifier = { async verifyIdToken(_token, revoked) {
      assert.equal(revoked, true);
      if (code === "provider") return { uid: "owner-a", firebase: { sign_in_provider: "anonymous", identities: {} } } as Awaited<ReturnType<TokenVerifier["verifyIdToken"]>>;
      throw { code, message: "synthetic-private-secret" };
    } };
    const api = handler(verifier);
    for (const request of requests) { const r = await api(request); assertReply(r, code === "auth/network-request-failed" ? 503 : 401); assert.equal(JSON.stringify(r).includes("private"), false); }
  }
  assert.equal((await db.collection("apiRateLimits").get()).size, 0); assert.equal((await db.collection("wallets").get()).size, 0);
});
test("strict fields, types, duplicate keys, malformed UTF8 and paths reject before financial work", async () => {
  await ready(); const api = handler(); const before = await financeSnapshot(db);
  const cases: ApiRequest[] = [];
  for (const key of ["uid", "price", "balance", "funding", "ownership", "environment", "extra"]) cases.push(req("/v1/paid-unlocks", { ...unlock(), [key]: 1 }));
  for (const value of [null, [], {}, { ...unlock(), requestId: "A".repeat(64) }, { ...unlock(), requestId: "a".repeat(63) },
    { ...unlock(), catalogVersion: "1" }, { ...unlock(), catalogVersion: Number.MAX_SAFE_INTEGER + 1 }, { ...unlock(), itemId: "pulse" }]) cases.push(req("/v1/paid-unlocks", value));
  const raw = JSON.stringify(unlock());
  cases.push({ ...post(), rawBody: Buffer.from(raw.replace('"itemId":"drag"', '"itemId":"drag","itemId":"halt"')) });
  cases.push({ ...post(), rawBody: Buffer.from([0xc3, 0x28]) });
  for (const request of cases) assertReply(await api(request), 400);
  for (const path of ["/v1/paid-catalog?x=1", "/v1/paid-entitlements?", "/v1/paid-unlocks/../x", `/v1/paid-unlocks/${"A".repeat(64)}`, "/v1/%70aid-catalog", "/v1/paid-catalog/"]) assertReply(await api(req(path)), 404);
  assertReply(await api({ ...req("/v1/paid-catalog"), rawBody: Buffer.from("{}") }), 400);
  assertReply(await api({ ...req("/v1/paid-entitlements"), method: "POST" }), 405);
  assertReply(await api({ ...post(), headers: { authorization: "Bearer good-a", "content-type": "text/plain" } }), 415);
  assert.deepEqual(await financeSnapshot(db), before); assert.equal((await db.collection("apiRateLimits").get()).size, 0);
});
test("actual UTF8 body limit accepts32768 bytes and rejects32769", async () => {
  await ready(); const api = handler(); const bytes = Buffer.from(JSON.stringify(unlock()));
  const exact = Buffer.concat([bytes, Buffer.alloc(32768 - bytes.length, 0x20)]);
  assertReply(await api({ ...post(), rawBody: exact }), 200); const before = await financeSnapshot(db);
  assertReply(await api({ ...post(), rawBody: Buffer.concat([exact, Buffer.from(" ")]) }), 413); assert.deepEqual(await financeSnapshot(db), before);
});
test("duplicate/concurrent POST requests debit once and changed payload conflicts", async () => {
  await ready(); const api = handler(); const results = await Promise.all([api(post()), api(post()), api(post())]);
  results.forEach((r) => assertReply(r, 200)); const first = (results[0]!.body as ResultDto).historicalOutcome;
  assert.ok(results.every((r) => (r.body as ResultDto).historicalOutcome.spendId === first.spendId));
  assert.equal((await wallet.get()).get("paidBalance"), 700); assert.equal((await wallet.collection("spendAllocations").get()).size, 1);
  const before = await financeSnapshot(db); const changed = await api(post(1, "halt")); assertReply(changed, 409); assert.deepEqual(changed.body, { error: "request-conflict" });
  assert.deepEqual(await financeSnapshot(db), before);
});
test("foreign and absent receipts are identical404 and never reassign or create records", async () => {
  await ready(); const api = handler(); await api(post()); const before = await financeSnapshot(db);
  const foreign = await api(receipt(1, "good-b")); const absent = await api(receipt(9, "good-b"));
  assertReply(foreign, 404); assert.deepEqual(foreign, absent); assert.deepEqual(await financeSnapshot(db), before);
  const data = (await wallet.collection("spendReceipts").doc(spendIdentity("owner-a", unlock().requestId)).get()).data()!;
  await db.doc(`wallets/owner-b/spendReceipts/${spendIdentity("owner-b", unlock().requestId)}`).create(data);
  assert.deepEqual(await api(receipt(1, "good-b")), absent);
});
test("GET queries use read-only transactions and never invoke purchase or mutate financial data", async () => {
  await ready(); const api = handler(); await api(post()); const before = await financeSnapshot(db);
  const purchase = PaidUnlockService.prototype.purchase; const transaction = db.runTransaction.bind(db); let reads = 0;
  PaidUnlockService.prototype.purchase = async () => { throw new Error("purchase-must-not-run"); };
  db.runTransaction = (callback, options) => { if (options && "readOnly" in options && options.readOnly) reads++; return transaction(callback, options); };
  try { for (const r of [req("/v1/paid-catalog"), req("/v1/paid-entitlements"), receipt()]) assertReply(await api(r), 200); }
  finally { PaidUnlockService.prototype.purchase = purchase; db.runTransaction = transaction; }
  // Catalog, entitlements, receipt and its separate enrollment-pin acquisition are all read-only.
  assert.equal(reads, 4); assert.deepEqual(await financeSnapshot(db), before);
});
test("current catalog switch/unavailability cannot erase valid historical receipt", async () => {
  await ready(); const api = handler(); const first = (await api(post())).body as ResultDto;
  await seedCatalog(db, { ...fixtureCatalog(301), version: 2 });
  const read = (await api(receipt())).body as ResultDto; assert.deepEqual(read.historicalOutcome, first.historicalOutcome);
  const retry = await api(post()); assertReply(retry, 200); assert.deepEqual((retry.body as ResultDto).historicalOutcome, first.historicalOutcome);
  await db.doc("paidUnlockCatalog/active").delete(); assertReply(await api(req("/v1/paid-catalog")), 503); assertReply(await api(receipt()), 200);
});
test("persistent business outcomes are200 and zero-debit history remains distinct from new ownership", async () => {
  await seedCatalog(db); const api = handler(); const first = await api(post(1, "frost")); assertReply(first, 200);
  const h = (first.body as ResultDto).historicalOutcome; assert.equal(h.outcome, "insufficient-balance"); assert.equal(h.debit, 0);
  assert.equal((first.body as ResultDto).currentWallet.updatedAt, null); assert.equal((await wallet.get()).exists, false);
  await seedFunding(db, 2); assertReply(await api(post(2, "frost")), 200);
  const history = (await api(receipt())).body as ResultDto; assert.deepEqual(history.historicalOutcome, h); assert.equal(history.currentEntitlement!.usable, true);
  const owned = await api(post(3, "frost")); assertReply(owned, 200); assert.equal((owned.body as ResultDto).historicalOutcome.outcome, "already-owned"); assert.equal((owned.body as ResultDto).historicalOutcome.debit, 0);
  const changed = await api(req("/v1/paid-unlocks", { ...unlock(4), catalogVersion: 2 })); assertReply(changed, 200); assert.equal((changed.body as ResultDto).historicalOutcome.outcome, "catalog-changed");
});
for (const status of ["revoked", "review_required"]) {
  test(`entitlement ${status} is not usable and cannot repurchase`, async () => {
    await ready(); const api = handler(); await api(post()); await wallet.collection("entitlements").doc("character_drag").update({ status });
    const r = await api(req("/v1/paid-entitlements")); assertReply(r, 200); const body = r.body as EntitlementsDto;
    assert.equal(body.items[0]!.status, status); assert.equal(body.items[0]!.usable, false);
    assert.equal(((await api(receipt())).body as ResultDto).currentEntitlement!.usable, false);
    const before = await financeSnapshot(db); assertReply(await api(post(2)), 409); assert.deepEqual(await financeSnapshot(db), before);
  });
}
test("review/closed wallet makes active entitlement unusable without changing ownership or debt policy", async () => {
  await ready(); const api = handler(); await api(post());
  for (const status of ["review_required", "closed"]) { await wallet.update({ status }); const r = await api(req("/v1/paid-entitlements")); assertReply(r, 200); assert.equal((r.body as EntitlementsDto).items[0]!.usable, false); }
});
for (const corruption of ["missing-counter", "counter-version", "extra-rights", "owner", "item-key", "timestamp-array", "wallet-numeric"]) {
  test(`entitlement snapshot ${corruption} fails closed without financial writes`, async () => {
    await ready(); const api = handler(); await api(post()); const right = wallet.collection("entitlements").doc("character_drag");
    if (corruption === "missing-counter") await wallet.collection("entitlementState").doc("current").delete();
    if (corruption === "counter-version") await wallet.collection("entitlementState").doc("current").update({ version: 2 });
    if (corruption === "extra-rights") { const b = db.batch(); for (let n = 0; n < 4; n++) b.create(wallet.collection("entitlements").doc(`extra${n}`), {}); await b.commit(); }
    if (corruption === "owner") await right.update({ uid: "owner-b" });
    if (corruption === "item-key") { await wallet.collection("entitlements").doc("wrong-key").create((await right.get()).data()!); await right.delete(); }
    if (corruption === "timestamp-array") await right.update({ updatedAt: ["timestamp", 1700000000, 0] });
    if (corruption === "wallet-numeric") await wallet.update({ paidBalance: "500" });
    const before = await financeSnapshot(db); assertReply(await api(req("/v1/paid-entitlements")), 409); assert.deepEqual(await financeSnapshot(db), before);
  });
}
test("entitlements snapshot stays internally consistent across a concurrent committed unlock", async () => {
  await ready(3); const api = handler(); const transaction = db.runTransaction.bind(db);
  let paused = false;
  let release!: () => void; let entered!: () => void; const barrier = new Promise<void>((r) => { release = r; }); const started = new Promise<void>((r) => { entered = r; });
  db.runTransaction = (callback, options) => transaction(async (tx) => {
    const result = await callback(tx);
    // Pause the GET snapshot only; the concurrent POST also acquires a read-only enrollment pin.
    if (!paused && options && "readOnly" in options && options.readOnly) { paused = true; entered(); await barrier; } return result;
  }, options);
  try {
    const pending = api(req("/v1/paid-entitlements")); await started; assertReply(await api(post()), 200); release();
    const result = await pending; assertReply(result, 200); validateEntitlementsDto(result.body);
    assert.equal(result.body.currentEntitlementVersion, 0); assert.equal(result.body.currentWallet.paidBalance, 1500);
    assert.equal((await wallet.get()).get("paidBalance"), 1200);
  } finally { release(); db.runTransaction = transaction; }
});
test("ten spend requests share persistent budget; retries count but cannot debit again", async () => {
  await ready(); const api = handler(); for (let n = 0; n < 10; n++) assertReply(await api(post()), 200);
  const before = await financeSnapshot(db); const r = await api(post()); assertReply(r, 429); assert.equal(r.headers["Retry-After"], "50");
  assert.deepEqual(await financeSnapshot(db), before); assert.equal((await wallet.collection("spendReceipts").get()).size, 1); assertReply(await api(receipt()), 200);
});
test("new reads and existing paid-wallet share the same60/minute budget", async () => {
  await ready(); const api = handler(); const requests = [req("/v1/paid-catalog"), req("/v1/paid-entitlements"), req("/v1/paid-wallet")]; const before = await financeSnapshot(db);
  for (let n = 0; n < 60; n++) assertReply(await api(requests[n % 3]!), 200);
  assertReply(await api(receipt(99)), 429); assert.deepEqual(await financeSnapshot(db), before);
});
test("limiter storage failure blocks service dispatch and redacts SDK errors", async () => {
  await ready(); const api = handler(); const before = await financeSnapshot(db); const transaction = db.runTransaction.bind(db);
  db.runTransaction = async () => { throw new Error("synthetic-private-url-token"); };
  try { const r = await api(post()); assertReply(r, 503); assert.equal(JSON.stringify(r).includes("private"), false); }
  finally { db.runTransaction = transaction; }
  assert.deepEqual(await financeSnapshot(db), before);
});
test("successful commit followed by ISO serialization failure stays ambiguous and reconciles original request", async () => {
  await ready(); const api = handler(); const purchase = PaidUnlockService.prototype.purchase; const iso = Date.prototype.toISOString;
  PaidUnlockService.prototype.purchase = async function(this: PaidUnlockService, ...args: Parameters<PaidUnlockService["purchase"]>) {
    const result = await purchase.apply(this, args); Date.prototype.toISOString = () => { throw new Error("private-serialization"); }; return result;
  };
  let failed: ApiResponse;
  try { failed = await api(post()); } finally { PaidUnlockService.prototype.purchase = purchase; Date.prototype.toISOString = iso; }
  assertReply(failed!, 503); assert.deepEqual(failed!.body, { error: "temporarily-unavailable" });
  assert.equal((await wallet.get()).get("paidBalance"), 700); assert.equal((await wallet.collection("spendReceipts").get()).size, 1);
  const before = await financeSnapshot(db); const read = await api(receipt()); assertReply(read, 200); const retry = await api(post()); assertReply(retry, 200);
  assert.deepEqual((read.body as ResultDto).historicalOutcome, (retry.body as ResultDto).historicalOutcome); assert.deepEqual(await financeSnapshot(db), before);
});
test("P2 malformed historical evidence is409 and never grants a second item", async () => {
  await ready(); const api = handler(); const first = (await api(post())).body as ResultDto; const id = first.historicalOutcome.spendId;
  const original = await wallet.collection("ledger").doc(`unlock_debit_${id}`).get(); const time = original.get("createdAt") as Timestamp;
  await original.ref.update({ createdAt: ["timestamp", time.seconds, time.nanoseconds] });
  const before = await financeSnapshot(db); assertReply(await api(receipt()), 409); assertReply(await api(post(2, "halt")), 409); assert.deepEqual(await financeSnapshot(db), before);
});
test("missing catalog is503 with no permanent spending receipt", async () => {
  await seedFunding(db); const api = handler(); const before = await financeSnapshot(db); assertReply(await api(post()), 503); assert.deepEqual(await financeSnapshot(db), before);
});
