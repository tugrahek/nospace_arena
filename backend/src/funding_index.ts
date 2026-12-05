import { canonicalShadow } from "./financial_audit_contracts.js";
import { compareFundingLots, validateFundingLot } from "./funding_lots.js";
import type { FundingLot } from "./models.js";
import { INDEX_BUDGET, encodedBytes, indexCheck, indexRoot, lotKey, nodeId, sameIndex,
  summary, validateIndexSnapshot } from "./funding_index_contracts.js";
import type { FundingIndex, FundingNode, IndexKind, IndexSnapshot, MembershipProof, NodeSummary } from "./funding_index_contracts.js";

function sums(values: readonly { count: number; available: number; allocated: number; original: number }[]) {
  const result = { count: 0, available: 0, allocated: 0, original: 0 };
  for (const value of values) for (const key of Object.keys(result) as (keyof typeof result)[]) {
    result[key] += value[key]; indexCheck(Number.isSafeInteger(result[key]) && result[key] >= 0);
  }
  return result;
}
function leaf(kind: IndexKind, position: number, lots: readonly FundingLot[]): FundingNode {
  const totals = sums(lots.map((l) => ({ count: 1, available: l.availableCoins, allocated: l.allocatedCoins, original: l.originalCoins })));
  return { format: 1, kind, level: 0, position, ...totals, first: lots.length ? lotKey(lots[0]!) : null,
    last: lots.length ? lotKey(lots.at(-1)!) : null, lots, children: [] };
}
function branch(kind: IndexKind, level: number, position: number, children: readonly NodeSummary[]): FundingNode {
  return { format: 1, kind, level, position, ...sums(children), first: children[0]!.first,
    last: children.at(-1)!.last, lots: [], children };
}
function tree(kind: IndexKind, lots: readonly FundingLot[], nodes: Map<string, FundingNode>): NodeSummary {
  let layer: NodeSummary[] = [];
  for (let n = 0; n < Math.max(1, lots.length); n += INDEX_BUDGET.page) {
    const node = leaf(kind, n / INDEX_BUDGET.page, lots.slice(n, n + INDEX_BUDGET.page));
    nodes.set(nodeId(kind, 0, node.position), node); layer.push(summary(node));
  }
  for (let level = 1; layer.length > 1; level++) {
    const next: NodeSummary[] = [];
    for (let n = 0; n < layer.length; n += INDEX_BUDGET.page) {
      const node = branch(kind, level, n / INDEX_BUDGET.page, layer.slice(n, n + INDEX_BUDGET.page));
      nodes.set(nodeId(kind, level, node.position), node); next.push(summary(node));
    }
    layer = next;
  }
  return layer[0]!;
}
/** Full bijection against audited sources establishes completeness; Merkle membership is secondary. */
export function buildFundingIndex(snapshot: IndexSnapshot): FundingIndex {
  const head = validateIndexSnapshot(snapshot); const nodes = new Map<string, FundingNode>();
  const sources = tree("sources", snapshot.lots, nodes);
  const active = tree("active", snapshot.lots.filter((l) => l.availableCoins > 0), nodes);
  indexCheck(nodes.size + 2 <= INDEX_BUDGET.documents, "shadow-index-budget");
  for (const node of nodes.values()) indexCheck(encodedBytes(node) <= INDEX_BUDGET.documentBytes, "shadow-index-budget");
  return { head, sources, active, nodes };
}
/** Reconstruct exact expected nodes from the same audited snapshot, rejecting extra or omitted nodes. */
export function verifyFundingIndex(snapshot: IndexSnapshot, candidate: FundingIndex): void {
  const expected = buildFundingIndex(snapshot);
  indexCheck(sameIndex(candidate.head, expected.head) && sameIndex(candidate.sources, expected.sources) && sameIndex(candidate.active, expected.active));
  indexCheck(candidate.nodes.size === expected.nodes.size);
  for (const [id, node] of expected.nodes) indexCheck(candidate.nodes.has(id) && sameIndex(node, candidate.nodes.get(id)));
}
/** Return a bounded membership path relative to an observed root, with no trust/authority assertion. */
export function fundingMembershipProof(index: FundingIndex, purchaseId: string, kind: IndexKind): MembershipProof {
  const target = [...index.nodes.values()].find((n) => n.kind === kind && n.level === 0 && n.lots.some((l) => l.purchaseId === purchaseId));
  indexCheck(target); const parents: FundingNode[] = []; let child = summary(target);
  while (child.id !== index[kind].id) {
    const parent = [...index.nodes.values()].find((n) => n.kind === kind && n.children.some((c) => c.id === child.id));
    indexCheck(parent && parents.length < 2); parents.push(parent); child = summary(parent);
  }
  return { kind, leaf: target, parents };
}
/** Validate node shape and ordered content independently before hashing a supplied membership path. */
function validateNode(node: FundingNode): void {
  canonicalShadow(node); const keys = ["format", "kind", "level", "position", "count", "available", "allocated", "original", "first", "last", "lots", "children"];
  indexCheck(Object.keys(node).length === keys.length && keys.every((k) => Object.hasOwn(node, k)));
  indexCheck(node.format === 1 && ["sources", "active"].includes(node.kind) && Number.isSafeInteger(node.level) && node.level >= 0 && node.level <= 2);
  indexCheck(Number.isSafeInteger(node.position) && node.position >= 0 && node.position < INDEX_BUDGET.sources);
  indexCheck(Array.isArray(node.lots) && Array.isArray(node.children) && encodedBytes(node) <= INDEX_BUDGET.documentBytes);
  if (node.level === 0) {
    indexCheck(node.children.length === 0 && node.lots.length <= INDEX_BUDGET.page);
    let last: FundingLot | undefined;
    for (const lot of node.lots) { validateFundingLot(lot); indexCheck((!last || compareFundingLots(last, lot) < 0) && (node.kind !== "active" || lot.availableCoins > 0)); last = lot; }
    indexCheck(sameIndex(node, leaf(node.kind, node.position, node.lots)));
  } else {
    indexCheck(node.lots.length === 0 && node.children.length > 0 && node.children.length <= INDEX_BUDGET.page);
    for (const [i, c] of node.children.entries()) {
      indexCheck(/^[a-f0-9]{64}$/u.test(c.hash) && c.id === nodeId(node.kind, node.level - 1, node.position * INDEX_BUDGET.page + i));
      indexCheck(c.count > 0 && c.first !== null && c.last !== null && c.first <= c.last);
      if (i) indexCheck(node.children[i - 1]!.last! < c.first);
    }
    indexCheck(sameIndex(node, branch(node.kind, node.level, node.position, node.children)));
  }
}
export function verifyFundingMembership(proof: MembershipProof, purchaseId: string, root: NodeSummary): void {
  indexCheck(proof.parents.length <= 2 && proof.leaf.level === 0 && proof.kind === proof.leaf.kind);
  validateNode(proof.leaf); indexCheck(proof.leaf.lots.some((l) => l.purchaseId === purchaseId)); let child = summary(proof.leaf);
  for (const parent of proof.parents) {
    validateNode(parent); indexCheck(parent.kind === proof.kind && parent.level === (child.id === summary(proof.leaf).id ? 1 : 2));
    indexCheck(parent.children.some((c) => sameIndex(c, child))); child = summary(parent);
  }
  indexCheck(sameIndex(child, root));
}
/** Public root fingerprint always commits both all-source and active membership, scope and snapshot. */
export function fundingIndexDigest(index: FundingIndex): string { return indexRoot(index.head, index.sources, index.active); }
