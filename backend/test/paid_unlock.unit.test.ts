import assert from "node:assert/strict";
import { test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import { debitEvidence } from "../src/spending_audit.js";
import { allocateFifo } from "../src/funding_allocator.js";
import { activeCatalog, catalogDigest, validateUnlockCatalog } from "../src/unlock_catalog.js";
import { add, same, unlockRequest, spendIdentity, validateReceipt } from "../src/spending_contracts.js";
import type { FundingLot } from "../src/models.js";
import { fixtureCatalog, request } from "./paid_unlock_fixtures.js";

for (const value of [null, [], {}, { ...request(), uid: "owner-a" }, { ...request(), price: 1 },
  { ...request(), requestId: "A".repeat(64) }, { ...request(), requestId: "a".repeat(63) },
  { ...request(), requestId: "a/".repeat(32) }, { ...request(), itemId: "pulse" }, { ...request(), itemId: "void" },
  { ...request(), itemId: "boost" }, { ...request(), itemId: "remove_ads" }, { ...request(), itemKind: "arena" },
  { ...request(), catalogVersion: "1" }, { ...request(), catalogVersion: 0 }, { ...request(), catalogVersion: 1.5 },
  { ...request(), catalogVersion: Number.MAX_SAFE_INTEGER + 1 }]) {
  test(`closed request rejects ${JSON.stringify(value)}`, () => assert.throws(() => unlockRequest(value)));
}
test("request snapshots and namespaced identities are stable and owner-specific", () => {
  const input = request(); const accepted = unlockRequest(input); (input as {itemId: string}).itemId = "halt";
  assert.equal(accepted.itemId, "drag"); assert.ok(Object.isFrozen(accepted));
  assert.equal(spendIdentity("a", accepted.requestId), spendIdentity("a", accepted.requestId));
  assert.notEqual(spendIdentity("a", accepted.requestId), spendIdentity("b", accepted.requestId));
});
for (const change of ["duplicate", "free", "kind", "zero", "negative", "fraction", "unsafe", "string", "enabled", "extra", "empty", "version"]) {
  test(`catalog rejects ${change}`, () => {
    const c: any = structuredClone(fixtureCatalog());
    if (change === "duplicate") c.entries.push(c.entries[0]);
    if (change === "free") c.entries[0].itemId = "pulse";
    if (change === "kind") c.entries[0].itemKind = "arena";
    if (["zero", "negative", "fraction", "unsafe", "string"].includes(change)) c.entries[0].paidCoins =
      ({ zero: 0, negative: -1, fraction: 0.5, unsafe: Number.MAX_SAFE_INTEGER + 1, string: "300" } as Record<string, unknown>)[change];
    if (change === "enabled") c.entries[0].enabled = 1;
    if (change === "extra") c.entries[0].uid = "a";
    if (change === "empty") c.entries = [];
    if (change === "version") c.version = "1";
    assert.throws(() => validateUnlockCatalog(c));
  });
}
test("catalog digest is canonical and pins exact prices, enabled flags and version", () => {
  const c = fixtureCatalog(); assert.equal(catalogDigest(c), catalogDigest({ ...c, entries: [...c.entries].reverse() }));
  assert.notEqual(catalogDigest(c), catalogDigest(fixtureCatalog(301)));
  assert.notEqual(catalogDigest(c), catalogDigest({ ...c, version: 2 }));
  const p = { schemaVersion: 1, version: 1, digest: catalogDigest(c), packageName: "com.tugrahek.nospace", environment: "test" };
  assert.deepEqual(activeCatalog(p, c, "test"), c);
  assert.throws(() => activeCatalog(p, c, "production"));
  assert.throws(() => activeCatalog({ ...p, digest: "0".repeat(64) }, c, "test"));
});
function lot(n: number, nano = 1): FundingLot {
  return { schemaVersion: 1, uid: "owner-a", purchaseId: n.toString(16).padStart(64, "0"), packageName: "com.tugrahek.nospace",
    environment: "test", sku: "coins_500", catalogVersion: 1, originalCoins: 500, creditWalletVersion: n + 1,
    creditedAt: new Timestamp(1000, nano), availableCoins: 500, allocatedCoins: 0 };
}
test("FIFO preserves nanosecond precision and ordinal purchase-ID ties", () => {
  const a = lot(1, 2), b = lot(2, 1), c = lot(3, 1);
  assert.deepEqual(allocateFifo([a, c, b], 1100), [{ purchaseId: b.purchaseId, coins: 500 },
    { purchaseId: c.purchaseId, coins: 500 }, { purchaseId: a.purchaseId, coins: 100 }]);
});
test("32 lots succeed; 33 never partially allocate or skip older funding", () => {
  const lots = Array.from({ length: 33 }, (_, i) => lot(i)); const before = structuredClone(lots);
  assert.equal(allocateFifo(lots, 16000).length, 32);
  assert.throws(() => allocateFifo(lots, 16001), { code: "allocation-limit-exceeded" });
  assert.deepEqual(lots, before.map((v, i) => ({ ...v, creditedAt: lots[i]!.creditedAt })));
});

test("safe integer addition cannot overflow or silently round", () => {
  assert.equal(add(Number.MAX_SAFE_INTEGER - 1, 1), Number.MAX_SAFE_INTEGER);
  assert.throws(() => add(Number.MAX_SAFE_INTEGER, 1));
});

function receiptFixture() {
  const req = request(); const id = spendIdentity("owner-a", req.requestId);
  return { schemaVersion: 1 as const, uid: "owner-a", environment: "test" as const, spendId: id, request: req,
    outcome: "purchased" as const, debit: 300, price: 300, evaluatedCatalogVersion: 1, catalogDigest: "b".repeat(64),
    balanceAfter: 200, walletVersion: 2, entitlementVersion: 1, funding: [{ purchaseId: "c".repeat(64), coins: 300 }],
    purchaseIds: ["c".repeat(64)], createdAt: new Timestamp(1700000000, 123) };
}
test("P2 reproduction Timestamp never equals its matching tagged array", () => {
  const time = new Timestamp(1700000000, 123);
  assert.equal(same(time, ["timestamp", time.seconds, time.nanoseconds]), false);
});
test("P2 reproduction debit ledger independently rejects matching tagged-array timestamp", () => {
  const r = receiptFixture(); validateReceipt(r, r.uid, r.environment, r.spendId);
  const ledger = { eventId: `unlock_debit_${r.spendId}`, uid: r.uid, cause: { kind: "unlock_debit", spendId: r.spendId },
    delta: -r.debit, balanceAfter: r.balanceAfter, walletVersion: r.walletVersion,
    createdAt: ["timestamp", r.createdAt.seconds, r.createdAt.nanoseconds] };
  assert.throws(() => debitEvidence(ledger, r), { code: "spending-review-required" });
});
test("Timestamp equality preserves exact seconds/nanoseconds and recursive types", () => {
  const t = new Timestamp(1700000000, 123);
  for (const other of [["timestamp", t.seconds, t.nanoseconds], { _seconds: t.seconds, _nanoseconds: t.nanoseconds },
    { seconds: t.seconds, nanoseconds: t.nanoseconds }, t.toDate().toISOString()]) {
    assert.equal(same(t, other), false); assert.equal(same(other, t), false);
    assert.equal(same({ nested: [{ time: t }] }, { nested: [{ time: other }] }), false);
  }
  assert.equal(same(t, new Timestamp(t.seconds, t.nanoseconds)), true);
  assert.equal(same(t, new Timestamp(t.seconds, t.nanoseconds + 1)), false);
  assert.equal(same(t, new Timestamp(t.seconds + 1, t.nanoseconds)), false);
  assert.equal(same({ b: [null, true, 1, "1", t], a: 1 }, { a: 1, b: [null, true, 1, "1", new Timestamp(t.seconds, t.nanoseconds)] }), true);
  assert.equal(same(1, "1"), false); assert.equal(same(false, 0), false); assert.equal(same([], {}), false);
});
test("unsupported/malformed values are rejected even behind an unequal branch", () => {
  const cycle: Record<string, unknown> = {}; cycle.self = cycle;
  const badTime = Object.create(Timestamp.prototype); badTime._seconds = 0; badTime._nanoseconds = 1000000000;
  const accessor = Object.defineProperty({}, "hidden", { enumerable: true, get() { throw new Error("must-not-read"); } });
  const symbolKey = { [Symbol("not-json")]: true };
  const sparse = Array(1); const augmented: unknown[] = []; Object.assign(augmented, { hidden: true });
  for (const bad of [undefined, NaN, Infinity, BigInt(1), Symbol("x"), () => 1, new Date(), new Map(), new Set(),
    cycle, badTime, accessor, symbolKey, sparse, augmented, Object.create(null)]) {
    assert.throws(() => same({ a: 1, bad }, { a: 2, bad: null }), { code: "spending-review-required" });
    assert.throws(() => same(null, bad), { code: "spending-review-required" });
  }
});
test("independent debit schema rejects wrong numeric, cause and timestamp types", () => {
  const r = receiptFixture(); const valid = { eventId: `unlock_debit_${r.spendId}`, uid: r.uid,
    cause: { kind: "unlock_debit", spendId: r.spendId }, delta: -r.debit, balanceAfter: r.balanceAfter,
    walletVersion: r.walletVersion, createdAt: new Timestamp(r.createdAt.seconds, r.createdAt.nanoseconds) };
  assert.doesNotThrow(() => debitEvidence(valid, r));
  for (const patch of [{ createdAt: { seconds: r.createdAt.seconds, nanoseconds: r.createdAt.nanoseconds } },
    { createdAt: new Timestamp(r.createdAt.seconds, r.createdAt.nanoseconds + 1) }, { delta: "-300" },
    { walletVersion: Number.MAX_SAFE_INTEGER + 1 }, { cause: { kind: "unlock_debit", spendId: r.spendId, extra: true } }]) {
    assert.throws(() => debitEvidence({ ...valid, ...patch }, r), { code: "spending-review-required" });
  }
});
