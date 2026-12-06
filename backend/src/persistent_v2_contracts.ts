import { createHash } from "node:crypto";
import { canonicalShadow } from "./financial_audit_contracts.js";
import { catalogDigest, validateUnlockCatalog } from "./unlock_catalog.js";
import type { UnlockCatalog } from "./unlock_catalog.js";
import { unlockRequest } from "./spending_contracts.js";
import type { UnlockRequest, UnlockOutcome } from "./spending_contracts.js";

export const V2_LIMIT = Object.freeze({ sources: 1_000_000, transitions: 1_000_000, width: 32, height: 5,
  reads: 96, writes: 48, documentBytes: 16384, proofBytes: 262144, descriptors: 320,
  requestBytes: 1048576, tracePage: 4, memoryBytes: 2147483648 });
export const V2_CLAIMS = Object.freeze({ authority: "none", trustedRoot: false, cutoverEligible: false } as const);
export class V2Error extends Error {
  constructor(readonly code: "invalid" | "corrupt" | "conflict" | "budget" | "unavailable" = "corrupt") {
    super(`persistent-v2-${code}`); this.name = "V2Error";
  }
}
export function insist(ok: unknown, code: V2Error["code"] = "corrupt"): asserts ok { if (!ok) throw new V2Error(code); }
export const safe = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
export const opaque = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{64}$/u.test(s);
export function encode(v: unknown): string { try { return canonicalShadow(v); } catch { throw new V2Error("invalid"); } }
export const bytes = (v: unknown): number => Buffer.byteLength(encode(v));
export const digest = (v: unknown): string => createHash("sha256").update("nospace:persistent-shadow:v2\n" + encode(v)).digest("hex");
export const equal = (a: unknown, b: unknown): boolean => encode(a) === encode(b);
/** Validate before cloning; accessors/prototypes/sparse arrays must not reach transaction callbacks. */
export function detach<T>(v: T): T { encode(v); return structuredClone(v); }
export function exact(v: unknown, keys: string): asserts v is Record<string, unknown> {
  encode(v); insist(v !== null && typeof v === "object" && !Array.isArray(v));
  const names = keys.split(" "); insist(Object.keys(v).length === names.length && names.every((k) => Object.hasOwn(v, k)));
}
export function sum(a: number, b: number): number { const n = a + b; insist(safe(n), "budget"); return n; }
export function document(v: unknown): void { insist(bytes(v) <= V2_LIMIT.documentBytes, "budget"); }
export interface Source {
  purchaseId: string; seconds: number; nanos: number; original: number; available: number;
  creditVersion: number; catalogVersion: number;
}
export function sourceKey(s: Source): string {
  return `${String(s.seconds + 62135596800).padStart(12, "0")}:${String(s.nanos).padStart(9, "0")}:${s.purchaseId}`;
}
export function validateSource(s: Source): void {
  exact(s, "purchaseId seconds nanos original available creditVersion catalogVersion");
  insist(opaque(s.purchaseId) && Number.isSafeInteger(s.seconds) && s.seconds >= -62135596800 && s.seconds <= 253402300799 &&
    safe(s.nanos) && s.nanos < 1_000_000_000 && safe(s.original) && s.original > 0 && safe(s.available) && s.available <= s.original &&
    safe(s.creditVersion) && s.creditVersion > 0 && safe(s.catalogVersion) && s.catalogVersion > 0);
}
export interface Ref { id: string; height: number; count: number; original: number; available: number; high: string; dead: boolean }
export interface Node { format: 2; height: number; lots: Source[]; children: Ref[] }
export interface Pin { sequence: number; hash: string }
export interface Head {
  format: 2; scope: string; epoch: number; sequence: number; root: Ref | null; walletVersion: number;
  entitlementVersion: number; receipts: number; chain: string; catalog: UnlockCatalog;
  authority: "none"; trustedRoot: false; cutoverEligible: false;
}
export type Command = { kind: "credit"; source: Source } | { kind: "spend"; request: UnlockRequest } | { kind: "handover"; id: string };
export interface Receipt {
  format: 2; scope: string; id: string; command: Command; sequence: number; epoch: number; outcome: UnlockOutcome | "credited" | "handed-over";
  debit: number; credit: number; balanceAfter: number; walletVersion: number; entitlementVersion: number;
  beforeRoot: Ref | null; afterRoot: Ref | null; previous: string; before: Pin; catalog: string;
  authority: "none"; trustedRoot: false; cutoverEligible: false;
}
export interface Costs { reads: number; writes: number; readBytes: number; writeBytes: number; proofBytes: number; descriptors: number }
export const newCosts = (): Costs => ({ reads: 0, writes: 0, readBytes: 0, writeBytes: 0, proofBytes: 0, descriptors: 0 });
export const pin = (h: Head): Pin => ({ sequence: h.sequence, hash: digest(h) });
export const sequenceKey = (n: number): string => String(n).padStart(16, "0");
export function commandId(scope: string, c: Command): string {
  return digest([scope, c.kind, c.kind === "credit" ? c.source.purchaseId : c.kind === "spend" ? c.request.requestId : c.id]);
}
export function validateCommand(c: Command): void {
  insist(c && typeof c === "object", "invalid");
  if (c.kind === "credit") { exact(c, "kind source"); validateSource(c.source); insist(c.source.available === c.source.original); }
  else if (c.kind === "spend") { exact(c, "kind request"); unlockRequest(c.request); }
  else { exact(c, "kind id"); insist(c.kind === "handover" && opaque(c.id)); }
}
export function validateRef(r: Ref): void {
  exact(r, "id height count original available high dead");
  insist(opaque(r.id) && safe(r.height) && r.height > 0 && r.height <= V2_LIMIT.height &&
    safe(r.count) && r.count > 0 && r.count <= V2_LIMIT.sources && safe(r.original) && safe(r.available) &&
    r.available <= r.original && typeof r.high === "string" && /^\d{12}:\d{9}:[a-f0-9]{64}$/u.test(r.high) &&
    typeof r.dead === "boolean" && (!r.dead || r.available === 0));
}
export function validateHead(h: Head, scope: string): void {
  exact(h, "format scope epoch sequence root walletVersion entitlementVersion receipts chain catalog authority trustedRoot cutoverEligible");
  insist(h.format === 2 && h.scope === scope && opaque(scope) && opaque(h.chain) &&
    [h.epoch, h.sequence, h.walletVersion, h.entitlementVersion, h.receipts].every(safe) &&
    h.sequence <= V2_LIMIT.transitions && h.epoch <= h.sequence && h.walletVersion <= h.sequence &&
    h.entitlementVersion <= 4 && h.entitlementVersion <= h.walletVersion && h.receipts === h.sequence &&
    h.authority === "none" && h.trustedRoot === false && h.cutoverEligible === false);
  if (h.root !== null) validateRef(h.root);
  validateUnlockCatalog(h.catalog); document(h);
}
export function validateReceipt(r: Receipt, scope: string): void {
  exact(r, "format scope id command sequence epoch outcome debit credit balanceAfter walletVersion entitlementVersion beforeRoot afterRoot previous before catalog authority trustedRoot cutoverEligible");
  validateCommand(r.command); exact(r.before, "sequence hash");
  insist(r.format === 2 && r.scope === scope && r.id === commandId(scope, r.command) && opaque(r.previous) && opaque(r.catalog) &&
    [r.sequence, r.epoch, r.debit, r.credit, r.balanceAfter, r.walletVersion, r.entitlementVersion, r.before.sequence].every(safe) &&
    r.sequence > 0 && r.sequence <= V2_LIMIT.transitions && r.before.sequence + 1 === r.sequence && opaque(r.before.hash) &&
    r.authority === "none" && r.trustedRoot === false && r.cutoverEligible === false);
  if (r.beforeRoot) validateRef(r.beforeRoot); if (r.afterRoot) validateRef(r.afterRoot);
  insist(r.balanceAfter === (r.afterRoot?.available ?? 0) && r.entitlementVersion <= 4);
  document(r);
}
/** Documentary mapping stays separate: importing a model cannot discharge a cutover obligation. */
export const modelCatalogHash = (h: Head): string => catalogDigest(h.catalog);
