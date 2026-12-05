import assert from "node:assert/strict";
import { test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import { auditFinancialSnapshot } from "../src/financial_audit.js";
import { buildFundingIndex, fundingIndexDigest, fundingMembershipProof, verifyFundingIndex, verifyFundingMembership } from "../src/funding_index.js";
import { FundingIndexError, INDEX_BUDGET, nodeHash } from "../src/funding_index_contracts.js";
import type { FundingIndex, IndexSnapshot, FundingNode } from "../src/funding_index_contracts.js";
import type { ShadowDocument, ShadowReader } from "../src/financial_audit_contracts.js";
import { shadowDigest } from "../src/financial_audit_contracts.js";

const uid = "index-owner"; const root = `wallets/${uid}`; const opaque = (n: number) => n.toString(16).padStart(64, "0");
const isIndexError = (e: unknown) => e instanceof FundingIndexError;
/** Independent reachable credit-only history. No financial validator/allocator constructs these records. */
async function snapshot(count: number): Promise<IndexSnapshot> {
  const data = new Map<string, unknown>(); const time = new Timestamp(1800000000, 1000);
  for (let n = 1; n <= count; n++) {
    const id = opaque(n); const at = new Timestamp(1700000000 + n, (n % 2) * 1000);
    data.set(`purchases/${id}`, { purchaseId: id, uid, packageName: "com.tugrahek.nospace", sku: "coins_500", quantity: 1,
      coins: 500, catalogVersion: 1, environment: "test", accountBinding: "synthetic-binding", status: "credited", verifiedAt: at });
    data.set(`${root}/ledger/purchase_credit_${id}`, { eventId: `purchase_credit_${id}`, uid, cause: { kind: "purchase_credit", purchaseId: id },
      delta: 500, balanceAfter: n * 500, walletVersion: n, createdAt: at });
    data.set(`${root}/fundingLots/${id}`, { schemaVersion: 1, uid, purchaseId: id, packageName: "com.tugrahek.nospace", environment: "test",
      sku: "coins_500", catalogVersion: 1, originalCoins: 500, creditedAt: at, creditWalletVersion: n, availableCoins: 500, allocatedCoins: 0 });
    data.set(`consumptionOutbox/${id}`, { purchaseId: id, uid, state: "pending", attempts: 0, nextAttemptAt: at,
      acknowledgementDeadlineAt: new Timestamp(at.seconds + 3600, at.nanoseconds) });
  }
  data.set(root, { schemaVersion: 1, uid, paidBalance: count * 500, version: count, status: "active", updatedAt: new Timestamp(1700000000 + count, (count % 2) * 1000) });
  const doc = (path: string): ShadowDocument => ({ path, id: path.split("/").at(-1)!, data: data.get(path), readTime: time });
  const reader: ShadowReader = {
    async points(paths) { return paths.map(doc); },
    async page(kind, after, limit) {
      const prefix = kind === "purchases" ? "purchases/" : `${root}/${kind}/`;
      const paths = [...data.keys()].filter((p) => p.startsWith(prefix) && (after === null || p.slice(prefix.length) > after)).sort().slice(0, limit);
      return { documents: paths.map(doc), readTime: time, cursor: paths.length === limit ? paths.at(-1)!.slice(prefix.length) : null };
    },
    async refunds() { return { documents: [], cursor: null, readTime: time }; },
  };
  const report = await auditFinancialSnapshot(reader, { uid, environment: "test" });
  return { checkpoint: report.checkpoint, readTime: time, lots: [...data.entries()].filter(([p]) => p.startsWith(`${root}/fundingLots/`)).map(([, v]) => v as IndexSnapshot["lots"][number]) };
}
function copy(index: FundingIndex): FundingIndex { return { ...index, nodes: new Map(index.nodes) }; }
for (const count of [0, 1, 31, 32, 33, 128, 129, 256, 257, 1024, 2048]) {
  test(`funding index complete independent source set and BigInt totals: ${count}`, async (t) => {
    const s = await snapshot(count); const start = performance.now(); const index = buildFundingIndex(s); verifyFundingIndex(s, index);
    const actual = [...index.nodes.values()].filter((n) => n.kind === "active" && n.level === 0).flatMap((n) => n.lots);
    assert.deepEqual(actual.map((l) => l.purchaseId), Array.from({ length: count }, (_, n) => opaque(n + 1)));
    assert.equal(BigInt(index.active.available), BigInt(count) * 500n); assert.equal(index.sources.count, count);
    assert.equal(index.head.checkpoint.authority, "none"); assert.equal(index.head.checkpoint.trustedRoot, false);
    if (count) verifyFundingMembership(fundingMembershipProof(index, opaque(count), "active"), opaque(count), index.active);
    if (count === 2048) t.diagnostic(JSON.stringify({ scenario: "2048-index", nodes: index.nodes.size, elapsedMs: performance.now() - start,
      bytes: [...index.nodes.values()].reduce((sum, n) => sum + Buffer.byteLength(JSON.stringify(n)), 0), heapUsed: process.memoryUsage().heapUsed }));
  });
}
for (const fault of ["missing", "extra", "duplicate source", "wrong amount", "wrong kind", "foreign owner", "rehashed omission"]) {
  test(`funding index rejects ${fault} against the audited snapshot`, async () => {
    const s = await snapshot(33); const index = buildFundingIndex(s); const bad = copy(index); const first = bad.nodes.get("active_0_0000")!;
    if (fault === "missing") (bad.nodes as Map<string, FundingNode>).delete("active_0_0000");
    if (fault === "extra") (bad.nodes as Map<string, FundingNode>).set("orphan", first);
    if (fault === "duplicate source") (bad.nodes as Map<string, FundingNode>).set("active_0_0000", { ...first, lots: [first.lots[0]!, first.lots[0]!] });
    if (fault === "wrong amount") (bad.nodes as Map<string, FundingNode>).set("active_0_0000", { ...first, available: first.available + 1 });
    if (fault === "wrong kind") (bad.nodes as Map<string, FundingNode>).set("active_0_0000", { ...first, kind: "sources" });
    if (fault === "foreign owner") (bad.nodes as Map<string, FundingNode>).set("active_0_0000", { ...first, lots: [{ ...first.lots[0]!, uid: "foreign" }, ...first.lots.slice(1)] });
    if (fault === "rehashed omission") {
      const forged = { ...first, lots: first.lots.slice(1), count: first.count - 1, available: first.available - 500, original: first.original - 500 };
      (bad.nodes as Map<string, FundingNode>).set("active_0_0000", forged); assert.notEqual(nodeHash(forged), nodeHash(first));
    }
    assert.throws(() => verifyFundingIndex(s, bad), isIndexError);
  });
}
test("funding index source completeness cannot be justified by self-consistent Merkle hashes", async () => {
  const s = await snapshot(33); const missing = { ...s, lots: s.lots.slice(1) };
  assert.throws(() => buildFundingIndex(missing), isIndexError);
  assert.throws(() => buildFundingIndex({ ...s, lots: [...s.lots, s.lots[0]!] }), isIndexError);
  assert.throws(() => buildFundingIndex({ ...s, lots: [...s.lots].reverse() }), isIndexError);
});
test("funding index deterministic content and scope/readTime binding", async () => {
  const s = await snapshot(33); const a = buildFundingIndex(s); const b = buildFundingIndex(s);
  assert.equal(fundingIndexDigest(a), fundingIndexDigest(b));
  assert.notEqual(fundingIndexDigest(a), fundingIndexDigest(buildFundingIndex({ ...s, readTime: new Timestamp(s.readTime.seconds + 1, 1000) })));
  const changed = { ...s.checkpoint, uid: "other-owner" }; const { checkpointDigest: _old, ...content } = changed;
  assert.throws(() => buildFundingIndex({ ...s, checkpoint: { ...changed, checkpointDigest: shadowDigest(content) } }), isIndexError);
});
test("funding membership rejects changed path, source identity and root without treating hashes as trust", async () => {
  const index = buildFundingIndex(await snapshot(33)); const proof = fundingMembershipProof(index, opaque(1), "active");
  assert.throws(() => verifyFundingMembership(proof, opaque(100), index.active), isIndexError);
  assert.throws(() => verifyFundingMembership(proof, opaque(1), { ...index.active, available: 1 }), isIndexError);
  assert.throws(() => verifyFundingMembership({ ...proof, parents: [] }, opaque(1), index.active), isIndexError);
  assert.throws(() => verifyFundingMembership({ ...proof, leaf: { ...proof.leaf, first: "forged" } }, opaque(1), index.active), isIndexError);
});
test("funding index source boundary+1 is rejected before building trees", async () => {
  const s = await snapshot(1); assert.throws(() => buildFundingIndex({ ...s, lots: Array.from({ length: INDEX_BUDGET.sources + 1 }, () => s.lots[0]!) }),
    (e: unknown) => e instanceof FundingIndexError && e.code === "shadow-index-budget");
});
