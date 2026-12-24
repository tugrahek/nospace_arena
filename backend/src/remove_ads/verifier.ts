import { isRecord } from "../verification_contracts.js";
import { REMOVE_ADS_SKU, REMOVE_ADS_LIMITS, RemoveAdsError } from "./contracts.js";
import type { AdsIntent } from "./contracts.js";
export type AdsDecision = { readonly state: "pending" | "cancelled" } | {
  readonly state: "purchased"; readonly acknowledged: boolean; readonly completed: number; readonly deadline: number };

/** Dedicated non-consumable verifier. Local diagnostic accepts TEST evidence only. */
export function verifyRemoveAds(raw: unknown, intent: AdsIntent, now: number): AdsDecision {
  if (!isRecord(raw) || !isRecord(raw.purchaseStateContext)) throw new RemoveAdsError("review-required");
  const state = raw.purchaseStateContext.purchaseState;
  if (state === "PENDING") return { state: "pending" };
  if (state === "CANCELLED") return { state: "cancelled" };
  if (state !== "PURCHASED" || !isRecord(raw.testPurchaseContext) || raw.testPurchaseContext.fopType !== "TEST" ||
      raw.obfuscatedExternalAccountId !== intent.binding || raw.obfuscatedExternalProfileId !== intent.id ||
      !Array.isArray(raw.productLineItem) || raw.productLineItem.length !== 1) throw new RemoveAdsError("review-required");
  const line: unknown = raw.productLineItem[0];
  if (!isRecord(line) || line.productId !== REMOVE_ADS_SKU || !isRecord(line.productOfferDetails))
    throw new RemoveAdsError("review-required");
  const offer = line.productOfferDetails;
  if (offer.quantity !== 1 || offer.refundableQuantity !== 1 ||
      offer.consumptionState !== "CONSUMPTION_STATE_YET_TO_BE_CONSUMED" ||
      offer.rentOfferDetails !== undefined || offer.preorderOfferDetails !== undefined)
    throw new RemoveAdsError("review-required");
  if (!["ACKNOWLEDGEMENT_STATE_PENDING", "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED"].includes(String(raw.acknowledgementState)))
    throw new RemoveAdsError("review-required");
  const completed = completion(raw.purchaseCompletionTime);
  if (completed > now || completed < intent.created || completed > intent.expires) throw new RemoveAdsError("review-required");
  return Object.freeze({ state: "purchased", acknowledged: raw.acknowledgementState === "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
    completed, deadline: completed + REMOVE_ADS_LIMITS.testAckMs });
}

/** Reject Date.parse normalization of invalid calendar dates before deriving deadlines. */
function completion(value: unknown): number {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u.test(value))
    throw new RemoveAdsError("review-required");
  const result = Date.parse(value);
  if (!Number.isSafeInteger(result) || new Date(result).toISOString().slice(0,19) !== value.slice(0,19))
    throw new RemoveAdsError("review-required");
  return result;
}
