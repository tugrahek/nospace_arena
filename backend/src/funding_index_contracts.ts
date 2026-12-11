import { FENCE_LIMIT, fenceObservation } from "./financial_fence_contracts.js";
import type { FenceObservation } from "./financial_fence_contracts.js";
import { createHash } from "node:crypto";
import type { Timestamp } from "firebase-admin/firestore";
import type { FundingLot } from "./models.js";
import type { ShadowCheckpoint, ShadowDocument } from "./financial_audit_contracts.js";
import { canonicalShadow, shadowDigest, verifyShadowCheckpoint } from "./financial_audit_contracts.js";
import { fundingTotals, validateFundingLot, compareFundingLots } from "./funding_lots.js";
import { timestamp } from "./spending_contracts.js";

export const INDEX_BUDGET = Object.freeze({ page: 32, sources: 2048, reads: 50000, writes: 4096,
  documents: 512, documentBytes: 32768, requestBytes: 1048576, bytes: 33554432,
  captureMs: 45000, jobMs: 900000, leaseMs: 30000, transactionReads: 64, transactionWrites: 4 });
export type IndexFailure = "shadow-index-invalid" | "shadow-index-conflict" | "shadow-index-stale" |
  "shadow-index-fenced" | "shadow-index-budget" | "shadow-index-expired" | "shadow-index-emulator-only" | "shadow-index-unavailable";
