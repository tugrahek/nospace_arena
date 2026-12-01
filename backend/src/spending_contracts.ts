import { createHash } from "node:crypto";
import { Timestamp } from "firebase-admin/firestore";
import { isOpaqueId, isRecord } from "./verification_contracts.js";
import type { PaidFunding } from "./models.js";

export const MAX_FUNDING_AUDIT = 128;
export const MAX_ALLOCATION_AUDIT = 128;
export const ELIGIBLE_ITEMS = Object.freeze({ drag: "character", halt: "character", ember: "arena", frost: "arena" } as const);
export type ItemId = keyof typeof ELIGIBLE_ITEMS;
export type ItemKind = "character" | "arena";
export interface UnlockRequest { readonly requestId: string; readonly itemKind: ItemKind; readonly itemId: ItemId; readonly catalogVersion: number }
export type UnlockOutcome = "purchased" | "already-owned" | "insufficient-balance" | "catalog-changed";
export interface SpendReceipt {
  readonly schemaVersion: 1; readonly uid: string; readonly environment: "test" | "production";
  readonly spendId: string; readonly request: UnlockRequest; readonly outcome: UnlockOutcome;
  readonly debit: number; readonly price: number | null; readonly evaluatedCatalogVersion: number; readonly catalogDigest: string;
  readonly balanceAfter: number; readonly walletVersion: number; readonly entitlementVersion: number;
  readonly funding: readonly PaidFunding[]; readonly purchaseIds: readonly string[]; readonly createdAt: Timestamp;
}
export interface UnlockEntitlement {
  readonly schemaVersion: 1; readonly uid: string; readonly environment: "test" | "production";
  readonly itemKind: ItemKind; readonly itemId: ItemId; readonly spendId: string;
  readonly cost: number; readonly funding: readonly PaidFunding[];
  readonly status: "active" | "review_required" | "revoked"; readonly version: number; readonly updatedAt: Timestamp;
}
export interface EntitlementState {
  readonly schemaVersion: 1; readonly uid: string; readonly environment: "test" | "production";
  readonly version: number; readonly updatedAt: Timestamp;
}
/** Fixed errors deliberately carry no SDK cause, source data, UID or token. */
export class SpendingError extends Error {
  constructor(readonly code: "invalid-unlock-request" | "request-conflict" | "spending-review-required" |
    "spending-unavailable" | "catalog-unavailable" | "audit-limit-exceeded" | "allocation-limit-exceeded") {
    super(code); this.name = "SpendingError";
  }
}
export function check(ok: unknown): asserts ok { if (!ok) throw new SpendingError("spending-review-required"); }
export function exact(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  check(isRecord(value) && Object.keys(value).length === keys.length && keys.every((k) => Object.hasOwn(value, k)));
}
export function safe(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0; }
export function add(a: number, b: number): number { const n = a + b; check(safe(n)); return n; }
export function item(kind: unknown, id: unknown): boolean {
  return typeof id === "string" && Object.hasOwn(ELIGIBLE_ITEMS, id) && ELIGIBLE_ITEMS[id as ItemId] === kind;
}
/** Closed request schema; snapshot before the first asynchronous operation. */
export function unlockRequest(value: unknown): UnlockRequest {
  try {
    exact(value, ["requestId", "itemKind", "itemId", "catalogVersion"]);
    check(isOpaqueId(value.requestId) && item(value.itemKind, value.itemId) && safe(value.catalogVersion) && value.catalogVersion > 0);
    return Object.freeze({ requestId: value.requestId as string, itemKind: value.itemKind as ItemKind,
      itemId: value.itemId as ItemId, catalogVersion: value.catalogVersion as number });
  } catch { throw new SpendingError("invalid-unlock-request"); }
}
export function spendIdentity(uid: string, requestId: string): string {
  return createHash("sha256").update(JSON.stringify(["nospace:paid-unlock:v1", uid, requestId])).digest("hex");
}
export function itemKey(request: Pick<UnlockRequest, "itemKind" | "itemId">): string { return `${request.itemKind}_${request.itemId}`; }
/** Only genuine SDK timestamps with valid integral fields are supported. */
export function timestamp(value: unknown): value is Timestamp {
  if (!(value instanceof Timestamp) || Object.getPrototypeOf(value) !== Timestamp.prototype) return false;
  const fields = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(fields).length !== 2 || !fields._seconds || !fields._nanoseconds ||
      !Object.hasOwn(fields._seconds, "value") || !Object.hasOwn(fields._nanoseconds, "value")) return false;
  const seconds: unknown = fields._seconds.value; const nanos: unknown = fields._nanoseconds.value;
  return typeof seconds === "number" && Number.isSafeInteger(seconds) && seconds >= -62135596800 && seconds < 253402300800 &&
    typeof nanos === "number" && Number.isSafeInteger(nanos) && nanos >= 0 && nanos < 1000000000;
}
const MAX_COMPARISON_DEPTH = 64;
const MAX_COMPARISON_NODES = 10000;
/** Every node has an explicit type; caller data cannot impersonate internal type tags. */
function comparisonValue(value: unknown, ancestors: Set<object>, depth: number, budget: { remaining: number }): unknown {
  check(depth <= MAX_COMPARISON_DEPTH && --budget.remaining >= 0);
  if (value === null) return ["null"];
  if (typeof value === "string" || typeof value === "boolean") return [typeof value, value];
  if (typeof value === "number") { check(Number.isSafeInteger(value)); return ["number", Object.is(value, -0) ? "-0" : value]; }
  check(typeof value === "object" && !ancestors.has(value));
  if (value instanceof Timestamp) { check(timestamp(value)); return ["timestamp", value.seconds, value.nanoseconds]; }
  const array = Array.isArray(value);
  check(Object.getPrototypeOf(value) === (array ? Array.prototype : Object.prototype));
  const fields = Object.getOwnPropertyDescriptors(value); const keys = Reflect.ownKeys(fields);
  check(keys.every((key) => typeof key === "string") && keys.length <= MAX_COMPARISON_NODES);
  if (array) check(keys.length === value.length + 1 && keys.every((key, i) => key === (i === value.length ? "length" : String(i))));
  const entries = (keys as string[]).filter((key) => !array || key !== "length");
  for (const key of entries) check(fields[key]?.enumerable && Object.hasOwn(fields[key]!, "value"));
  ancestors.add(value);
  const encoded = array ? entries.map((key) => comparisonValue(fields[key]!.value, ancestors, depth + 1, budget)) :
    entries.sort().map((key) => [key, comparisonValue(fields[key]!.value, ancestors, depth + 1, budget)]);
  ancestors.delete(value); return [array ? "array" : "object", encoded];
}
/** Fully validate BOTH operands, including unequal branches. Unsupported values fail closed. */
export function same(a: unknown, b: unknown): boolean {
  try {
    const left = comparisonValue(a, new Set(), 0, { remaining: MAX_COMPARISON_NODES });
    const right = comparisonValue(b, new Set(), 0, { remaining: MAX_COMPARISON_NODES });
    return JSON.stringify(left) === JSON.stringify(right);
  } catch { throw new SpendingError("spending-review-required"); }
}
export function validateFunding(value: unknown): asserts value is readonly PaidFunding[] {
  check(Array.isArray(value) && value.length <= 32);
  const ids = new Set<string>();
  for (const f of value) {
    exact(f, ["purchaseId", "coins"]); check(isOpaqueId(f.purchaseId) && safe(f.coins) && f.coins > 0 && !ids.has(f.purchaseId));
    ids.add(f.purchaseId);
  }
}
export function validateReceipt(value: unknown, uid: string, environment: string, id: string): asserts value is SpendReceipt {
  exact(value, ["schemaVersion", "uid", "environment", "spendId", "request", "outcome", "debit", "price", "catalogDigest",
    "evaluatedCatalogVersion", "balanceAfter", "walletVersion", "entitlementVersion", "funding", "purchaseIds", "createdAt"]);
  const request = unlockRequest(value.request);
  check(value.schemaVersion === 1 && value.uid === uid && value.environment === environment && value.spendId === id &&
    id === spendIdentity(uid, request.requestId) && isOpaqueId(value.catalogDigest) && timestamp(value.createdAt));
  check(["purchased", "already-owned", "insufficient-balance", "catalog-changed"].includes(value.outcome as string));
  for (const n of [value.debit, value.balanceAfter, value.walletVersion, value.entitlementVersion]) check(safe(n));
  check(safe(value.evaluatedCatalogVersion) && value.evaluatedCatalogVersion > 0);
  check(value.outcome === "catalog-changed" || value.evaluatedCatalogVersion === request.catalogVersion);
  check(value.price === null || (safe(value.price) && value.price > 0));
  validateFunding(value.funding);
  check(same(value.purchaseIds, value.funding.map((f) => f.purchaseId)));
  let sum = 0; for (const f of value.funding) sum = add(sum, f.coins);
  if (value.outcome === "purchased") check(sum > 0 && sum === value.debit && sum === value.price &&
    (value.walletVersion as number) > 0 && (value.entitlementVersion as number) > 0);
  else check(sum === 0 && value.debit === 0);
  if (value.outcome === "insufficient-balance") check(typeof value.price === "number" && (value.balanceAfter as number) < value.price);
  if (value.outcome === "already-owned") check((value.entitlementVersion as number) > 0);
  check(value.outcome === "catalog-changed" ? value.price === null : value.price !== null);
}
export function validateEntitlement(value: unknown, uid: string, environment: string): asserts value is UnlockEntitlement {
  exact(value, ["schemaVersion", "uid", "environment", "itemKind", "itemId", "spendId", "cost", "funding", "status", "version", "updatedAt"]);
  check(value.schemaVersion === 1 && value.uid === uid && value.environment === environment && item(value.itemKind, value.itemId) &&
    isOpaqueId(value.spendId) && safe(value.cost) && value.cost > 0 && safe(value.version) && value.version > 0 &&
    ["active", "review_required", "revoked"].includes(value.status as string) && timestamp(value.updatedAt));
  validateFunding(value.funding); let total = 0; for (const f of value.funding) total = add(total, f.coins);
  check(total === value.cost);
}
export function validateEntitlementState(value: unknown, uid: string, environment: string): asserts value is EntitlementState {
  exact(value, ["schemaVersion", "uid", "environment", "version", "updatedAt"]);
  check(value.schemaVersion === 1 && value.uid === uid && value.environment === environment && safe(value.version) && timestamp(value.updatedAt));
}
