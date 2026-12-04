import { createHash } from "node:crypto";
import { Timestamp } from "firebase-admin/firestore";
import { timestamp } from "./spending_contracts.js";

export type ShadowKind = "fundingLots" | "purchases" | "spendAllocations" | "ledger" | "entitlements" | "spendReceipts";
export const SHADOW_KINDS: readonly ShadowKind[] = Object.freeze(["fundingLots", "purchases", "spendAllocations", "ledger", "entitlements", "spendReceipts"]);
export interface ShadowDocument { readonly path: string; readonly id: string; readonly data: unknown; readonly readTime: Timestamp }
export interface ShadowPage { readonly documents: readonly ShadowDocument[]; readonly cursor: string | null; readonly readTime: Timestamp }
/** Reader capability has no writes. Implementations must provide one complete, pinned snapshot. */
export interface ShadowReader {
  points(paths: readonly string[]): Promise<readonly ShadowDocument[]>;
  page(kind: ShadowKind, after: string | null, limit: number): Promise<ShadowPage>;
  refunds(purchaseIds: readonly string[]): Promise<ShadowPage>;
}
export interface ShadowScope { readonly uid: string; readonly environment: "test" | "production" }
export const SHADOW_LIMITS = Object.freeze({ pageSize: 64, maxDocuments: 20000, maxPages: 4000, maxBytes: 32 * 1024 * 1024, maxElapsedMs: 60000 });
export interface ShadowLimits { readonly pageSize: number; readonly maxDocuments: number; readonly maxPages: number; readonly maxBytes: number; readonly maxElapsedMs: number }
export interface ShadowCosts { documentReads: number; queryCalls: number; pointCalls: number; canonicalBytes: number; elapsedMs: number; peakHeapBytes: number }
export interface ShadowCheckpoint {
  readonly format: "nospace:shadow-audit:v1"; readonly authority: "none"; readonly trustedRoot: false;
  readonly uid: string; readonly environment: "test" | "production"; readonly walletVersion: number; readonly entitlementVersion: number;
  readonly paidBalance: number; readonly originalCoins: number; readonly allocatedCoins: number; readonly availableCoins: number;
  readonly counts: Readonly<Record<ShadowKind, number>>; readonly evidenceDigest: string; readonly refundTraceDigest: string;
  readonly checkpointDigest: string;
}
export interface ShadowReport { readonly checkpoint: ShadowCheckpoint; readonly costs: Readonly<ShadowCosts>; readonly observedReadTime: Timestamp }
export type ShadowFailure = "invalid-shadow-options" | "shadow-integrity-failed" | "shadow-snapshot-inconsistent" | "shadow-resource-limit" | "shadow-unavailable" | "shadow-checkpoint-mismatch" | "shadow-checkpoint-stale";
/** Fixed errors only; never attach SDK causes, paths, UID or raw historical data. */
export class ShadowAuditError extends Error {
  constructor(readonly code: ShadowFailure) { super(code); this.name = "ShadowAuditError"; }
}
export function shadowCheck(ok: unknown, code: ShadowFailure = "shadow-integrity-failed"): asserts ok {
  if (!ok) throw new ShadowAuditError(code);
}
/** Copy finite local budgets before asynchronous IO. These are safeguards, not capacity certification. */
export function shadowLimits(options: Partial<ShadowLimits> = {}): ShadowLimits {
  shadowCheck(options && Object.getPrototypeOf(options) === Object.prototype, "invalid-shadow-options");
  const descriptors = Object.getOwnPropertyDescriptors(options); const keys = Reflect.ownKeys(descriptors);
  shadowCheck(keys.every((k) => typeof k === "string" && Object.hasOwn(SHADOW_LIMITS, k) &&
    descriptors[k]?.enumerable && Object.hasOwn(descriptors[k]!, "value")), "invalid-shadow-options");
  const result = { ...SHADOW_LIMITS, ...Object.fromEntries((keys as string[]).map((k) => [k, descriptors[k]!.value])) };
  for (const n of Object.values(result)) shadowCheck(Number.isSafeInteger(n) && n > 0, "invalid-shadow-options");
  shadowCheck(result.pageSize <= 256 && result.maxDocuments <= 100000 && result.maxPages <= 10000 &&
    result.maxBytes <= 128 * 1024 * 1024 && result.maxElapsedMs <= 60000, "invalid-shadow-options");
  return Object.freeze(result);
}
/** Closed type-tagged canonical encoding; timestamps retain nanoseconds, arrays cannot impersonate objects. */
export function canonicalShadow(value: unknown): string {
  return JSON.stringify(encode(value, new Set(), 0, { remaining: 10000 }));
}
function encode(value: unknown, seen: Set<object>, depth: number, budget: { remaining: number }): unknown {
  shadowCheck(depth <= 64 && --budget.remaining >= 0);
  if (value === null) return ["null"];
  if (typeof value === "boolean" || typeof value === "string") return [typeof value, value];
  if (typeof value === "number") { shadowCheck(Number.isSafeInteger(value)); return ["number", Object.is(value, -0) ? "-0" : value]; }
  shadowCheck(typeof value === "object" && !seen.has(value));
  if (value instanceof Timestamp) { shadowCheck(timestamp(value)); return ["timestamp", value.seconds, value.nanoseconds]; }
  const array = Array.isArray(value); shadowCheck(Object.getPrototypeOf(value) === (array ? Array.prototype : Object.prototype));
  const fields = Object.getOwnPropertyDescriptors(value); const keys = Reflect.ownKeys(fields);
  shadowCheck(keys.every((k) => typeof k === "string") && keys.length <= 10000);
  if (array) shadowCheck(keys.length === value.length + 1 && keys.every((k, i) => k === (i === value.length ? "length" : String(i))));
  const entries = (keys as string[]).filter((k) => !array || k !== "length");
  for (const key of entries) shadowCheck(fields[key]?.enumerable && Object.hasOwn(fields[key]!, "value"));
  seen.add(value);
  const result = array ? entries.map((k) => encode(fields[k]!.value, seen, depth + 1, budget)) :
    entries.sort().map((k) => [k, encode(fields[k]!.value, seen, depth + 1, budget)]);
  seen.delete(value); return [array ? "array" : "object", result];
}
/** Detach each read from mutable reader objects, preserving SDK timestamp types. */
export function captureShadowDocument(d: ShadowDocument): ShadowDocument {
  shadowCheck(typeof d.path === "string" && typeof d.id === "string" && timestamp(d.readTime), "shadow-snapshot-inconsistent");
  return Object.freeze({ path: d.path, id: d.id, data: d.data === undefined ? undefined : decode(JSON.parse(canonicalShadow(d.data)) as unknown[]),
    readTime: Object.freeze(new Timestamp(d.readTime.seconds, d.readTime.nanoseconds)) });
}
function decode(encoded: unknown[]): unknown {
  const tag = encoded[0];
  if (tag === "null") return null;
  if (tag === "string" || tag === "boolean") return encoded[1];
  if (tag === "number") return encoded[1] === "-0" ? -0 : encoded[1];
  if (tag === "timestamp") return Object.freeze(new Timestamp(encoded[1] as number, encoded[2] as number));
  const values = encoded[1] as unknown[][];
  return tag === "array" ? Object.freeze(values.map(decode)) : Object.freeze(Object.fromEntries(values.map(([k, v]) => [k, decode(v as unknown[])])));
}
/** A content hash is an integrity comparison, explicitly not a signature or trusted root. */
export function shadowDigest(value: unknown): string {
  return createHash("sha256").update(canonicalShadow(value), "utf8").digest("hex");
}
/** Closed content validation; self-consistent hashes still do not establish trust. */
function checkpointShape(value: unknown): asserts value is ShadowCheckpoint {
  canonicalShadow(value);
  shadowCheck(value !== null && typeof value === "object" && !Array.isArray(value), "shadow-checkpoint-mismatch");
  const v = value as unknown as ShadowCheckpoint;
  const keys = ["format", "authority", "trustedRoot", "uid", "environment", "walletVersion", "entitlementVersion", "paidBalance",
    "originalCoins", "allocatedCoins", "availableCoins", "counts", "evidenceDigest", "refundTraceDigest", "checkpointDigest"];
  shadowCheck(Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k)), "shadow-checkpoint-mismatch");
  shadowCheck(v.format === "nospace:shadow-audit:v1" && v.authority === "none" && v.trustedRoot === false &&
    typeof v.uid === "string" && v.uid.length > 0 && v.uid.length <= 128 && !v.uid.includes("/") &&
    ["test", "production"].includes(v.environment), "shadow-checkpoint-mismatch");
  for (const n of [v.walletVersion, v.entitlementVersion, v.paidBalance, v.originalCoins, v.allocatedCoins, v.availableCoins])
    shadowCheck(Number.isSafeInteger(n) && n >= 0, "shadow-checkpoint-mismatch");
  shadowCheck(v.counts && Object.keys(v.counts).length === SHADOW_KINDS.length && SHADOW_KINDS.every((k) =>
    Object.hasOwn(v.counts, k) && Number.isSafeInteger(v.counts[k]) && v.counts[k] >= 0), "shadow-checkpoint-mismatch");
  shadowCheck(v.entitlementVersion <= 4 && v.walletVersion === v.counts.ledger && v.counts.fundingLots === v.counts.purchases &&
    v.counts.spendAllocations === v.entitlementVersion && v.counts.entitlements === v.entitlementVersion &&
    v.counts.spendReceipts >= v.counts.spendAllocations && v.counts.ledger === v.counts.fundingLots + v.counts.spendAllocations &&
    v.availableCoins === v.paidBalance && Number.isSafeInteger(v.availableCoins + v.allocatedCoins) &&
    v.originalCoins === v.availableCoins + v.allocatedCoins, "shadow-checkpoint-mismatch");
  for (const h of [v.evidenceDigest, v.refundTraceDigest, v.checkpointDigest])
    shadowCheck(typeof h === "string" && /^[a-f0-9]{64}$/u.test(h), "shadow-checkpoint-mismatch");
  const { checkpointDigest, ...content } = v;
  shadowCheck(checkpointDigest === shadowDigest(content), "shadow-checkpoint-mismatch");
}
/** Compare validated checkpoints; no checkpoint ever authorizes spending. */
export function verifyShadowCheckpoint(expected: unknown, actual: ShadowCheckpoint): void {
  try {
    checkpointShape(expected); checkpointShape(actual);
    shadowCheck(expected.uid === actual.uid && expected.environment === actual.environment, "shadow-checkpoint-mismatch");
    if (expected.walletVersion !== actual.walletVersion) throw new ShadowAuditError("shadow-checkpoint-stale");
    shadowCheck(canonicalShadow(expected) === canonicalShadow(actual), "shadow-checkpoint-mismatch");
  } catch (error) {
    if (error instanceof ShadowAuditError && error.code === "shadow-checkpoint-stale") throw error;
    throw new ShadowAuditError("shadow-checkpoint-mismatch");
  }
}
