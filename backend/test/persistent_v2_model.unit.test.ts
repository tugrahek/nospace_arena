import assert from "node:assert/strict";
import { test } from "node:test";
import { V2_CLAIMS, V2Error, V2_LIMIT, digest, equal, newCosts, pin, sourceKey, validateHead, validateReceipt } from "../src/persistent_v2_contracts.js";
import type { Node, Source } from "../src/persistent_v2_contracts.js";
import { Tree, buildSynthetic } from "../src/persistent_v2_tree.js";
import { emptyHead, transition, verifyTransition } from "../src/persistent_v2_transitions.js";
import { fixtureCatalog, request } from "./paid_unlock_fixtures.js";
const scope = digest(["synthetic-model"]);
const source = (n: number, version = n + 1): Source => ({ purchaseId: n.toString(16).padStart(64, "0"), seconds: 1700000000,
  nanos: n, original: 500, available: 500, creditVersion: version, catalogVersion: 1 });
function harness() {
  const nodes = new Map<string, Node>();
  return { nodes, tree: () => new Tree({ read: async (id) => nodes.get(id) }, newCosts()),
    commit: (tree: Tree) => { for (const [id, n] of tree.staged) nodes.set(id, structuredClone(n)); } };
}
test("persistent model claims never grant authority or cutover", () => {
  assert.deepEqual(V2_CLAIMS, { authority: "none", trustedRoot: false, cutoverEligible: false });
  const h = emptyHead(scope, fixtureCatalog()); validateHead(h, scope);
  for (const key of ["authority", "trustedRoot", "cutoverEligible"]) assert.throws(() => validateHead({ ...h, [key]: true } as never, scope));
});
test("persistent late credits inside a fully consumed subtree cannot reopen old sources", async () => {
  const f = harness(); const root = buildSynthetic(Array.from({ length: 257 }, (_, n) => source(n)), (id, n) => f.nodes.set(id, n))!;
  const t = f.tree(); const spent = await t.spend(root, root.available); f.commit(t);
  const late = { ...source(9000), seconds: 1600000000, creditVersion: 258 };
  const insert = f.tree(); const next = await insert.insert(spent, late); f.commit(insert);
  assert.equal(next.available, 500); assert.equal(next.original, 258 * 500);
  for (const n of [0, 16, 128, 256]) assert.equal((await f.tree().source(next, sourceKey(source(n))))!.available, 0);
  assert.equal((await f.tree().source(root, sourceKey(source(0))))!.available, 500);
  assert.equal((await f.tree().source(next, sourceKey(late)))!.available, 500);
});
for (const n of [1, 31, 32, 33, 127, 128, 129, 2048, 2049]) {
  test(`persistent prefix source conservation and immutable old root boundary ${n}`, async () => {
    const f = harness(); const root = buildSynthetic(Array.from({ length: n }, (_, i) => source(i)), (id, node) => f.nodes.set(id, node))!;
    const t = f.tree(); const amount = Math.min(root.available, 777); const next = await t.spend(root, amount); f.commit(t);
    assert.equal(next.available, root.available - amount); assert.equal(next.original, root.original); assert.equal(root.available, n * 500);
    let remaining = amount;
    for (let i = 0; i < Math.min(n, 3); i++) {
      const take = Math.min(500, remaining); remaining -= take;
      const s = (await f.tree().source(next, sourceKey(source(i))))!; assert.equal(s.original - s.available, take);
    }
  });
}
test("persistent all outcomes retain original zero-debit semantics and epoch lineage", async () => {
  const f = harness(); let h = emptyHead(scope, fixtureCatalog()); let owned: string[] = [];
  const commands = [{ kind: "spend", request: request(1) }, { kind: "spend", request: { ...request(2), catalogVersion: 2 } },
    { kind: "credit", source: source(1, 1) }, { kind: "spend", request: request(3) },
    { kind: "handover", id: digest(["handover"]) }, { kind: "spend", request: request(4) }] as const;
  const outcomes = ["insufficient-balance", "catalog-changed", "credited", "purchased", "handed-over", "already-owned"];
  for (let i = 0; i < commands.length; i++) {
    const t = f.tree(); const next = await transition(t, h, commands[i]!, owned); validateReceipt(next.receipt, scope);
    assert.equal(next.receipt.outcome, outcomes[i]); f.commit(t);
    const verified = await verifyTransition(f.tree(), h, next.head, next.receipt, owned); assert.ok(equal(verified.head, next.head));
    h = next.head; owned = next.owned;
  }
  assert.equal(h.root!.available, 200); assert.equal(h.walletVersion, 2); assert.equal(h.epoch, 1); assert.equal(h.receipts, 6);
});
for (const fault of ["node-hash", "summary", "missing", "dead-summary", "malformed-source", "extra-field"]) {
  test(`persistent fails closed without changing old root: ${fault}`, async () => {
    const f = harness(); const root = buildSynthetic([source(1)], (id, n) => f.nodes.set(id, n))!; const old = structuredClone(root);
    const n = structuredClone(f.nodes.get(root.id)!); let candidate = structuredClone(root);
    if (fault === "node-hash") { n.lots[0]!.available--; f.nodes.set(root.id, n); }
    if (fault === "summary") candidate.available--;
    if (fault === "missing") f.nodes.clear();
    if (fault === "dead-summary") candidate = { ...candidate, dead: true };
    if (fault === "malformed-source") { n.lots[0]!.nanos = 1000000000; f.nodes.set(root.id, n); }
    if (fault === "extra-field") f.nodes.set(root.id, { ...n, extra: true } as Node);
    await assert.rejects(f.tree().load(candidate), V2Error); assert.deepEqual(root, old);
  });
}
test("persistent numeric, transition, height and input boundaries reject without authority", async () => {
  const f = harness(); const h = emptyHead(scope, fixtureCatalog());
  await assert.rejects(transition(f.tree(), { ...h, sequence: V2_LIMIT.transitions, receipts: V2_LIMIT.transitions }, { kind: "handover", id: digest([1]) }, []), V2Error);
  const overflow = buildSynthetic([{ ...source(1), original: Number.MAX_SAFE_INTEGER, available: Number.MAX_SAFE_INTEGER }], (id, n) => f.nodes.set(id, n))!;
  await assert.rejects(f.tree().insert(overflow, source(2)), V2Error);
  assert.notDeepEqual(pin(h), pin({ ...h, epoch: 1 }));
});
for (const field of ["proofBytes", "descriptors"] as const) {
  test(`persistent opened-node ${field} boundary+1 rejects`, async () => {
    const f = harness(); const root = buildSynthetic([source(1)], (id, n) => f.nodes.set(id, n))!;
    const costs = newCosts(); costs[field] = V2_LIMIT[field];
    await assert.rejects(new Tree({ read: async (id) => f.nodes.get(id) }, costs).load(root), V2Error);
  });
}
test("persistent cold synthetic source identities and timestamp boundaries cannot be merged", () => {
  const f = harness(); const first = source(1);
  assert.throws(() => buildSynthetic([first, { ...first, nanos: 2 }], (id, n) => f.nodes.set(id, n)), V2Error);
  assert.throws(() => buildSynthetic([source(2), source(1)], (id, n) => f.nodes.set(id, n)), V2Error);
});

