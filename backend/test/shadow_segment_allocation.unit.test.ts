import assert from "node:assert/strict";
import { test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import { auditSegmentGeneration, allocateSegments } from "../src/fifo_segments.js";
import { applySegmentReceipt, emptyChain, receiptId, SegmentError, segmentIntent, validateSegmentState } from "../src/fifo_segment_contracts.js";
import type { SegmentReceipt, SegmentState } from "../src/fifo_segment_contracts.js";
import { traceSegmentRefund } from "../src/fifo_segment_trace.js";
import type { SegmentTracePage } from "../src/fifo_segment_trace.js";
import { shadowDigest } from "../src/financial_audit_contracts.js";
import type { ShadowReader } from "../src/financial_audit_contracts.js";
import { catalogDigest } from "../src/unlock_catalog.js";
import { fixtureCatalog } from "./paid_unlock_fixtures.js";

const id = (n: number) => n.toString(16).padStart(64, "0");
/** Four credited sources, four distinct permitted items; no impossible repeat entitlements. */
async function fixture() {
  const uid = "trace-owner"; const root = `wallets/${uid}`; const time = new Timestamp(1800000000, 0); const data = new Map<string, unknown>();
  for (let n = 1; n <= 4; n++) {
    const at = new Timestamp(1700000000 + n, 0); const purchaseId = id(n);
    data.set(`purchases/${purchaseId}`, { purchaseId, uid, packageName: "com.tugrahek.nospace", sku: "coins_500", quantity: 1, coins: 500,
      catalogVersion: 1, environment: "test", accountBinding: "synthetic-binding", status: "credited", verifiedAt: at });
    data.set(`${root}/fundingLots/${purchaseId}`, { schemaVersion: 1, uid, purchaseId, packageName: "com.tugrahek.nospace", sku: "coins_500",
      environment: "test", catalogVersion: 1, originalCoins: 500, availableCoins: 500, allocatedCoins: 0, creditWalletVersion: n, creditedAt: at });
    data.set(`${root}/ledger/purchase_credit_${purchaseId}`, { eventId: `purchase_credit_${purchaseId}`, uid, cause: { kind: "purchase_credit", purchaseId },
      delta: 500, balanceAfter: n * 500, walletVersion: n, createdAt: at });
    data.set(`consumptionOutbox/${purchaseId}`, { purchaseId, uid, state: "pending", attempts: 0, nextAttemptAt: at,
      acknowledgementDeadlineAt: new Timestamp(at.seconds + 3600, 0) });
  }
  data.set(root, { schemaVersion: 1, uid, paidBalance: 2000, version: 4, status: "active", updatedAt: new Timestamp(1700000004, 0) });
  const doc = (p: string) => ({ path: p, id: p.split("/").at(-1)!, data: data.get(p), readTime: time });
  const reader: ShadowReader = { async points(paths) { return paths.map(doc); }, async page(kind, after, limit) {
    const prefix = kind === "purchases" ? "purchases/" : `${root}/${kind}/`;
    const paths = [...data.keys()].filter((p) => p.startsWith(prefix) && (after === null || p.slice(prefix.length) > after)).sort().slice(0, limit);
    return { documents: paths.map(doc), cursor: paths.length === limit ? paths.at(-1)!.slice(prefix.length) : null, readTime: time };
  }, async refunds() { return { documents: [], cursor: null, readTime: time }; } };
  const g = await auditSegmentGeneration(reader, { uid, environment: "test" }); const scope = id(99);
  const catalog = { ...fixtureCatalog(), entries: fixtureCatalog().entries.map((e) => ({ ...e, paidCoins: 400 })) };
  let state: SegmentState = { format: 1, scope, generation: g.generation, total: 2000, cursor: 0, balance: 2000, version: 0, count: 0,
    chain: emptyChain(scope, g.generation), catalog: catalogDigest(catalog), grants: [], authority: "none", trustedRoot: false, freshness: "unclaimed" };
  const initial = state; const receipts: SegmentReceipt[] = [];
  const items = ["drag", "halt", "ember", "frost"] as const;
  for (const [n, itemId] of items.entries()) {
    const request = { requestId: id(n + 10), itemId, itemKind: n < 2 ? "character" as const : "arena" as const, catalogVersion: 1 };
    const proof = allocateSegments(g, n, n * 400, 400, segmentIntent(scope, request, catalogDigest(catalog)));
    const r: SegmentReceipt = { format: 1, scope, generation: g.generation, id: receiptId(scope, request.requestId), request, catalog: catalogDigest(catalog), catalogContent: catalog,
      sequence: n + 1, before: n * 400, after: (n + 1) * 400, balance: 2000 - (n + 1) * 400, previous: state.chain, proof: shadowDigest(proof),
      authority: "none", trustedRoot: false, freshness: "unclaimed" };
    receipts.push(r); state = applySegmentReceipt(state, r);
  }
  const page = async (after: number, limit: number): Promise<SegmentTracePage> => ({ generation: g.generation, version: state.version, after,
    next: after + limit < state.count ? after + limit : null,
    records: receipts.slice(after, after + limit).map((r) => ({ receipt: r, debit: r, grant: r })) });
  return { g, state, initial, receipts, page };
}
test("shadow trace complete version-bound pagination preserves exact reverse source coins", async () => {
  const f = await fixture();
  const matches = await traceSegmentRefund(f.g, f.state, id(2), { page: f.page }, 1);
  assert.deepEqual(matches.map((m) => m.coins), [300, 200]); assert.equal(matches.reduce((s, m) => s + m.coins, 0), 500);
  assert.ok(matches.every((m) => m.generation === f.g.generation && m.purchaseId === id(2)));
});
for (const fault of ["missing", "duplicate", "reorder", "stale-version", "generation", "early-end", "loop", "debit", "grant", "proof", "chain", "price", "extra"]) {
  test(`shadow trace rejects incomplete or corrupted pagination: ${fault}`, async () => {
    const f = await fixture();
    await assert.rejects(traceSegmentRefund(f.g, f.state, id(2), { page: async (after, limit) => {
      const p = await f.page(after, limit);
      if (fault === "missing") p.records = [];
      if (fault === "duplicate") p.records = [p.records[0]!, p.records[0]!];
      if (fault === "reorder") p.records = [...p.records].reverse();
      if (fault === "stale-version") p.version--;
      if (fault === "generation") p.generation = id(77);
      if (fault === "early-end") p.next = null;
      if (fault === "loop") p.next = after;
      if (fault === "debit") p.records = p.records.map((r) => ({ ...r, debit: { ...r.debit, balance: 999 } }));
      if (fault === "grant") p.records = p.records.map((r) => ({ ...r, grant: { ...r.grant, proof: id(88) } }));
      if (["proof", "chain", "price"].includes(fault)) p.records = p.records.map((v) => {
        const r = { ...v.receipt }; if (fault === "proof") r.proof = id(88); if (fault === "chain") r.previous = id(88); if (fault === "price") r.after++;
        return { receipt: r, debit: r, grant: r };
      });
      if (fault === "extra") p.records = [...p.records, p.records[0]!]; return p;
    } }, 2), SegmentError);
  });
}
for (const fault of ["negative", "fraction", "overflow", "balance", "counter", "duplicate-grant", "authority", "trust", "freshness"]) {
  test(`shadow state fails closed on ${fault}`, async () => {
    const { state } = await fixture(); const s = { ...state };
    if (fault === "negative") s.cursor = -1;
    if (fault === "fraction") s.cursor = 0.5;
    if (fault === "overflow") s.total = Number.MAX_SAFE_INTEGER + 1;
    if (fault === "balance") s.balance++;
    if (fault === "counter") s.version--;
    if (fault === "duplicate-grant") s.grants = ["character_drag", "character_drag"];
    if (fault === "authority") (s as unknown as { authority: string }).authority = "financial";
    if (fault === "trust") (s as unknown as { trustedRoot: boolean }).trustedRoot = true;
    if (fault === "freshness") (s as unknown as { freshness: string }).freshness = "current";
    assert.throws(() => validateSegmentState(s, s.scope), SegmentError);
  });
}
test("shadow receipt transition rejects replay, generation substitution and source double debit", async () => {
  const f = await fixture(); assert.throws(() => applySegmentReceipt(f.state, f.receipts[0]!), SegmentError);
  assert.throws(() => applySegmentReceipt(f.initial, { ...f.receipts[0]!, generation: id(77) }), SegmentError);
  assert.throws(() => applySegmentReceipt(f.initial, { ...f.receipts[0]!, before: 1 }), SegmentError);
});
