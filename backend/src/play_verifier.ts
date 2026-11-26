import { Timestamp } from "firebase-admin/firestore";
import { requireCoinPack } from "./catalog.js";
import type { CoinSku } from "./catalog.js";
import { isRecord, VerificationError } from "./verification_contracts.js";
import type { PurchaseEnvironment } from "./verification_contracts.js";

const ACK_WINDOWS_MS = { test: 3 * 60_000, production: 3 * 24 * 60 * 60_000 } as const;

/** Validate without coercion, then use the same narrowed value for decisions. */
function requireEnum<T extends string>(value: unknown, allowed: readonly T[]): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw new VerificationError("invalid-response");
  }
  return value as T;
}
export interface PlayExpectation {
  readonly sku: CoinSku;
  readonly environment: PurchaseEnvironment;
  readonly accountBinding: string;
  readonly intentBinding: string;
}
export type PlayDecision = { readonly state: "pending" | "cancelled" } | {
  readonly state: "purchased";
  readonly consumed: boolean;
  readonly completedAt: Timestamp;
  readonly deadlineAt: Timestamp;
};

/** Strict RFC3339 calendar validation, preserving up to nanosecond precision. */
function completionTime(value: unknown, now: Timestamp): Timestamp {
  if (typeof value !== "string") throw new VerificationError("invalid-response");
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/u.exec(value);
  if (!match) throw new VerificationError("invalid-response");
  const [, year, month, day, hour, minute, second, fraction, zone] = match;
  const days = new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate();
  const offset = zone === "Z" ? [0, 0] : zone!.slice(1).split(":").map(Number);
  if (Number(year) < 1970 || Number(month) < 1 || Number(month) > 12 || Number(day) < 1 ||
      Number(day) > days || Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59 ||
      offset[0]! > 23 || offset[1]! > 59) throw new VerificationError("invalid-response");
  const millis = Date.parse(value);
  if (!Number.isFinite(millis)) throw new VerificationError("invalid-response");
  const result = new Timestamp(Math.floor(millis / 1000), Number((fraction ?? "").padEnd(9, "0")));
  if (result.toMillis() > now.toMillis()) throw new VerificationError("review-required");
  return result;
}

/** Validates the actual V2 schema; optional descriptive fields are not trust roots.
 * Package ownership is established by PlayClient's fixed authenticated request.
 */
export function verifyPlayResponse(raw: unknown, expected: PlayExpectation, now: Timestamp): PlayDecision {
  if (!isRecord(raw) || !isRecord(raw.purchaseStateContext)) throw new VerificationError("invalid-response");
  const state = requireEnum(raw.purchaseStateContext.purchaseState, ["PURCHASED", "PENDING", "CANCELLED"]);
  // Incomplete/cancelled payments need not contain completion or fulfillment fields.
  // These outcomes never authorize a ledger read, token write or credit.
  if (state !== "PURCHASED") return Object.freeze({ state: state === "PENDING" ? "pending" : "cancelled" });
  const testContext = raw.testPurchaseContext;
  if (testContext !== undefined) {
    if (!isRecord(testContext)) throw new VerificationError("invalid-response");
    requireEnum(testContext.fopType, ["TEST"]);
  }
  const environment = testContext === undefined ? "production" : "test";
  if (environment !== expected.environment || raw.obfuscatedExternalAccountId !== expected.accountBinding ||
      raw.obfuscatedExternalProfileId !== expected.intentBinding) throw new VerificationError("review-required");
  if (!Array.isArray(raw.productLineItem) || raw.productLineItem.length !== 1) throw new VerificationError("invalid-response");
  const line: unknown = raw.productLineItem[0];
  if (!isRecord(line) || line.productId !== expected.sku || !isRecord(line.productOfferDetails)) {
    throw new VerificationError("review-required");
  }
  const offer = line.productOfferDetails;
  try { requireCoinPack(line.productId, offer.quantity); }
  catch { throw new VerificationError("review-required"); }
  if (offer.refundableQuantity !== 1 || offer.rentOfferDetails !== undefined || offer.preorderOfferDetails !== undefined) {
    throw new VerificationError("review-required");
  }
  const consumptionState = requireEnum(offer.consumptionState,
    ["CONSUMPTION_STATE_YET_TO_BE_CONSUMED", "CONSUMPTION_STATE_CONSUMED"]);
  requireEnum(raw.acknowledgementState, ["ACKNOWLEDGEMENT_STATE_PENDING", "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED"]);
  const completedAt = completionTime(raw.purchaseCompletionTime, now);
  return Object.freeze({ state: "purchased", consumed: consumptionState === "CONSUMPTION_STATE_CONSUMED",
    completedAt, deadlineAt: new Timestamp(completedAt.seconds + ACK_WINDOWS_MS[environment] / 1000, completedAt.nanoseconds) });
}
