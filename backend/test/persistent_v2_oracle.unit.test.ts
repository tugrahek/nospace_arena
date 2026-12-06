import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { V2Error, V2_LIMIT, newCosts } from "../src/persistent_v2_contracts.js";
import type { Node, Ref, Source } from "../src/persistent_v2_contracts.js";
import { Tree, buildSynthetic } from "../src/persistent_v2_tree.js";

/** Independent order/arithmetic/decoder: no production sorting, summary, allocation or proof helpers. */
function compare(a: Source, b: Source): number {
  return a.seconds - b.seconds || a.nanos - b.nanos || (a.purchaseId < b.purchaseId ? -1 : a.purchaseId > b.purchaseId ? 1 : 0);
}
function decode(root: Ref, nodes: Map<string, Node>, dead = false, result = new Map<string, bigint>()): Map<string, bigint> {
  const n = nodes.get(root.id)!; assert.ok(n); const exhausted = dead || root.dead;
  if (n.height === 1) for (const s of n.lots) { assert.equal(result.has(s.purchaseId), false); result.set(s.purchaseId, exhausted ? 0n : BigInt(s.available)); }
  else for (const c of n.children) decode(c, nodes, exhausted, result);
  return result;
}
function makeSource(n: number, seconds: number, nanos: number, coins: number): Source {
  return { purchaseId: n.toString(16).padStart(64, "0"), seconds, nanos, original: coins, available: coins, creditVersion: n + 1, catalogVersion: 1 };
}
for (let seed = 1; seed <= 100; seed++) {
  test(`persistent independent BigInt differential seed ${seed}: 1000 transitions`, async () => {
    let random = seed; const rng = () => { random = (Math.imul(random, 1664525) + 1013904223) >>> 0; return random; };
    const nodes = new Map<string, Node>(); const lots: Source[] = []; const expected = new Map<string, bigint>();
    let root: Ref | null = null; let balance = 0n; let original = 0n; let credits = 0;
    const old: { root: Ref; values: Map<string, bigint> }[] = [];
    for (let step = 0; step < 1000; step++) {
      const tree = new Tree({ read: async (id) => nodes.get(id) }, newCosts());
      if (balance === 0n || rng() % 3 === 0) {
        const s = makeSource(++credits, 1700000000 + rng() % 7, rng() % 3, 1 + rng() % 1000);
        root = await tree.insert(root, s); lots.push(s); expected.set(s.purchaseId, BigInt(s.original)); balance += BigInt(s.original); original += BigInt(s.original);
      } else {
        const amount = 1n + BigInt(rng()) % balance; let left = amount;
        for (const s of [...lots].sort(compare)) {
          const available = expected.get(s.purchaseId)!; const take = left < available ? left : available;
          expected.set(s.purchaseId, available - take); left -= take;
        }
        assert.equal(left, 0n); root = await tree.spend(root!, Number(amount)); balance -= amount;
      }
      for (const [id, n] of tree.staged) nodes.set(id, n);
      assert.equal(BigInt(root!.original), original); assert.equal(BigInt(root!.available), balance);
      assert.deepEqual(decode(root!, nodes), expected);
      if (step % 250 === 0) old.push({ root: structuredClone(root!), values: new Map(expected) });
      assert.ok(tree.costs.proofBytes <= V2_LIMIT.proofBytes && tree.costs.descriptors <= V2_LIMIT.descriptors);
    }
    for (const snapshot of old) assert.deepEqual(decode(snapshot.root, nodes), snapshot.values);
  });
}
test("persistent SYNTHETIC million-source fragmentation, late insertion and bounded warm work", async (t) => {
  const started = performance.now(); const nodes = new Map<string, Node>();
  const lots = Array.from({ length: V2_LIMIT.sources - 1 }, (_, n) => {
    const s = makeSource(n + 1, 1700000000, 0, n % 13 + 1); s.available = n % 3 === 0 ? 0 : Math.floor(s.original / 2); return s;
  });
  let expected = lots.reduce((n, s) => n + BigInt(s.available), 0n);
  const root = buildSynthetic(lots, (id, n) => nodes.set(id, n))!; const buildMs = performance.now() - started;
  const late = makeSource(1000001, 1600000000, 1, 17); const insertCosts = newCosts();
  const insert = new Tree({ read: async (id) => nodes.get(id) }, insertCosts); const million = await insert.insert(root, late);
  for (const [id, n] of insert.staged) nodes.set(id, n); expected += 17n;
  assert.equal(million.count, 1000000); assert.equal(BigInt(million.available), expected);
  const warm = performance.now(); const costs = newCosts(); const tree = new Tree({ read: async (id) => nodes.get(id) }, costs);
  const amount = expected / 2n + 1n; const spent = await tree.spend(million, Number(amount));
  for (const [id, n] of tree.staged) nodes.set(id, n);
  const warmMs = performance.now() - warm; let left = amount;
  for (const s of [late, ...lots]) { const take = left < BigInt(s.available) ? left : BigInt(s.available); s.available -= Number(take); left -= take; }
  const decoded = decode(spent, nodes); for (const s of [late, ...lots]) assert.equal(decoded.get(s.purchaseId), BigInt(s.available));
  assert.equal(left, 0n); assert.equal(BigInt(spent.available), expected - amount);
  await assert.rejects(new Tree({ read: async (id) => nodes.get(id) }, newCosts()).insert(spent, makeSource(1000002, 1800000000, 0, 1)), V2Error);
  const peakRssBytes = process.resourceUsage().maxRSS * 1024; assert.ok(peakRssBytes <= V2_LIMIT.memoryBytes);
  t.diagnostic(JSON.stringify({ synthetic: true, sources: million.count, nodes: nodes.size, height: million.height, buildMs, warmMs,
    changedNodes: tree.staged.size, insertChangedNodes: insert.staged.size, proofBytes: costs.proofBytes, descriptors: costs.descriptors, peakRssBytes }));
});