/** A controlled reader barrier makes mutation timing deterministic without timers or scheduler races. */
function snapshotBarrier(nodes: Map<string, Node>) {
  let signal!: () => void; let release!: () => void;
  const entered = new Promise<void>((resolve) => { signal = resolve; });
  const held = new Promise<void>((resolve) => { release = resolve; });
  let first = true;
  const tree = new Tree({ read: async (id) => {
    if (first) { first = false; signal(); await held; } return nodes.get(id);
  } }, newCosts());
  return { tree, entered, release };
}
async function snapshotFixture() {
  const f = harness(); const tree = f.tree();
  const credited = await transition(tree, emptyHead(scope, fixtureCatalog()), { kind: "credit", source: source(1, 1) }, []);
  f.commit(tree); return { ...f, previous: structuredClone(credited.head) };
}
test("persistent snapshot input mutation during await cannot change captured transition", async () => {
  const f = await snapshotFixture(); const original = structuredClone(f.previous); const command = { kind: "spend" as const, request: request() };
  const baselineTree = f.tree(); const expected = await transition(baselineTree, original, command, []);
  const gate = snapshotBarrier(f.nodes); const pending = transition(gate.tree, f.previous, command, []);
  await gate.entered;
  Reflect.set(f.previous.catalog.entries, 0, { ...f.previous.catalog.entries[0]!, paidCoins: 1 });
  f.previous.root!.available = 0; command.request = request(2, "halt"); gate.release();
  const actual = await pending; assert.deepEqual(actual, expected); assert.deepEqual(gate.tree.costs, baselineTree.costs);
});
test("persistent snapshot output mutation cannot alter previous state or immutable result", async () => {
  const f = await snapshotFixture(); const before = structuredClone(f.previous);
  const result = await transition(f.tree(), f.previous, { kind: "spend", request: request() }, []); const saved = structuredClone(result);
  Reflect.set(result.head.catalog.entries[0]!, "paidCoins", 1); Reflect.set(result.receipt.beforeRoot!, "available", 0);
  Reflect.set(result.head.root!, "available", 0); Reflect.set(result.receipt.command, "kind", "handover");
  assert.deepEqual(f.previous, before); assert.deepEqual(result, saved);
});
test("persistent snapshot previous state mutation cannot alter transition output", async () => {
  const f = await snapshotFixture();
  const result = await transition(f.tree(), f.previous, { kind: "spend", request: request() }, []); const saved = structuredClone(result);
  assert.equal(Reflect.set(f.previous.catalog.entries[0]!, "paidCoins", 1), true);
  assert.equal(Reflect.set(f.previous.root!, "available", 0), true);
  Reflect.set(f.previous.catalog, "entries", []); f.previous.chain = digest(["mutated-previous"]);
  assert.deepEqual(result, saved); assert.notStrictEqual(result.receipt.beforeRoot, f.previous.root);
  assert.notStrictEqual(result.head.catalog, f.previous.catalog);
});
test("persistent warm transition structural sharing and budgets remain bounded", async (t) => {
  const measurements = [];
  for (const count of [1, 33, 2049]) {
    const f = harness(); const root = buildSynthetic(Array.from({ length: count }, (_, n) => source(n)), (id, node) => f.nodes.set(id, node))!;
    const previous = { ...emptyHead(scope, fixtureCatalog()), root, sequence: count, receipts: count, walletVersion: count };
    const hashes = new Map([...f.nodes].map(([id, node]) => [id, digest(node)])); let reads = 0;
    const tree = new Tree({ read: async (id) => { reads++; return f.nodes.get(id); } }, newCosts());
    const result = await transition(tree, previous, { kind: "spend", request: request() }, []);
    assert.ok(reads <= root.height && tree.staged.size <= root.height);
    assert.ok(tree.costs.proofBytes <= V2_LIMIT.proofBytes && tree.costs.descriptors <= V2_LIMIT.descriptors);
    for (const [id, node] of f.nodes) assert.equal(digest(node), hashes.get(id));
    if (root.height > 1) {
      const priorNode = f.nodes.get(root.id)!; const nextNode = tree.staged.get(result.head.root!.id)!;
      assert.deepEqual(nextNode.children.slice(1), priorNode.children.slice(1));
    }
    measurements.push({ sources: count, height: root.height, reads, copiedNodes: tree.staged.size, costs: tree.costs });
  }
  t.diagnostic(JSON.stringify({ structuralSharing: true, measurements }));
});
