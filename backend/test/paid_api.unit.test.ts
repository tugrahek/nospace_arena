import assert from "node:assert/strict";
import { test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import { exactBody } from "../src/api_contracts.js";
import { strictJson } from "../src/strict_json.js";
import { projectCatalog, projectEntitlements, projectResult, validateResultDto, validateWalletDto, validateEntitlementsDto } from "../src/paid_api_contracts.js";
import { spendIdentity } from "../src/spending_contracts.js";
import { fixtureCatalog, request } from "./paid_unlock_fixtures.js";

for (const text of ['{"sku":"a","sku":"b"}', String.raw`{"requestId":"a","\u0072equestId":"b"}`,
  '{"a":{"x":1,"x":2}}', '{"a":[{"x":1,"x":2}]}', '{"__proto__":1,"__proto__":2}', '{"a":1,}', '{"a":1}x', '{"a":1e400}']) {
  test(`strict JSON rejects duplicate/malformed ${text}`, () => assert.throws(() => strictJson(Buffer.from(text))));
}
for (const text of ['{}', '{"a":[1,-2,0,true,false,null,{},[]]}', '{"a":{"x":1},"b":{"x":2}}',
  String.raw`{"quoted\"key":"escaped\\value","unicode":"\u0061"}`, '{"unicode":"????"}']) {
  test(`strict JSON preserves valid grammar ${text}`, () => assert.deepEqual(strictJson(Buffer.from(text)), JSON.parse(text)));
}
test("strict JSON rejects malformed UTF-8, BOM and excessive nesting", () => {
  for (const bytes of [Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xc3, 0x28, 0x22, 0x7d]),
    Buffer.from('\ufeff{}'), Buffer.from('['.repeat(70) + '0' + ']'.repeat(70))]) assert.throws(() => strictJson(bytes));
  assert.throws(() => exactBody(Buffer.from('{"sku":"a","sku":"b"}'), ["sku"]), { status: 400 });
});
function rawResult() {
  const req = request(); const now = new Timestamp(1700000000, 123456000); const uid = "owner-a";
  const funding = [{ purchaseId: "a".repeat(64), coins: 300 }]; const id = spendIdentity(uid, req.requestId);
  return { historicalOutcome: { schemaVersion: 1 as const, uid, environment: "test" as const, spendId: id, request: req,
    outcome: "purchased" as const, debit: 300, price: 300, evaluatedCatalogVersion: 1, catalogDigest: "b".repeat(64),
    balanceAfter: 200, walletVersion: 2, entitlementVersion: 1, funding, purchaseIds: funding.map((f) => f.purchaseId), createdAt: now },
    currentWallet: { schemaVersion: 1 as const, uid, paidBalance: 200, version: 2, status: "active" as const, updatedAt: now },
    currentWalletExists: true, currentEntitlementVersion: 1,
    currentEntitlement: { schemaVersion: 1 as const, uid, environment: "test" as const, itemKind: "character" as const, itemId: "drag" as const,
      spendId: id, cost: 300, funding, status: "active" as const, version: 1, updatedAt: now } };
}
test("exact R/W/E/H whitelist excludes UID, environment, funding, IDs and SDK timestamp objects", () => {
  const r = projectResult(rawResult(), "owner-a", "test"); validateResultDto(r);
  assert.deepEqual(Object.keys(r).sort(), ["currentEntitlement", "currentEntitlementVersion", "currentWallet", "historicalOutcome"]);
  assert.deepEqual(Object.keys(r.currentEntitlement!).sort(), ["itemId", "itemKind", "status", "updatedAt", "usable", "version"]);
  assert.equal(r.currentEntitlement!.usable, true); assert.equal(r.historicalOutcome.createdAt, "2023-11-14T22:13:20.123Z");
  const text = JSON.stringify(r);
  for (const key of ['"uid"', '"environment"', '"funding"', '"purchaseIds"', '"catalogDigest"', '"_seconds"']) assert.equal(text.includes(key), false);
});
for (const corruption of ["timestamp-array", "uid", "unsafe-wallet", "extra-root", "missing-wallet", "counter", "bad-history"]) {
  test(`projection ${corruption} is sanitized ambiguous503`, () => {
    const r: any = rawResult();
    if (corruption === "timestamp-array") r.currentWallet.updatedAt = ["timestamp", 1700000000, 123456000];
    if (corruption === "uid") r.currentWallet.uid = "owner-b";
    if (corruption === "unsafe-wallet") r.currentWallet.paidBalance = Number.MAX_SAFE_INTEGER + 1;
    if (corruption === "extra-root") r.private = "never-leak";
    if (corruption === "missing-wallet") r.currentWalletExists = false;
    if (corruption === "counter") r.currentEntitlementVersion = 0;
    if (corruption === "bad-history") r.historicalOutcome.debit = 0;
    assert.throws(() => projectResult(r, "owner-a", "test"), { status: 503, code: "temporarily-unavailable" });
  });
}
test("signed debt remains visible and does not introduce a new entitlement debt policy", () => {
  const r = rawResult(); r.currentWallet.paidBalance = -10; r.currentWallet.version = 3;
  const result = projectResult(r, "owner-a", "test"); assert.equal(result.currentWallet.paidBalance, -10); assert.equal(result.currentEntitlement!.usable, true);
});
test("explicit absence metadata differentiates missing wallet from persisted zero/version0", () => {
  const t = new Timestamp(1700000000, 0); const w = { schemaVersion: 1, uid: "owner-a", paidBalance: 0, version: 0, status: "active", updatedAt: t };
  for (const exists of [false, true]) {
    const r = projectEntitlements({ currentWallet: w, currentWalletExists: exists, currentEntitlementVersion: 0, items: [] }, "owner-a", "test");
    assert.equal(r.currentWallet.updatedAt, exists ? t.toDate().toISOString() : null);
  }
});
for (const corruption of ["extra", "enum", "usable", "unsafe", "contradiction", "timestamp"]) {
  test(`strict DTO rejects ${corruption}`, () => {
    const r: any = structuredClone(projectResult(rawResult(), "owner-a", "test"));
    if (corruption === "extra") r.uid = "owner-a";
    if (corruption === "enum") r.currentEntitlement.status = "owned";
    if (corruption === "usable") { r.currentEntitlement.status = "revoked"; r.currentEntitlement.usable = true; }
    if (corruption === "unsafe") r.currentWallet.version = Number.MAX_SAFE_INTEGER + 1;
    if (corruption === "contradiction") r.currentWallet.paidBalance = 201;
    if (corruption === "timestamp") r.historicalOutcome.createdAt = { seconds: 1700000000 };
    assert.throws(() => validateResultDto(r));
  });
}
test("catalog whitelist and bounded entitlement response validate no fabricated ownership", () => {
  assert.equal(projectCatalog(fixtureCatalog()).entries.length, 4);
  assert.throws(() => projectCatalog({ ...fixtureCatalog(), entries: [...fixtureCatalog().entries, fixtureCatalog().entries[0]] }), { status: 503 });
  assert.throws(() => validateWalletDto({ paidBalance: 1, version: 0, status: "active", updatedAt: null }));
  assert.throws(() => validateEntitlementsDto({ currentWallet: { paidBalance: 0, version: 0, status: "active", updatedAt: null }, currentEntitlementVersion: 5, items: Array(5).fill({}) }));
});
