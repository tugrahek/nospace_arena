import assert from "node:assert/strict";
import { test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import { auditSegmentGeneration, allocateSegments, expandSegmentInterval, sourceInterval, verifySegmentProof } from "../src/fifo_segments.js";
import { SEGMENT_BUDGET, SegmentError } from "../src/fifo_segment_contracts.js";
import type { SegmentProof } from "../src/fifo_segment_contracts.js";
import type { ShadowReader } from "../src/financial_audit_contracts.js";
import { allocateFifo } from "../src/funding_allocator.js";
import type { FundingLot } from "../src/models.js";
import { auditFinancialSnapshot } from "../src/financial_audit.js";
import { buildFundingIndex } from "../src/funding_index.js";
const uid = "segment-owner"; const root = `wallets/${uid}`; const id = (n: number) => n.toString(16).padStart(64, "0");

/** Reachable credit-only histories: real catalog amounts, version chain, outbox and source identity. */
function history(count: number, nanos = false) {
  const data = new Map<string, unknown>(); const time = new Timestamp(1800000000, 0); const lots: FundingLot[] = [];
  for (let n = 1; n <= count; n++) {
    const purchaseId = id(n); const at = new Timestamp(1700000000 + (nanos ? 0 : n), nanos ? n : 10);
    data.set(`purchases/${purchaseId}`, { purchaseId, uid, packageName: "com.tugrahek.nospace", sku: "coins_500", quantity: 1,
      coins: 500, catalogVersion: 1, environment: "test", accountBinding: "synthetic-binding", status: "credited", verifiedAt: at });
    data.set(`${root}/ledger/purchase_credit_${purchaseId}`, { eventId: `purchase_credit_${purchaseId}`, uid,
      cause: { kind: "purchase_credit", purchaseId }, delta: 500, balanceAfter: n * 500, walletVersion: n, createdAt: at });
    const lot: FundingLot = { schemaVersion: 1, uid, purchaseId, packageName: "com.tugrahek.nospace", environment: "test", sku: "coins_500",
      catalogVersion: 1, originalCoins: 500, creditedAt: at, creditWalletVersion: n, availableCoins: 500, allocatedCoins: 0 };
    lots.push(lot); data.set(`${root}/fundingLots/${purchaseId}`, lot);
    data.set(`consumptionOutbox/${purchaseId}`, { purchaseId, uid, state: "pending", attempts: 0, nextAttemptAt: at,
      acknowledgementDeadlineAt: new Timestamp(at.seconds + 3600, at.nanoseconds) });
  }
  data.set(root, { schemaVersion: 1, uid, paidBalance: count * 500, version: count, status: "active",
    updatedAt: lots.at(-1)?.creditedAt ?? new Timestamp(1700000000, 0) });
  const doc = (path: string) => ({ path, id: path.split("/").at(-1)!, data: data.get(path), readTime: time });
  const reader: ShadowReader = { async points(paths) { return paths.map(doc); },
    async page(kind, after, limit) {
      const prefix = kind === "purchases" ? "purchases/" : `${root}/${kind}/`;
      const paths = [...data.keys()].filter((p) => p.startsWith(prefix) && (after === null || p.slice(prefix.length) > after)).sort().slice(0, limit);
      return { documents: paths.map(doc), readTime: time, cursor: paths.length === limit ? paths.at(-1)!.slice(prefix.length) : null };
    }, async refunds() { return { documents: [], cursor: null, readTime: time }; } };
  return { reader, lots, data };
}
/** Independent BigInt linear oracle: no production allocation, proof, tree or arithmetic helpers. */
function oracle(lots: readonly FundingLot[], start: bigint, amount: bigint) {
  const ordered = [...lots].sort((a, b) => a.creditedAt.seconds - b.creditedAt.seconds || a.creditedAt.nanoseconds - b.creditedAt.nanoseconds ||
    (a.purchaseId < b.purchaseId ? -1 : a.purchaseId > b.purchaseId ? 1 : 0));
  const result: { purchaseId: string; coins: number }[] = []; let skip = start; let left = amount;
  for (const lot of ordered) {
    const available = BigInt(lot.availableCoins); const ignored = skip < available ? skip : available; skip -= ignored;
    const capacity = available - ignored; const take = left < capacity ? left : capacity;
    if (take > 0n) result.push({ purchaseId: lot.purchaseId, coins: Number(take) }); left -= take;
  }
  assert.equal(skip, 0n); assert.equal(left, 0n); return result;
}
/** Decode descriptors independently from ordinal source ranges, never production tree/proof helpers. */
function decodeProof(lots: readonly FundingLot[], proof: SegmentProof) {
  const ordered = [...lots].sort((a, b) => a.creditedAt.seconds - b.creditedAt.seconds || a.creditedAt.nanoseconds - b.creditedAt.nanoseconds ||
    (a.purchaseId < b.purchaseId ? -1 : a.purchaseId > b.purchaseId ? 1 : 0));
  const prefix = [0n]; for (const l of ordered) prefix.push(prefix.at(-1)! + BigInt(l.availableCoins));
  const result = new Map<string, bigint>(); let cursor = BigInt(proof.start);
  for (const descriptor of proof.segments) {
    const start = BigInt(descriptor.start); const end = BigInt(descriptor.end); assert.equal(start, cursor); assert.ok(end > start);
    let first: number; let stop: number;
    if (descriptor.kind === "source") { first = ordered.findIndex((l) => l.purchaseId === descriptor.id); stop = first + 1; }
    else {
      const match = /^active_([0-2])_(\d{4})$/u.exec(descriptor.id); assert.ok(match);
      const span = 32 ** (Number(match[1]) + 1); first = Number(match[2]) * span; stop = Math.min(first + span, ordered.length);
      assert.equal(start, prefix[first]); assert.equal(end, prefix[stop]);
    }
    assert.ok(first >= 0 && start >= prefix[first]! && end <= prefix[stop]!);
    for (let i = first; i < stop; i++) {
      const left = start > prefix[i]! ? start : prefix[i]!; const right = end < prefix[i + 1]! ? end : prefix[i + 1]!;
      if (right > left) result.set(ordered[i]!.purchaseId, (result.get(ordered[i]!.purchaseId) ?? 0n) + right - left);
    }
    cursor = end;
  }
  assert.equal(cursor, BigInt(proof.end)); return [...result].map(([purchaseId, coins]) => ({ purchaseId, coins: Number(coins) }));
}
for (const count of [1, 31, 32, 33, 127, 128, 129, 256, 257, 1024, 2048]) {
  test(`segments independent BigInt oracle and V1 boundary: ${count}`, async (t) => {
    const { reader, lots } = history(count); const g = await auditSegmentGeneration(reader, { uid, environment: "test" });
    const total = count * 500; const cost = total - 2; const proof = allocateSegments(g, 0, 1, cost);
    verifySegmentProof(g, proof, 0, 1, cost);
    assert.deepEqual(expandSegmentInterval(g, 1, total - 1), oracle(lots, 1n, BigInt(cost)));
    assert.deepEqual(decodeProof(lots, proof), oracle(lots, 1n, BigInt(cost)));
    assert.equal(expandSegmentInterval(g, 1, total - 1).reduce((n, f) => n + BigInt(f.coins), 0n), BigInt(cost));
    if (count <= 32) assert.deepEqual(expandSegmentInterval(g, 0, total), allocateFifo(lots, total));
    else assert.throws(() => allocateFifo(lots, total));
    if (count === 2048) t.diagnostic(JSON.stringify({ scenario: "worst-case-2048", proofBytes: Buffer.byteLength(JSON.stringify(proof)),
      canonicalProofBytes: (await import("../src/funding_index_contracts.js")).encodedBytes(proof), nodes: proof.nodes.length,
      descriptors: proof.segments.length, heapUsed: process.memoryUsage().heapUsed }));
  });
}
test("segments FIFO nanoseconds and ordinal source identity survive input permutation", async () => {
  const h = history(33, true); const g = await auditSegmentGeneration(h.reader, { uid, environment: "test" });
  assert.deepEqual(expandSegmentInterval(g, 499, 16001), oracle([...h.lots].reverse(), 499n, 15502n));
  assert.deepEqual(sourceInterval(g, id(1)), { start: 0, end: 500 });
  assert.throws(() => sourceInterval(g, id(9999)), SegmentError);
});
test("segments many sequential intervals conserve one prefix without source duplication", async () => {
  const h = history(129); const g = await auditSegmentGeneration(h.reader, { uid, environment: "test" });
  let cursor = 0; const sums = new Map<string, bigint>();
  for (let n = 0; cursor < g.total; n++) {
    const cost = Math.min(g.total - cursor, (n * 7919) % 16499 + 1); const p = allocateSegments(g, n, cursor, cost);
    verifySegmentProof(g, p, n, cursor, cost);
    const actual = expandSegmentInterval(g, cursor, cursor + cost); assert.deepEqual(actual, oracle(h.lots, BigInt(cursor), BigInt(cost)));
    assert.deepEqual(decodeProof(h.lots, p), oracle(h.lots, BigInt(cursor), BigInt(cost)));
    for (const a of actual) sums.set(a.purchaseId, (sums.get(a.purchaseId) ?? 0n) + BigInt(a.coins)); cursor += cost;
  }
  assert.equal(sums.size, 129); assert.ok([...sums.values()].every((v) => v === 500n));
});
for (const fault of ["generation", "binding", "version", "start", "end", "gap", "overlap", "order", "missing-node", "hash", "extra", "budget", "nodes+1", "bytes+1", "node-bytes+1"]) {
  test(`segments reject proof ${fault}`, async () => {
    const h = history(33); const g = await auditSegmentGeneration(h.reader, { uid, environment: "test" });
    const original = allocateSegments(g, 0, 1, 16001);
    const p: SegmentProof = { ...original, nodes: [...original.nodes], segments: original.segments.map((s) => ({ ...s })) };
    if (fault === "generation") p.generation = id(99);
    if (fault === "binding") p.binding = id(99);
    if (fault === "version") p.version++;
    if (fault === "start") p.start++;
    if (fault === "end") p.end--;
    if (fault === "gap") (p.segments[0]!).start++;
    if (fault === "overlap") (p.segments[0]!).end++;
    if (fault === "order") p.segments = [...p.segments].reverse();
    if (fault === "missing-node") p.nodes = [];
    if (fault === "hash") (p.segments[0]!).hash = id(99);
    if (fault === "extra") p.segments = [...p.segments, p.segments[0]!];
    if (fault === "budget") p.segments = Array.from({ length: SEGMENT_BUDGET.segments + 1 }, () => p.segments[0]!);
    if (fault === "nodes+1") p.nodes = Array.from({ length: 6 }, () => p.nodes[0]!);
    if (fault === "bytes+1") p.segments[0]!.hash = "x".repeat(SEGMENT_BUDGET.proofBytes + 1);
    if (fault === "node-bytes+1") p.nodes = [{ ...p.nodes[0]!, lots: [{ ...p.nodes[0]!.lots[0]!, uid: "x".repeat(SEGMENT_BUDGET.documentBytes + 1) }] }];
    assert.throws(() => verifySegmentProof(g, p, 0, 1, 16001), SegmentError);
  });
}
for (const fault of ["missing-credit", "missing-lot", "duplicate", "snapshot", "refund", "corrupt", "sources+1"]) {
  test(`segments fail closed on historical evidence ${fault}`, async () => {
    const h = history(fault === "sources+1" ? 2049 : 33); const page = h.reader.page.bind(h.reader);
    if (fault === "missing-credit") h.data.delete(`${root}/ledger/purchase_credit_${id(1)}`);
    if (fault === "missing-lot") h.data.delete(`${root}/fundingLots/${id(1)}`);
    if (fault === "corrupt") h.data.set(`${root}/fundingLots/${id(1)}`, { ...h.lots[0], availableCoins: 501 });
    if (fault === "refund") h.reader.refunds = async () => ({ documents: [{ path: "refunds/bad", id: "bad", data: {}, readTime: new Timestamp(1800000000, 0) }], cursor: null, readTime: new Timestamp(1800000000, 0) });
    if (fault === "duplicate" || fault === "snapshot") h.reader.page = async (...args) => {
      const p = await page(...args); return fault === "duplicate" && p.documents.length ? { ...p, documents: [p.documents[0]!, ...p.documents] } : { ...p, readTime: new Timestamp(1800000001, 0) };
    };
    await assert.rejects(auditSegmentGeneration(h.reader, { uid, environment: "test" }), SegmentError);
  });
}
test("segments unforgeable capability and immutable proof nodes reject caller tampering", async () => {
  const h = history(33); const g = await auditSegmentGeneration(h.reader, { uid, environment: "test" });
  assert.throws(() => allocateSegments({ ...g }, 0, 0, 1), SegmentError);
  const p = allocateSegments(g, 0, 1, 16001); assert.ok(Object.isFrozen(p.nodes[0]));
  assert.throws(() => { p.nodes[0]!.available = 0; }, TypeError);
  verifySegmentProof(g, allocateSegments(g, 0, 1, 16001), 0, 1, 16001);
});
test("segments reject a self-consistent incomplete candidate against the same audited generation", async () => {
  const h = history(33); const report = await auditFinancialSnapshot(h.reader, { uid, environment: "test" });
  const candidate = buildFundingIndex({ checkpoint: report.checkpoint, readTime: report.observedReadTime, lots: h.lots });
  await auditSegmentGeneration(h.reader, { uid, environment: "test" }, candidate);
  const bad = { ...candidate, nodes: new Map(candidate.nodes) }; bad.nodes.delete("active_0_0001");
  await assert.rejects(auditSegmentGeneration(h.reader, { uid, environment: "test" }, bad), SegmentError);
  await assert.rejects(auditSegmentGeneration(h.reader, { uid, environment: "test" }, { ...candidate,
    head: { ...candidate.head, readTime: new Timestamp(1800000001, 0) } }), SegmentError);
});
test("segments reject nonintegral, overflowing, exhausted and empty allocation ranges", async () => {
  const h = history(1); const g = await auditSegmentGeneration(h.reader, { uid, environment: "test" });
  for (const [version, start, cost] of [[0, 0, 0], [0, 0, 501], [0, -1, 1], [0, 1.5, 1], [0, 1, Number.MAX_SAFE_INTEGER], [-1, 0, 1]])
    assert.throws(() => allocateSegments(g, version!, start!, cost!), SegmentError);
});
