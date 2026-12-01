import assert from "node:assert/strict";
import { test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import { FundingError, compareFundingLots, fundingFromCredit, fundingTotals, validateFundingLot } from "../src/funding_lots.js";
import type { FundingLot } from "../src/models.js";
const id = "a".repeat(64);
function evidence() {
  const now = Timestamp.fromMillis(1000);
  const purchase = { purchaseId: id, uid: "owner-a", packageName: "com.tugrahek.nospace", environment: "test",
    sku: "coins_500", quantity: 1, coins: 500, catalogVersion: 1, accountBinding: "opaque", status: "credited", verifiedAt: now };
  const ledger = { eventId: `purchase_credit_${id}`, uid: "owner-a", cause: { kind: "purchase_credit", purchaseId: id },
    delta: 500, balanceAfter: 500, walletVersion: 1, createdAt: now };
  return { purchase, ledger };
}
function lot(): FundingLot { const e = evidence(); return fundingFromCredit(e.purchase, e.ledger, "owner-a", id, "test"); }
const invalid = (error: unknown) => error instanceof FundingError && error.code === "invalid-funding-state";

test("source-bound lot conserves original credit and contains no purchase token", () => {
  const value = lot(); validateFundingLot(value);
  assert.equal(value.availableCoins + value.allocatedCoins, value.originalCoins);
  assert.equal(value.purchaseId, id); assert.equal(Object.isFrozen(value), true);
  assert.equal(JSON.stringify(value).includes("purchaseToken"), false);
});
for (const number of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "500", null]) {
  test(`strict allocated/available numeric validation: ${String(number)}`, () => {
    assert.throws(() => validateFundingLot({ ...lot(), availableCoins: number }), invalid);
    assert.throws(() => validateFundingLot({ ...lot(), allocatedCoins: number }), invalid);
  });
}
test("closed schema rejects unknown/missing/coerced values", () => {
  assert.throws(() => validateFundingLot({ ...lot(), other: true }), invalid);
  const missing: Record<string, unknown> = { ...lot() }; delete missing.allocatedCoins;
  assert.throws(() => validateFundingLot(missing), invalid);
  assert.throws(() => validateFundingLot({ ...lot(), environment: ["test"] }), invalid);
  assert.throws(() => validateFundingLot({ ...lot(), creditedAt: "clock" }), invalid);
});
test("allocation is conserved and immutable source fields cannot change", () => {
  const original = lot();
  validateFundingLot({ ...original, availableCoins: 100, allocatedCoins: 400 }, original);
  assert.throws(() => validateFundingLot({ ...original, availableCoins: 500, allocatedCoins: 400 }), invalid);
  for (const field of ["uid", "purchaseId", "sku", "environment", "creditWalletVersion", "creditedAt"]) {
    const changed = { ...original, [field]: field === "creditedAt" ? Timestamp.fromMillis(2000) : field === "creditWalletVersion" ? 2 : "changed" };
    assert.throws(() => validateFundingLot(changed, original), invalid);
  }
});
test("source must agree on owner identity catalog and append-only credit evidence", () => {
  for (const patch of [{ uid: "other" }, { purchaseId: "b".repeat(64) }, { coins: 999 }, { quantity: "1" },
    { status: ["credited"] }, { environment: "production" }, { verifiedAt: Timestamp.fromMillis(2000) }]) {
    const e = evidence(); assert.throws(() => fundingFromCredit({ ...e.purchase, ...patch }, e.ledger, "owner-a", id, "test"), invalid);
  }
  for (const patch of [{ uid: "other" }, { delta: 1000 }, { walletVersion: Number.MAX_SAFE_INTEGER + 1 },
    { eventId: "other" }, { cause: { kind: "purchase_credit", purchaseId: "b".repeat(64) } }]) {
    const e = evidence(); assert.throws(() => fundingFromCredit(e.purchase, { ...e.ledger, ...patch }, "owner-a", id, "test"), invalid);
  }
});
test("FIFO compares nanoseconds then purchase ID, independent of insertion order", () => {
  const a = { ...lot(), creditedAt: new Timestamp(10, 1) };
  const b = { ...a, purchaseId: "b".repeat(64) };
  const c = { ...a, creditedAt: new Timestamp(10, 2), purchaseId: "0".repeat(64) };
  assert.deepEqual([c, b, a].sort(compareFundingLots), [a, b, c]);
  assert.equal(compareFundingLots(a, a), 0);
  assert.throws(() => compareFundingLots(a, { ...b, uid: "other" }), invalid);
});
test("whole-wallet conservation rejects debt unexplained balance and duplicate lots", () => {
  assert.deepEqual(fundingTotals([lot()], 500), { availableCoins: 500, allocatedCoins: 0, originalCoins: 500 });
  assert.throws(() => fundingTotals([lot()], 1000), FundingError);
  assert.throws(() => fundingTotals([lot()], -500), FundingError);
  assert.throws(() => fundingTotals([lot(), lot()], 1000), invalid);
});
