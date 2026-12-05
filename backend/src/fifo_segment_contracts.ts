import { canonicalShadow, shadowDigest } from "./financial_audit_contracts.js";
import { encodedBytes, opaque } from "./funding_index_contracts.js";
import type { FundingNode } from "./funding_index_contracts.js";
import { itemKey, unlockRequest } from "./spending_contracts.js";
import type { UnlockRequest } from "./spending_contracts.js";
import { catalogDigest, validateUnlockCatalog } from "./unlock_catalog.js";
import type { UnlockCatalog } from "./unlock_catalog.js";

export const SEGMENT_BUDGET = Object.freeze({ sources: 2048, segments: 128, proofNodes: 5,
  proofBytes: 196608, documentBytes: 32768, requestBytes: 1048576,
  transactionReads: 12, transactionWrites: 4, receipts: 128, tracePage: 32, traceBytes: 1048576 });
export type SegmentFailure = "segment-invalid" | "segment-budget" | "segment-conflict" | "segment-evidence" | "segment-unavailable";
/** Sanitized fixed errors; provider errors and historical input never escape. */
export class SegmentError extends Error {
  constructor(readonly code: SegmentFailure) { super(code); this.name = "SegmentError"; }
}
export function segmentCheck(ok: unknown, code: SegmentFailure = "segment-evidence"): asserts ok {
  if (!ok) throw new SegmentError(code);
}
export function integer(n: unknown): n is number { return typeof n === "number" && Number.isSafeInteger(n) && n >= 0; }
export function closed(v: unknown, keys: readonly string[]): void {
  try { canonicalShadow(v); } catch { throw new SegmentError("segment-evidence"); }
  segmentCheck(v !== null && typeof v === "object" && !Array.isArray(v));
  segmentCheck(Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k)));
}
export interface SegmentDescriptor { kind: "node" | "source"; id: string; hash: string; start: number; end: number }
export interface SegmentProof {
  format: 1; generation: string; binding: string; version: number; start: number; end: number;
  nodes: readonly FundingNode[]; segments: readonly SegmentDescriptor[];
}
/** A scope owns one generation permanently in this foundation. No implicit rebasing exists. */
export interface SegmentState {
  format: 1; scope: string; generation: string; total: number; cursor: number; balance: number;
  version: number; count: number; chain: string; catalog: string; grants: readonly string[];
  authority: "none"; trustedRoot: false; freshness: "unclaimed";
}
export interface SegmentReceipt {
  format: 1; scope: string; generation: string; id: string; request: UnlockRequest;
  catalog: string; catalogContent: UnlockCatalog; sequence: number; before: number; after: number; balance: number;
  previous: string; proof: string; authority: "none"; trustedRoot: false; freshness: "unclaimed";
}
export const emptyChain = (scope: string, generation: string): string => shadowDigest(["nospace:segments:empty:v1", scope, generation]);
export const receiptHash = (r: SegmentReceipt): string => shadowDigest(["nospace:segments:receipt:v1", r]);
export const receiptId = (scope: string, requestId: string): string => shadowDigest(["nospace:segments:request:v1", scope, requestId]);
export const segmentIntent = (scope: string, request: UnlockRequest, catalog: string): string =>
  shadowDigest(["nospace:segments:intent:v1", scope, request, catalog]);
export const sequenceId = (n: number): string => String(n).padStart(3, "0");
export function documentBudget(v: unknown): number {
  const bytes = encodedBytes(v); segmentCheck(bytes <= SEGMENT_BUDGET.documentBytes, "segment-budget"); return bytes;
}
/** Closed durable state rejects malformed counters instead of repairing them. */
export function validateSegmentState(s: SegmentState, scope: string): void {
  closed(s, ["format", "scope", "generation", "total", "cursor", "balance", "version", "count", "chain", "catalog", "grants", "authority", "trustedRoot", "freshness"]);
  segmentCheck(s.format === 1 && s.scope === scope && opaque(s.generation) && opaque(s.chain) && opaque(s.catalog));
  segmentCheck([s.total, s.cursor, s.balance, s.version, s.count].every(integer));
  segmentCheck(s.cursor <= s.total && s.balance === s.total - s.cursor && s.version === s.count && s.count <= SEGMENT_BUDGET.receipts);
  segmentCheck(Array.isArray(s.grants) && s.grants.length <= 4 && new Set(s.grants).size === s.grants.length);
  segmentCheck(s.count <= s.grants.length);
  segmentCheck(s.grants.every((g) => ["character_drag", "character_halt", "arena_ember", "arena_frost"].includes(g)));
  segmentCheck(s.authority === "none" && s.trustedRoot === false && s.freshness === "unclaimed"); documentBudget(s);
}
/** All receipts represent positive, atomic shadow purchases; failures never create receipts. */
export function validateSegmentReceipt(r: SegmentReceipt, scope: string): void {
  closed(r, ["format", "scope", "generation", "id", "request", "catalog", "catalogContent", "sequence", "before", "after", "balance", "previous", "proof", "authority", "trustedRoot", "freshness"]);
  const request = unlockRequest(r.request);
  segmentCheck(r.format === 1 && r.scope === scope && opaque(r.generation) && r.id === receiptId(scope, request.requestId));
  segmentCheck([r.catalog, r.previous, r.proof].every(opaque) && [r.sequence, r.before, r.after, r.balance].every(integer));
  segmentCheck(r.sequence > 0 && r.sequence <= SEGMENT_BUDGET.receipts && r.after > r.before);
  validateUnlockCatalog(r.catalogContent);
  const entry = r.catalogContent.entries.find((e) => e.itemKind === request.itemKind && e.itemId === request.itemId && e.enabled);
  segmentCheck(r.catalog === catalogDigest(r.catalogContent) && request.catalogVersion === r.catalogContent.version &&
    entry && entry.paidCoins === r.after - r.before);
  segmentCheck(r.authority === "none" && r.trustedRoot === false && r.freshness === "unclaimed"); documentBudget(r);
}
/** Validate the shadow transition before any SDK writes are staged. */
export function applySegmentReceipt(s: SegmentState, r: SegmentReceipt): SegmentState {
  validateSegmentState(s, r.scope); validateSegmentReceipt(r, s.scope);
  segmentCheck(r.generation === s.generation && r.catalog === s.catalog && r.sequence === s.count + 1 && r.before === s.cursor && r.after <= s.total &&
    r.balance === s.total - r.after && r.previous === s.chain && !s.grants.includes(itemKey(r.request)), "segment-conflict");
  const result: SegmentState = { ...s, cursor: r.after, balance: r.balance, version: s.version + 1,
    count: r.sequence, chain: receiptHash(r), grants: [...s.grants, itemKey(r.request)] };
  validateSegmentState(result, s.scope); return result;
}
