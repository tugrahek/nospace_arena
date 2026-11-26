import assert from "node:assert/strict";
import { test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import { verifyPlayResponse } from "../src/play_verifier.js";
import { VerificationError } from "../src/verification_contracts.js";
import { playResponse } from "./verification-fixtures.js";

const expectation = { sku: "coins_500" as const, environment: "test" as const,
  accountBinding: "a".repeat(64), intentBinding: "b".repeat(64) };
const now = Timestamp.fromDate(new Date("2026-11-26T12:00:00Z"));
function valid(): Record<string, unknown> {
  return { ...playResponse(), purchaseCompletionTime: "2026-11-26T11:59:00Z" };
}
function offer(raw: Record<string, unknown>): Record<string, unknown> {
  return (raw.productLineItem as { productOfferDetails: Record<string, unknown> }[])[0]!.productOfferDetails;
}

test("official V2 shape gives completion-based test deadline without optional descriptive fields", () => {
  const result = verifyPlayResponse(valid(), expectation, now);
  assert.equal(result.state, "purchased");
  if (result.state !== "purchased") throw new Error("unexpected");
  assert.equal(result.consumed, false);
  assert.equal(result.deadlineAt.toMillis() - result.completedAt.toMillis(), 180_000);
});

test("production context is omitted; production deadline is three days, not verification time", () => {
  const raw = valid(); delete raw.testPurchaseContext;
  const result = verifyPlayResponse(raw, { ...expectation, environment: "production" }, now);
  assert.equal(result.state, "purchased");
  if (result.state !== "purchased") throw new Error("unexpected");
  assert.equal(result.deadlineAt.toMillis() - result.completedAt.toMillis(), 259_200_000);
});

test("pending and cancelled responses need no fulfillment fields and grant nothing", () => {
  for (const state of ["PENDING", "CANCELLED"]) {
    assert.deepEqual(verifyPlayResponse({ purchaseStateContext: { purchaseState: state } }, expectation, now),
      { state: state.toLowerCase() });
  }
});

test("consumed and acknowledged are recognized states, not permission for new credit", () => {
  const raw = valid(); offer(raw).consumptionState = "CONSUMPTION_STATE_CONSUMED";
  raw.acknowledgementState = "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED";
  const result = verifyPlayResponse(raw, expectation, now);
  assert.ok(result.state === "purchased" && result.consumed);
});

test("every security-critical purchased field is required without invented defaults", () => {
  for (const key of ["purchaseStateContext", "obfuscatedExternalAccountId", "obfuscatedExternalProfileId",
    "acknowledgementState", "purchaseCompletionTime", "productLineItem"]) {
    const raw = valid(); delete raw[key];
    assert.throws(() => verifyPlayResponse(raw, expectation, now));
  }
  for (const key of ["quantity", "refundableQuantity", "consumptionState"]) {
    const raw = valid(); delete offer(raw)[key];
    assert.throws(() => verifyPlayResponse(raw, expectation, now));
  }
});

test("unknown/malformed state, schema, enum and test context fail closed", () => {
  for (const raw of [null, [], {}, { ...valid(), purchaseStateContext: { purchaseState: "UNKNOWN" } },
    { ...valid(), acknowledgementState: "ACKNOWLEDGEMENT_STATE_UNSPECIFIED" },
    { ...valid(), testPurchaseContext: {} }, { ...valid(), testPurchaseContext: null },
    { ...valid(), testPurchaseContext: { fopType: "OTHER" } }]) {
    assert.throws(() => verifyPlayResponse(raw, expectation, now));
  }
  const raw = valid(); offer(raw).consumptionState = "CONSUMPTION_STATE_UNSPECIFIED";
  assert.throws(() => verifyPlayResponse(raw, expectation, now));
});

test("quantity/refund/rent/preorder and multiple or wrong SKU lines are rejected", () => {
  for (const change of [{ quantity: 2 }, { quantity: "1" }, { refundableQuantity: 0 },
    { refundableQuantity: 2 }, { rentOfferDetails: {} }, { preorderOfferDetails: {} }]) {
    const raw = valid(); Object.assign(offer(raw), change);
    assert.throws(() => verifyPlayResponse(raw, expectation, now));
  }
  for (const lines of [[], [{ productId: "coins_1500", productOfferDetails: offer(valid()) }],
    [...valid().productLineItem as unknown[], ...valid().productLineItem as unknown[]]]) {
    assert.throws(() => verifyPlayResponse({ ...valid(), productLineItem: lines }, expectation, now));
  }
});

test("environment/account/exact-intent mismatch never authorizes credit", () => {
  for (const change of [{ testPurchaseContext: undefined }, { obfuscatedExternalAccountId: "owner-a" },
    { obfuscatedExternalProfileId: "different-intent" }]) {
    assert.throws(() => verifyPlayResponse({ ...valid(), ...change }, expectation, now));
  }
});

test("timestamps validate calendar, offset, future values and nanoseconds", () => {
  for (const value of ["", "not-a-date", "2026-02-30T11:00:00Z", "2026-11-26T25:00:00Z",
    "2026-11-26T11:00:00+24:00", "2026-11-26T12:00:01Z", "2026-11-26T11:00:00"]) {
    assert.throws(() => verifyPlayResponse({ ...valid(), purchaseCompletionTime: value }, expectation, now));
  }
  const result = verifyPlayResponse({ ...valid(), purchaseCompletionTime: "2026-11-26T14:59:00.123456789+03:00" }, expectation, now);
  assert.ok(result.state === "purchased" && result.completedAt.nanoseconds === 123456789);
  assert.ok(result.state === "purchased" && result.deadlineAt.nanoseconds === 123456789);
});

test("deadline before/equal/after now is preserved, not mistaken for cancelled state", () => {
  for (const delta of [-1, 0, 1]) {
    const completion = new Date(now.toMillis() - 180_000 + delta).toISOString();
    const result = verifyPlayResponse({ ...valid(), purchaseCompletionTime: completion }, expectation, now);
    assert.ok(result.state === "purchased" && result.deadlineAt.toMillis() === now.toMillis() + delta);
  }
});

for (const [field, accepted] of [
  ["purchaseState", "PURCHASED"], ["consumptionState", "CONSUMPTION_STATE_CONSUMED"],
  ["acknowledgementState", "ACKNOWLEDGEMENT_STATE_PENDING"], ["fopType", "TEST"],
] as const) {
  test(`${field} rejects arrays, objects, numbers, booleans and null without coercion`, () => {
    for (const malformed of [[accepted], [], { value: accepted }, { toString: () => accepted },
      new String(accepted), 0, 1, true, false, null, undefined]) {
      const raw = valid();
      if (field === "consumptionState") offer(raw)[field] = malformed;
      else if (field === "purchaseState") raw.purchaseStateContext = { purchaseState: malformed };
      else if (field === "fopType") raw.testPurchaseContext = { fopType: malformed };
      else raw[field] = malformed;
      assert.throws(() => verifyPlayResponse(raw, expectation, now), (error: unknown) =>
        error instanceof VerificationError && error.code === "invalid-response");
    }
  });
}

test("valid string consumption and acknowledgement combinations retain exact consumed detection", () => {
  for (const consumptionState of ["CONSUMPTION_STATE_YET_TO_BE_CONSUMED", "CONSUMPTION_STATE_CONSUMED"]) {
    for (const acknowledgementState of ["ACKNOWLEDGEMENT_STATE_PENDING", "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED"]) {
      const raw = valid(); offer(raw).consumptionState = consumptionState;
      raw.acknowledgementState = acknowledgementState;
      const result = verifyPlayResponse(raw, expectation, now);
      assert.ok(result.state === "purchased");
      assert.equal(result.consumed, consumptionState === "CONSUMPTION_STATE_CONSUMED");
    }
  }
});
