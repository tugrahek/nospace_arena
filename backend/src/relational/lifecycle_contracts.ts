import { createHash } from "node:crypto";
import { isOpaqueId, VerificationError } from "../verification_contracts.js";
import { exact, safe, unlockRequest,item } from "../spending_contracts.js";
import { validateHistoryDto, validateWalletDto } from "../paid_api_contracts.js";
import type { ResultDto,WalletDto,EntitlementDto,EntitlementsDto } from "../paid_api_contracts.js";

export const LIFECYCLE_FORMAT = "nospace:paid-projection:v2" as const;
export interface LifecycleResult extends ResultDto { readonly format: typeof LIFECYCLE_FORMAT; readonly currentEligibilityVersion:number }
export interface LifecycleProjection extends EntitlementsDto {readonly format:typeof LIFECYCLE_FORMAT;readonly currentEligibilityVersion:number}
export interface RefundProof { readonly purchaseId: string; readonly uid: string; readonly proofDigest: string }
export const WORKER_LIMITS = Object.freeze({ attempts: 8, reconciliation: 3, leaseMs: 120000, callMs: 30000 });
/** A domain-separated id is evidence identity, never proof or mutation authority. */
export function identity(domain: string, ...fields: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(["nospace:lifecycle:v2",domain,...fields])).digest("hex");
}
/** Reject noncanonical command/evidence IDs without coercion. */
export function opaque(value: unknown): asserts value is string {
  if (!isOpaqueId(value)) throw new VerificationError("invalid-request");
}
/** Credit and reversal offsets are part of their original ledger event, not another debit. */
export function debtOffset(balance: number, incoming: number) {
  if (!Number.isSafeInteger(balance) || !Number.isSafeInteger(incoming) || incoming <= 0 ||
      !Number.isSafeInteger(balance + incoming)) throw new VerificationError("review-required");
  const offset = Math.min(Math.max(-balance,0),incoming);
  return Object.freeze({ offset, available: incoming-offset, balanceAfter: balance+incoming });
}
function validateRight(value:unknown,wallet:WalletDto,version:number):asserts value is EntitlementDto{
  exact(value,["itemKind","itemId","status","version","updatedAt","usable"]);
  if(!item(value.itemKind,value.itemId)||!safe(value.version)||value.version<1||value.version>version||
    !["active","revoked","review_required"].includes(value.status as string)||typeof value.updatedAt!=="string"||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(value.updatedAt)||new Date(value.updatedAt).toISOString()!==value.updatedAt||
    value.usable!==(wallet.status==="active"&&value.status==="active"))throw new VerificationError("review-required");
}
/** Version two deliberately does not relax any version-one validator. */
export function validateLifecycleResult(value: unknown): asserts value is LifecycleResult {
  exact(value,["format","historicalOutcome","currentWallet","currentEntitlement","currentEntitlementVersion","currentEligibilityVersion"]);
  if(value.format!==LIFECYCLE_FORMAT)throw new VerificationError("review-required");
  validateHistoryDto(value.historicalOutcome);validateWalletDto(value.currentWallet);
  const h=value.historicalOutcome;const w=value.currentWallet;
  if(!safe(value.currentEligibilityVersion)||!safe(value.currentEntitlementVersion)||value.currentEntitlementVersion<h.entitlementVersion||w.version<h.walletVersion||
     (w.version===h.walletVersion&&w.paidBalance!==h.balanceAfter))throw new VerificationError("review-required");
  unlockRequest(h.request);
  if(value.currentEntitlement!==null){
    validateRight(value.currentEntitlement,w,value.currentEntitlementVersion);
    const e=value.currentEntitlement;
    if(e.itemKind!==h.request.itemKind||e.itemId!==h.request.itemId)throw new VerificationError("review-required");
  } else if(h.outcome==="purchased"||h.outcome==="already-owned")throw new VerificationError("review-required");
}
/** Full V2 snapshots retain every current item and reject contradictory or private extra fields. */
export function validateLifecycleProjection(value:unknown):asserts value is LifecycleProjection{
  exact(value,['format','currentWallet','currentEntitlementVersion','currentEligibilityVersion','items']);validateWalletDto(value.currentWallet);
  if(value.format!==LIFECYCLE_FORMAT||!safe(value.currentEligibilityVersion)||!safe(value.currentEntitlementVersion)||
    !Array.isArray(value.items)||value.items.length>4||(value.currentEntitlementVersion===0)!==(value.items.length===0))throw new VerificationError('review-required');
  const ids=new Set<string>();const versions=new Set<number>();
  for(const e of value.items){
    validateRight(e,value.currentWallet,value.currentEntitlementVersion);
    if(ids.has(e.itemId)||versions.has(e.version))throw new VerificationError('review-required');ids.add(e.itemId);versions.add(e.version);
  }
}
