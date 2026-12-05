import { shadowDigest } from "./financial_audit_contracts.js";
import { encodedBytes, sameIndex } from "./funding_index_contracts.js";
import { itemKey } from "./spending_contracts.js";
import { allocateSegments, assertSegmentGeneration, generationGrants, sourceInterval } from "./fifo_segments.js";
import type { VerifiedSegmentGeneration } from "./fifo_segments.js";
import { SEGMENT_BUDGET, applySegmentReceipt, emptyChain, integer, segmentCheck, segmentIntent, validateSegmentState } from "./fifo_segment_contracts.js";
import type { SegmentReceipt, SegmentState } from "./fifo_segment_contracts.js";

export interface SegmentTraceRecord { receipt: SegmentReceipt; debit: SegmentReceipt; grant: SegmentReceipt }
export interface SegmentTracePage {
  generation: string; version: number; after: number; next: number | null; records: readonly SegmentTraceRecord[];
}
/** A page is relative to the supplied immutable state anchor; readers cannot invent completeness flags. */
export interface SegmentTraceReader { page(after: number, limit: number): Promise<SegmentTracePage> }
export interface RefundSegmentMatch { requestId: string; receiptId: string; purchaseId: string; coins: number; generation: string }
/** Read-only, full receipt-chain validation before exposing any reverse matches. No partial results escape. */
export async function traceSegmentRefund(g: VerifiedSegmentGeneration, anchor: SegmentState, purchaseId: string,
  reader: SegmentTraceReader, pageSize: number = SEGMENT_BUDGET.tracePage): Promise<readonly RefundSegmentMatch[]> {
  assertSegmentGeneration(g); validateSegmentState(anchor, anchor.scope);
  segmentCheck(anchor.generation === g.generation && anchor.total === g.total);
  segmentCheck(integer(pageSize) && pageSize > 0 && pageSize <= SEGMENT_BUDGET.tracePage, "segment-budget");
  // Detach before asynchronous pagination; the caller cannot change the required count/root mid-scan.
  const expected = { ...anchor, grants: [...anchor.grants] }; const range = sourceInterval(g, purchaseId);
  let state: SegmentState = { ...expected, cursor: 0, balance: g.total, version: 0, count: 0,
    chain: emptyChain(anchor.scope, g.generation), grants: [...generationGrants(g)] };
  const matches: RefundSegmentMatch[] = []; let bytes = 0; let after = 0;
  do {
    const page = await reader.page(after, pageSize); bytes += encodedBytes(page);
    segmentCheck(bytes <= SEGMENT_BUDGET.traceBytes, "segment-budget");
    segmentCheck(page.generation === expected.generation && page.version === expected.version && page.after === after);
    const size = Math.min(pageSize, expected.count - after);
    segmentCheck(Array.isArray(page.records) && page.records.length === size);
    const next = after + size < expected.count ? after + size : null;
    segmentCheck(page.next === next);
    for (const { receipt: r, debit, grant } of page.records) {
      segmentCheck(sameIndex(r, debit) && sameIndex(r, grant));
      const proof = allocateSegments(g, state.version, state.cursor, r.after - r.before, segmentIntent(r.scope, r.request, r.catalog));
      segmentCheck(r.proof === shadowDigest(proof)); state = applySegmentReceipt(state, r);
      segmentCheck(itemKey(r.request) === state.grants.at(-1));
      const coins = Math.max(0, Math.min(r.after, range.end) - Math.max(r.before, range.start));
      if (coins) matches.push({ requestId: r.request.requestId, receiptId: r.id, purchaseId, coins, generation: r.generation });
    }
    if (next === null) break; after = next;
  } while (true);
  segmentCheck(sameIndex(state, expected)); return Object.freeze(matches.map((m) => Object.freeze(m)));
}
