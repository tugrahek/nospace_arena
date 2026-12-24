export const REMOVE_ADS_SKU = "remove_ads" as const;
export const REMOVE_ADS_LIMITS = Object.freeze({ intentMs: 900_000, testAckMs: 180_000,
  leaseMs: 30_000, retryMs: 10_000, maxRetryMs: 60_000, maxAttempts: 12, maxPages: 20,
  providerTimeoutMs: 10_000, reconciliationLookbackMs: 28 * 86_400_000 });
export interface AdsOwner { readonly uid: string; readonly gameAccountId: string;
  readonly enrollmentId: string; readonly ownershipRevision: string }
export interface AdsIntent { readonly id: string; readonly binding: string; readonly uid: string;
  readonly created: number; readonly expires: number; readonly purchase: string | null }
export interface Entitlement { readonly uid: string; readonly status: "unknown" | "active" | "revoked";
  readonly version: number }
export interface AdsSource { readonly id: string; readonly intent: string; readonly uid: string;
  readonly active: boolean; readonly envelope: unknown; readonly deadline: number;
  readonly epoch: number; readonly attempts: number; readonly acknowledgement: "pending" | "done" | "review" }
export class RemoveAdsError extends Error {
  constructor(readonly code: "invalid-request" | "review-required" | "unavailable" | "stale-session") {
    super(code); this.name = "RemoveAdsError";
  }
}
export function opaque(value: unknown): asserts value is string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value)) throw new RemoveAdsError("invalid-request");
}
export function tokenValue(value: unknown): asserts value is string {
  if (typeof value !== "string" || !value || value.trim() !== value || value.length > 16_384)
    throw new RemoveAdsError("invalid-request");
}