/** Fixed codes only; no SDK cause, historical contents, UID or configuration reflection. */
export class FundingIndexError extends Error {
  constructor(readonly code: IndexFailure) { super(code); this.name = "FundingIndexError"; }
}
export function indexCheck(ok: unknown, code: IndexFailure = "shadow-index-invalid"): asserts ok {
  if (!ok) throw new FundingIndexError(code);
}
export interface IndexSnapshot {
  readonly checkpoint: ShadowCheckpoint; readonly readTime: Timestamp; readonly lots: readonly FundingLot[];
}
export interface SnapshotHead { checkpoint: ShadowCheckpoint; readTime: Timestamp; lotsDigest: string }
export type IndexKind = "sources" | "active";
export interface NodeSummary {
  id: string; hash: string; count: number; available: number; allocated: number; original: number;
  first: string | null; last: string | null;
}
export type NodeReference = Pick<NodeSummary, "id" | "hash">;
export interface FundingNode {
  format: 1; kind: IndexKind; level: number; position: number; count: number;
  available: number; allocated: number; original: number; first: string | null; last: string | null;
  lots: readonly FundingLot[]; children: readonly NodeSummary[];
}
export interface FundingIndex { head: SnapshotHead; sources: NodeSummary; active: NodeSummary; nodes: ReadonlyMap<string, FundingNode> }
export interface MembershipProof { kind: IndexKind; leaf: FundingNode; parents: readonly FundingNode[] }
export type MigrationPhase = "CAPTURING" | "SEALED" | "VERIFIED" | "PUBLISHED" | "QUARANTINED";
export interface MigrationLease { readonly id: string; readonly owner: string; readonly epoch: number }
export interface PublishedIndex {
  format?: 2; financial?: Readonly<FenceObservation>; seal?: string; parent?: string | null;
  id: string; sequence: number; readTime: Timestamp; root: string; authority: "none"; trustedRoot: false; freshness: "unclaimed";
}
export interface MigrationControl {
  format: 1; scope: string; epoch: number; sequence: number; jobId: string; owner: string; until: number;
  published: PublishedIndex | null;
}
/** Writer observation of a successful seal acknowledgement, never an authority/trusted-root claim. */
export interface CaptureSeal {
  token: string; epoch: number; owner: string;
  confirmation: { startedAt: number; observedAt: number; elapsedMs: number; root: string; digest: string } | null;
}
export interface MigrationJob {
  financial?: Readonly<FenceObservation>; parent?: string | null;
  format: 1 | 2; scope: string; id: string; sequence: number; epoch: number; owner: string; started: number;
  phase: MigrationPhase; reads: number; writes: number; bytes: number; documents: number;
  readTime: Timestamp | null; head: SnapshotHead | null; plan: readonly NodeReference[];
  sources: NodeSummary | null; active: NodeSummary | null;
  authority: "none"; trustedRoot: false; freshness: "unclaimed";
  reservation: { token: string; bytes: number } | null;
  capture: CaptureSeal | null;
}
export interface InputSettlement { token: string; refund: number }
export const opaque = (id: unknown): id is string => typeof id === "string" && /^[a-f0-9]{64}$/u.test(id);
export const encodedBytes = (value: unknown): number => Buffer.byteLength(canonicalShadow(value));
export const sameIndex = (a: unknown, b: unknown): boolean => canonicalShadow(a) === canonicalShadow(b);
export const lotKey = (lot: FundingLot): string => `${String(lot.creditedAt.seconds + 62135596800).padStart(12, "0")}:${String(lot.creditedAt.nanoseconds).padStart(9, "0")}:${lot.purchaseId}`;
export const nodeId = (kind: IndexKind, level: number, position: number): string => `${kind}_${level}_${String(position).padStart(4, "0")}`;
export const nodeHash = (node: FundingNode): string => shadowDigest(["nospace:shadow-funding-node:v1", node]);
/** Stream individual canonical records so the existing per-value node bound is never lifted. */
export function lotsDigest(lots: readonly FundingLot[]): string {
  const hash = createHash("sha256").update("nospace:shadow-funding-sources:v1\n");
  for (const lot of lots) hash.update(canonicalShadow(lot) + "\n");
  return hash.digest("hex");
}
/** Completeness is relative to this full audited snapshot, never an untrusted root alone. */
export function validateIndexSnapshot(snapshot: IndexSnapshot): SnapshotHead {
  indexCheck(timestamp(snapshot.readTime));
  verifyShadowCheckpoint(snapshot.checkpoint, snapshot.checkpoint);
  indexCheck(snapshot.lots.length <= INDEX_BUDGET.sources, "shadow-index-budget");
  indexCheck(snapshot.lots.length === snapshot.checkpoint.counts.fundingLots);
  const ids = new Set<string>(); let previous: FundingLot | undefined;
  for (const lot of snapshot.lots) {
    validateFundingLot(lot); indexCheck(lot.uid === snapshot.checkpoint.uid && lot.environment === snapshot.checkpoint.environment);
    indexCheck(!ids.has(lot.purchaseId) && (!previous || compareFundingLots(previous, lot) < 0));
    ids.add(lot.purchaseId); previous = lot;
  }
  const totals = fundingTotals(snapshot.lots, snapshot.checkpoint.paidBalance);
  for (const key of ["originalCoins", "availableCoins", "allocatedCoins"] as const) indexCheck(totals[key] === snapshot.checkpoint[key]);
  return Object.freeze({ checkpoint: snapshot.checkpoint, readTime: snapshot.readTime, lotsDigest: lotsDigest(snapshot.lots) });
}
/** Domain and scope bind every published root to the exact observation and both trees. */
export function indexRoot(head: SnapshotHead, sources: NodeSummary, active: NodeSummary): string {
  return shadowDigest(["nospace:shadow-funding-index:v1", head, sources, active]);
}
export function summary(node: FundingNode): NodeSummary {
  return { id: nodeId(node.kind, node.level, node.position), hash: nodeHash(node), count: node.count,
    available: node.available, allocated: node.allocated, original: node.original, first: node.first, last: node.last };
}
/** Missing documents are represented separately; records retain their original purchase IDs. */
export function sourceLots(documents: readonly ShadowDocument[]): readonly FundingLot[] {
  return Object.freeze(documents.map((d) => {
    validateFundingLot(d.data); indexCheck(d.id === d.data.purchaseId); return d.data;
  }).sort(compareFundingLots));
}

/** Six foundation documents, each bounded by the existing foundation cap. Conservative charge, not wire billing. */
export const MIGRATION_FENCE_READS = 6;
export const MIGRATION_FENCE_BYTES = MIGRATION_FENCE_READS * FENCE_LIMIT.documentBytes;
/** Closed validated evidence; a registered installed capability is still required at every service entry. */
export function migrationFinancial(j: MigrationJob): Readonly<FenceObservation> {
  indexCheck(j.format === 2 && (j.parent === null || opaque(j.parent)), "shadow-index-stale");
  const c = fenceObservation(j.financial); indexCheck(c.policy && c.scope);
  indexCheck(c.policy.control.mode === "v1" && c.scope.control.mode === "v1"); return c;
}
/** Fixed-size parent commitment never recursively embeds previous generations. */
export const publicationIdentity = (p: PublishedIndex | null): string | null => p === null ? null : shadowDigest(["nospace:shadow-publication:v2", p]);
/** Identity of the exact externally validated candidate; mutable work counters/lease renewal are excluded. */
export function migrationCandidate(j: MigrationJob): string {
  migrationFinancial(j);
  return shadowDigest(["nospace:shadow-candidate:v2", j.scope, j.id, j.sequence, j.readTime,
    j.head, j.sources, j.active, j.plan, j.capture, j.financial, j.parent]);
}
