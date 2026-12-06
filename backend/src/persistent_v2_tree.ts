import { V2_LIMIT, bytes, detach, digest, document, equal, exact, insist, sourceKey, sum, validateRef, validateSource } from "./persistent_v2_contracts.js";
import type { Costs, Node, Ref, Source } from "./persistent_v2_contracts.js";

export interface NodeReader { read(id: string): Promise<Node | undefined> }
/** Immutable content-addressed nodes; the dead reference consumes a subtree without altering its evidence. */
export function summarize(n: Node): Ref {
  const rows = n.height === 1 ? n.lots.map((s) => ({ count: 1, original: s.original, available: s.available, high: sourceKey(s) })) : n.children;
  insist(rows.length > 0 && rows.length <= V2_LIMIT.width);
  const total = rows.reduce((a, r) => ({ count: sum(a.count, r.count), original: sum(a.original, r.original), available: sum(a.available, r.available) }),
    { count: 0, original: 0, available: 0 });
  return { id: digest(n), height: n.height, ...total, high: rows.at(-1)!.high, dead: false };
}
export function validateNode(n: Node): void {
  exact(n, "format height lots children");
  insist(n.format === 2 && Number.isSafeInteger(n.height) && n.height > 0 && n.height <= V2_LIMIT.height && Array.isArray(n.lots) && Array.isArray(n.children));
  if (n.height === 1) {
    insist(n.children.length === 0); for (const s of n.lots) validateSource(s);
    for (let i = 1; i < n.lots.length; i++) insist(sourceKey(n.lots[i - 1]!) < sourceKey(n.lots[i]!));
  } else {
    insist(n.lots.length === 0); for (const c of n.children) { validateRef(c); insist(c.height === n.height - 1); }
    for (let i = 1; i < n.children.length; i++) insist(n.children[i - 1]!.high < n.children[i]!.high);
  }
  const r = summarize(n); validateRef(r); document(n);
}
export const consumed = (r: Ref): Ref => ({ ...r, available: 0, dead: true });
/** An operation-local cache/staging area. No reader, root or caller object is mutated. */
export class Tree {
  readonly staged = new Map<string, Node>();
  private readonly cache = new Map<string, Node>();
  constructor(private readonly reader: NodeReader, readonly costs: Costs) {}
  async load(r: Ref): Promise<Node> {
    validateRef(r); let n = this.staged.get(r.id) ?? this.cache.get(r.id);
    if (!n) {
      n = await this.reader.read(r.id); insist(n); n = detach(n); validateNode(n);
      this.cache.set(r.id, n); this.costs.proofBytes += bytes(n); this.costs.descriptors += n.height === 1 ? n.lots.length : n.children.length;
      insist(this.costs.proofBytes <= V2_LIMIT.proofBytes && this.costs.descriptors <= V2_LIMIT.descriptors, "budget");
    }
    const expected = summarize(n); insist(equal(r, r.dead ? consumed(expected) : expected)); return detach(n);
  }
  put(n: Node): Ref {
    validateNode(n); const r = summarize(n); this.staged.set(r.id, detach(n)); return r;
  }
  private async materialize(r: Ref): Promise<Node> {
    const n = await this.load(r); if (!r.dead) return n;
    if (n.height === 1) n.lots = n.lots.map((s) => ({ ...s, available: 0 }));
    else n.children = n.children.map(consumed);
    return n;
  }
  /** Insert arbitrary timestamp order, pushing inherited consumption before a split or late credit. */
  async insert(root: Ref | null, s: Source): Promise<Ref> {
    validateSource(s); insist(s.available === s.original && (!root || root.count < V2_LIMIT.sources), "budget");
    const rows = root ? await this.insertAt(root, s) : [this.put({ format: 2, height: 1, lots: [detach(s)], children: [] })];
    const next = rows.length === 1 ? rows[0]! : this.put({ format: 2, height: rows[0]!.height + 1, lots: [], children: rows });
    insist(next.original === sum(root?.original ?? 0, s.original) && next.available === sum(root?.available ?? 0, s.original)); return next;
  }
  private async insertAt(r: Ref, s: Source): Promise<Ref[]> {
    const n = await this.materialize(r); const key = sourceKey(s);
    if (n.height === 1) {
      insist(!n.lots.some((l) => sourceKey(l) === key), "conflict");
      n.lots.push(detach(s)); n.lots.sort((a, b) => sourceKey(a) < sourceKey(b) ? -1 : 1);
    } else {
      const found = n.children.findIndex((c) => key <= c.high); const index = found < 0 ? n.children.length - 1 : found;
      const children = await this.insertAt(n.children[index]!, s); n.children.splice(index, 1, ...children);
    }
    const length = n.height === 1 ? n.lots.length : n.children.length;
    if (length <= V2_LIMIT.width) return [this.put(n)];
    const middle = Math.floor(length / 2);
    return n.height === 1 ? [this.put({ ...n, lots: n.lots.slice(0, middle) }), this.put({ ...n, lots: n.lots.slice(middle) })] :
      [this.put({ ...n, children: n.children.slice(0, middle) }), this.put({ ...n, children: n.children.slice(middle) })];
  }
  /** Exact oldest-available prefix consumption; full subtrees become immutable consumed references. */
  async spend(root: Ref, amount: number): Promise<Ref> {
    validateRef(root); insist(Number.isSafeInteger(amount) && amount > 0 && amount <= root.available, "invalid");
    await this.load(root); const next = await this.spendAt(root, amount);
    insist(next.original === root.original && next.count === root.count && next.available === root.available - amount); return next;
  }
  private async spendAt(r: Ref, amount: number): Promise<Ref> {
    if (amount === 0) return r; if (amount === r.available) return consumed(r);
    const n = await this.materialize(r); let left = amount;
    if (n.height === 1) {
      n.lots = n.lots.map((s) => { const take = Math.min(left, s.available); left -= take; return { ...s, available: s.available - take }; });
    } else {
      const children: Ref[] = [];
      for (const c of n.children) { const take = Math.min(left, c.available); children.push(await this.spendAt(c, take)); left -= take; }
      n.children = children;
    }
    insist(left === 0); return this.put(n);
  }
  /** The original identity remains readable even when an ancestor consumes the entire subtree. */
  async source(root: Ref | null, key: string): Promise<Source | null> {
    if (!root) return null; const n = await this.load(root);
    if (n.height === 1) { const s = n.lots.find((l) => sourceKey(l) === key); return s ? { ...s, available: root.dead ? 0 : s.available } : null; }
    const c = n.children.find((row) => key <= row.high); if (!c) return null;
    const s = await this.source(c, key); return s && root.dead ? { ...s, available: 0 } : s;
  }
}
/** Synthetic cold construction only; never a bootstrap from an aggregate balance or V1 migration. */
export function buildSynthetic(sources: readonly Source[], save: (id: string, n: Node) => void): Ref | null {
  insist(sources.length <= V2_LIMIT.sources, "budget"); if (!sources.length) return null;
  const identities = new Set<string>(); let previous = "";
  for (const s of sources) {
    validateSource(s); const key = sourceKey(s); insist(key > previous && !identities.has(s.purchaseId)); previous = key; identities.add(s.purchaseId);
  }
  const put = (n: Node) => { validateNode(n); const r = summarize(n); save(r.id, detach(n)); return r; };
  let layer: Ref[] = [];
  for (let i = 0; i < sources.length; i += V2_LIMIT.width) layer.push(put({ format: 2, height: 1, lots: sources.slice(i, i + V2_LIMIT.width), children: [] }));
  for (let height = 2; layer.length > 1; height++) {
    const next: Ref[] = []; for (let i = 0; i < layer.length; i += V2_LIMIT.width) next.push(put({ format: 2, height, lots: [], children: layer.slice(i, i + V2_LIMIT.width) }));
    layer = next;
  }
  return layer[0]!;
}
