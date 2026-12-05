import type { FundingLot } from "./models.js";
import type { FundingIndex, FundingNode, IndexSnapshot } from "./funding_index_contracts.js";
import { encodedBytes, nodeId, opaque, sameIndex, summary } from "./funding_index_contracts.js";
import { buildFundingIndex, fundingIndexDigest, verifyFundingIndex } from "./funding_index.js";
import { auditFinancialSnapshot } from "./financial_audit.js";
import { captureShadowDocument, shadowDigest } from "./financial_audit_contracts.js";
import type { ShadowCosts, ShadowReader, ShadowScope } from "./financial_audit_contracts.js";
import { compareFundingLots } from "./funding_lots.js";
import { SEGMENT_BUDGET, SegmentError, integer, segmentCheck } from "./fifo_segment_contracts.js";
import type { SegmentDescriptor, SegmentProof } from "./fifo_segment_contracts.js";

/** This opaque process-local capability carries no financial authority or root trust. */
export interface VerifiedSegmentGeneration {
  readonly generation: string; readonly uid: string; readonly environment: "test" | "production"; readonly total: number;
}
interface Verified { index: FundingIndex; lots: readonly FundingLot[]; grants: readonly string[]; costs: Readonly<ShadowCosts> }
const verified = new WeakMap<object, Verified>();
/** Audit complete historical evidence and reconstruct exactly the same pinned source set before binding. */
export async function auditSegmentGeneration(reader: ShadowReader, scope: ShadowScope,
  candidate?: FundingIndex): Promise<VerifiedSegmentGeneration> {
  const lots: FundingLot[] = [];
  const grants: string[] = []; const pinnedScope = Object.freeze({ ...scope });
  try {
    const tracked: ShadowReader = { points: (paths) => reader.points(paths), refunds: (ids) => reader.refunds(ids),
      async page(kind, after, limit) {
        const page = await reader.page(kind, after, limit);
        const documents = page.documents.map(captureShadowDocument);
        if (kind === "fundingLots") {
          segmentCheck(lots.length + documents.length <= SEGMENT_BUDGET.sources, "segment-budget");
          lots.push(...documents.map((d) => d.data as FundingLot));
        }
        if (kind === "entitlements") for (const d of documents) {
          const e = d.data as { itemKind: string; itemId: string }; grants.push(`${e.itemKind}_${e.itemId}`);
        }
        return { ...page, documents };
      } };
    const report = await auditFinancialSnapshot(tracked, pinnedScope, { pageSize: 32, maxElapsedMs: 45000 });
    const snapshot: IndexSnapshot = { checkpoint: report.checkpoint, readTime: report.observedReadTime, lots: lots.sort(compareFundingLots) };
    const index = buildFundingIndex(snapshot); verifyFundingIndex(snapshot, candidate ?? index);
    const capability = Object.freeze({ generation: fundingIndexDigest(index), uid: pinnedScope.uid,
      environment: pinnedScope.environment, total: index.active.available });
    const nodes = new Map([...index.nodes].map(([id, node]) => [id, captureShadowDocument({
      path: id, id, data: node, readTime: snapshot.readTime }).data as FundingNode]));
    verified.set(capability, { index: { ...index, nodes }, lots: Object.freeze([...snapshot.lots]),
      grants: Object.freeze(grants), costs: report.costs }); return capability;
  } catch (e) { if (e instanceof SegmentError) throw e; throw new SegmentError("segment-evidence"); }
}
export function assertSegmentGeneration(g: VerifiedSegmentGeneration): void {
  segmentCheck(g && verified.has(g), "segment-evidence");
}
export function generationGrants(g: VerifiedSegmentGeneration): readonly string[] {
  assertSegmentGeneration(g); return verified.get(g)!.grants;
}
export function generationCosts(g: VerifiedSegmentGeneration): Readonly<ShadowCosts> {
  assertSegmentGeneration(g); return verified.get(g)!.costs;
}
/** Describe a contiguous coin interval using maximal full subtrees and boundary source fragments. */
function describe(index: FundingIndex, start: number, end: number): Pick<SegmentProof, "nodes" | "segments"> {
  const nodes: FundingNode[] = []; const segments: SegmentDescriptor[] = [];
  const visit = (id: string, offset: number): void => {
    const node = index.nodes.get(id)!; const stop = offset + node.available;
    if (stop <= start || offset >= end) return;
    if (offset >= start && stop <= end) {
      segments.push({ kind: "node", id, hash: summary(node).hash, start: offset, end: stop }); return;
    }
    nodes.push(node);
    if (node.level) {
      for (const child of node.children) { visit(child.id, offset); offset += child.available; }
    } else {
      for (const lot of node.lots) {
        const next = offset + lot.availableCoins;
        if (next > start && offset < end) segments.push({ kind: "source", id: lot.purchaseId,
          hash: shadowDigest(lot), start: Math.max(offset, start), end: Math.min(next, end) });
        offset = next;
      }
    }
  };
  visit(index.active.id, 0); return { nodes, segments };
}
/** Bound all proof components, including worst-case interior descriptors and both boundary paths. */
export function checkSegmentProofBudget(proof: SegmentProof): number {
  segmentCheck(Array.isArray(proof.nodes) && Array.isArray(proof.segments), "segment-invalid");
  segmentCheck(proof.nodes.length <= SEGMENT_BUDGET.proofNodes && proof.segments.length <= SEGMENT_BUDGET.segments, "segment-budget");
  segmentCheck(new Set(proof.nodes.map((n) => nodeId(n.kind, n.level, n.position))).size === proof.nodes.length);
  for (const node of proof.nodes) segmentCheck(encodedBytes(node) <= SEGMENT_BUDGET.documentBytes, "segment-budget");
  const bytes = encodedBytes(proof); segmentCheck(bytes <= SEGMENT_BUDGET.proofBytes, "segment-budget"); return bytes;
}
/** A full verified generation is required: proof hashes alone never prove completeness or trust. */
export function allocateSegments(g: VerifiedSegmentGeneration, version: number, start: number, cost: number,
  binding: string = shadowDigest(["nospace:segments:pure-interval:v1"])): SegmentProof {
  assertSegmentGeneration(g);
  segmentCheck(integer(version) && integer(start) && integer(cost) && cost > 0 && Number.isSafeInteger(start + cost) &&
    start + cost <= g.total && opaque(binding), "segment-invalid");
  const result: SegmentProof = { format: 1, generation: g.generation, binding, version, start, end: start + cost,
    ...describe(verified.get(g)!.index, start, start + cost) };
  checkSegmentProofBudget(result); return result;
}
/** Exact canonical reconstruction rejects gaps, overlap, extra nodes, wrong ordering and generation substitution. */
export function verifySegmentProof(g: VerifiedSegmentGeneration, proof: SegmentProof, version: number, start: number, cost: number,
  binding: string = shadowDigest(["nospace:segments:pure-interval:v1"])): void {
  try {
    checkSegmentProofBudget(proof);
    segmentCheck(sameIndex(proof, allocateSegments(g, version, start, cost, binding)), "segment-evidence");
  } catch (e) { if (e instanceof SegmentError) throw e; throw new SegmentError("segment-evidence"); }
}
/** Reverse mapping includes exhausted sources (empty intervals) and preserves original purchase identity. */
export function sourceInterval(g: VerifiedSegmentGeneration, purchaseId: string): { start: number; end: number } {
  assertSegmentGeneration(g); let offset = 0;
  for (const lot of verified.get(g)!.lots) {
    if (lot.purchaseId === purchaseId) return { start: offset, end: offset + lot.availableCoins };
    offset += lot.availableCoins;
  }
  throw new SegmentError("segment-evidence");
}
/** Materialize only for diagnostics/oracles; financial dispatch never uses a fabricated V1 funding array. */
export function expandSegmentInterval(g: VerifiedSegmentGeneration, start: number, end: number): readonly { purchaseId: string; coins: number }[] {
  assertSegmentGeneration(g); segmentCheck(integer(start) && integer(end) && start < end && end <= g.total);
  let offset = 0; const result: { purchaseId: string; coins: number }[] = [];
  for (const lot of verified.get(g)!.lots) {
    const next = offset + lot.availableCoins; const coins = Math.max(0, Math.min(next, end) - Math.max(offset, start));
    if (coins) result.push({ purchaseId: lot.purchaseId, coins }); offset = next;
  }
  return result;
}
