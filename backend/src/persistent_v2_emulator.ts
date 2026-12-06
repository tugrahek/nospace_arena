import type { Firestore, Transaction } from "firebase-admin/firestore";
import type { WalletPrincipal } from "./auth.js";
import type { WalletDeployment } from "./verification_contracts.js";
import { assertShadowEmulator } from "./shadow_funding_snapshot.js";
import { Tree } from "./persistent_v2_tree.js";
import { emptyHead, grantMirror, ledgerMirror, transition, verifyTransition, walletMirror } from "./persistent_v2_transitions.js";
import { V2Error, V2_LIMIT, bytes, commandId, detach, digest, document, equal, exact, insist, newCosts, pin, sequenceKey, validateCommand, validateHead, validateReceipt } from "./persistent_v2_contracts.js";
import type { Command, Costs, Head, Node, Pin, Receipt } from "./persistent_v2_contracts.js";
import type { UnlockCatalog } from "./unlock_catalog.js";
import { itemKey } from "./spending_contracts.js";

/** Transaction-local metering counts missing reads, duplicates and every staged SDK document write. */
export class Session {
  readonly costs = newCosts();
  private treeInstance: Tree | undefined;
  constructor(readonly db: Firestore, readonly tx: Transaction, readonly path: string,
    private readonly principal: WalletPrincipal, private readonly deployment: WalletDeployment) {
    this.guard(); insist(path === `shadowV2/${digest(["scope", deployment.projectId, deployment.environment, principal.uid])}`);
  }
  private guard(): void { assertShadowEmulator(this.db, this.principal, this.deployment); }
  private allowed(path: string): void {
    insist(path === this.path || path.startsWith(this.path + "/") || /^shadowV2Purchases\/[a-f0-9]{64}$/u.test(path), "invalid");
  }
  async get(path: string): Promise<unknown> {
    this.guard(); this.allowed(path);
    insist(++this.costs.reads <= V2_LIMIT.reads, "budget");
    const d = await this.tx.get(this.db.doc(path)); const v: unknown = d.data();
    if (v !== undefined) { document(v); this.costs.readBytes += bytes(v); insist(this.costs.readBytes <= V2_LIMIT.requestBytes, "budget"); } return v;
  }
  tree(): Tree {
    this.treeInstance ??= new Tree({ read: async (id) => await this.get(`${this.path}/nodes/${id}`) as Node | undefined }, this.costs);
    return this.treeInstance;
  }
  /** Preflight the complete write set before staging any transaction writes. */
  stage(writes: readonly { path: string; value: unknown; create: boolean }[]): void {
    this.guard();
    insist(writes.length <= V2_LIMIT.writes, "budget"); let size = 0;
    for (const w of writes) { this.allowed(w.path); document(w.value); size += bytes(w.value) + Buffer.byteLength(w.path); }
    insist(size <= V2_LIMIT.requestBytes && this.costs.readBytes + size <= V2_LIMIT.requestBytes, "budget");
    this.costs.writes = writes.length; this.costs.writeBytes = size;
    for (const w of writes) {
      const ref = this.db.doc(w.path); if (w.create) this.tx.create(ref, w.value as object); else this.tx.set(ref, w.value as object);
    }
  }
}
export interface Projection { head: Head; owned: string[] }
/** Validate the current head against independent document mirrors, not against a balance-derived repair. */
export async function projection(s: Session, scope: string): Promise<Projection | null> {
  const raw = await s.get(s.path); const wallet = await s.get(`${s.path}/wallet/current`);
  const state = await s.get(`${s.path}/entitlementState/current`);
  if (raw === undefined) { insist(wallet === undefined && state === undefined); return null; }
  const h = raw as Head; validateHead(h, scope);
  insist(equal(wallet, walletMirror(h)));
  exact(state, "format version owned"); insist(state.format === 2 && state.version === h.entitlementVersion && Array.isArray(state.owned));
  const owned = state.owned as string[]; insist(owned.length === h.entitlementVersion && new Set(owned).size === owned.length &&
    owned.every((k) => ["character_drag", "character_halt", "arena_ember", "arena_frost"].includes(k)));
  insist(equal(await s.get(`${s.path}/roots/${sequenceKey(h.sequence)}`), h));
  if (h.sequence) {
    const r = await s.get(`${s.path}/events/${sequenceKey(h.sequence)}`) as Receipt; validateReceipt(r, scope);
    insist(r.sequence === h.sequence && equal(r.afterRoot, h.root) && r.walletVersion === h.walletVersion && r.entitlementVersion === h.entitlementVersion &&
      r.epoch === h.epoch && h.chain === digest([r.previous, digest(r)]) && equal(await s.get(`${s.path}/receipts/${r.id}`), r));
    await receiptMirrors(s, r);
  } else insist(equal(h, emptyHead(scope, h.catalog)));
  return { head: detach(h), owned: [...owned] };
}
/** A read receipt validates its original root, event and financial mirrors independently of candidate generation. */
export async function receiptMirrors(s: Session, r: Receipt): Promise<void> {
  validateReceipt(r, r.scope);
  const before = await s.get(`${s.path}/roots/${sequenceKey(r.sequence - 1)}`) as Head;
  const after = await s.get(`${s.path}/roots/${sequenceKey(r.sequence)}`) as Head;
  validateHead(before, r.scope); validateHead(after, r.scope);
  insist(equal(pin(before), r.before) && equal(before.root, r.beforeRoot) && equal(after.root, r.afterRoot) &&
    before.chain === r.previous && after.chain === digest([r.previous, digest(r)]) && after.walletVersion === r.walletVersion &&
    after.entitlementVersion === r.entitlementVersion && after.epoch === r.epoch);
  insist(equal(await s.get(`${s.path}/events/${sequenceKey(r.sequence)}`), r));
  const ledger = await s.get(`${s.path}/ledger/${sequenceKey(r.sequence)}`);
  insist(r.credit || r.debit ? equal(ledger, ledgerMirror(r)) : ledger === undefined);
  if (r.command.kind === "credit") {
    insist(equal(await s.get(`shadowV2Purchases/${r.command.source.purchaseId}`), { scope: r.scope, source: r.command.source, receipt: digest(r) }));
  } else if (r.outcome === "purchased") insist(r.command.kind === "spend" && equal(await s.get(`${s.path}/grants/${itemKey(r.command.request)}`), grantMirror(r)));
  const owned: string[] = [];
  for (const key of ["character_drag", "character_halt", "arena_ember", "arena_frost"]) {
    const g = await s.get(`${s.path}/grants/${key}`) as { sequence: number } | undefined;
    if (g && g.sequence < r.sequence) owned.push(key);
  }
  await verifyTransition(s.tree(), before, after, r, owned);
  // Re-execution must not mask a missing/corrupted durable node with a reconstructed local node.
  s.tree().staged.clear();
  if (after.root) await s.tree().load(after.root);
}
/** No endpoints/production transport. Only the resolved localhost demo SDK can read or mutate this namespace. */
export class PersistentV2 {
  readonly scope: string; readonly path: string;
  private readonly principal: WalletPrincipal; private readonly deployment: WalletDeployment;
  constructor(private readonly db: Firestore, p: WalletPrincipal, d: WalletDeployment) {
    assertShadowEmulator(db, p, d); this.principal = p; this.deployment = Object.freeze({ ...d });
    this.scope = digest(["scope", d.projectId, d.environment, p.uid]); this.path = `shadowV2/${this.scope}`; Object.freeze(this);
  }
  private guard(): void { assertShadowEmulator(this.db, this.principal, this.deployment); }
  private async run<T>(callback: (s: Session) => Promise<T>, readOnly = false): Promise<T> {
    this.guard();
    try { return await this.db.runTransaction(async (tx) => {
      this.guard(); return callback(new Session(this.db, tx, this.path, this.principal, this.deployment));
    }, readOnly ? { readOnly: true } : { maxAttempts: 1 }); }
    catch (e) { if (e instanceof V2Error) throw e; throw new V2Error("unavailable"); }
  }
  /** Explicit empty synthetic origin; existing data is never reset, overwritten or adopted. */
  async initialize(input: UnlockCatalog): Promise<Head> {
    const catalog = detach(input); const h = emptyHead(this.scope, catalog);
    return this.run(async (s) => {
      insist(await projection(s, this.scope) === null, "conflict");
      s.stage([{ path: this.path, value: h, create: true }, { path: `${this.path}/roots/${sequenceKey(0)}`, value: h, create: true },
        { path: `${this.path}/wallet/current`, value: walletMirror(h), create: true },
        { path: `${this.path}/entitlementState/current`, value: { format: 2, version: 0, owned: [] }, create: true }]); return detach(h);
    });
  }
  /** Caller-supplied observation is a CAS token, never a trusted independent monotonic anchor. */
  async execute(expectedInput: Pin, commandInput: Command): Promise<{ receipt: Receipt; head: Head; costs: Costs }> {
    const expected = detach(expectedInput); exact(expected, "sequence hash"); const command = detach(commandInput); validateCommand(command);
    return this.run(async (s) => {
      const current = await projection(s, this.scope); insist(current);
      await this.currentGrants(s, current);
      const id = commandId(this.scope, command); const prior = await s.get(`${this.path}/receipts/${id}`) as Receipt | undefined;
      if (prior) {
        validateReceipt(prior, this.scope); insist(equal(prior.command, command), "conflict");
        this.past(current.head, prior);
        await receiptMirrors(s, prior); return { receipt: detach(prior), head: current.head, costs: s.costs };
      }
      insist(equal(expected, pin(current.head)), "conflict");
      if (command.kind === "credit") insist(await s.get(`shadowV2Purchases/${command.source.purchaseId}`) === undefined, "conflict");
      const tree = s.tree(); const next = await transition(tree, current.head, command, current.owned);
      const writes = await this.writes(s, tree, next.head, next.receipt, next.owned); this.guard(); s.stage(writes);
      return { receipt: detach(next.receipt), head: detach(next.head), costs: s.costs };
    });
  }
  private async currentGrants(s: Session, current: Projection): Promise<void> {
    for (const key of current.owned) {
      const g = await s.get(`${this.path}/grants/${key}`); exact(g, "format scope sequence id receipt item cost version");
      const r = await s.get(`${this.path}/receipts/${g.id}`) as Receipt; validateReceipt(r, this.scope);
      insist(equal(g, grantMirror(r)) && g.item === key);
    }
  }
  private past(h: Head, r: Receipt): void {
    insist(r.sequence <= h.sequence && r.epoch <= h.epoch && r.walletVersion <= h.walletVersion && r.entitlementVersion <= h.entitlementVersion &&
      (r.walletVersion !== h.walletVersion || r.balanceAfter === (h.root?.available ?? 0)));
  }
  private async writes(s: Session, tree: Tree, h: Head, r: Receipt, owned: string[]) {
    const writes = [{ path: this.path, value: h as unknown, create: false },
      { path: `${this.path}/wallet/current`, value: walletMirror(h), create: false },
      { path: `${this.path}/entitlementState/current`, value: { format: 2, version: h.entitlementVersion, owned }, create: false },
      { path: `${this.path}/roots/${sequenceKey(h.sequence)}`, value: h, create: true },
      { path: `${this.path}/events/${sequenceKey(h.sequence)}`, value: r, create: true },
      { path: `${this.path}/receipts/${r.id}`, value: r, create: true }];
    if (r.credit || r.debit) writes.push({ path: `${this.path}/ledger/${sequenceKey(h.sequence)}`, value: ledgerMirror(r), create: true });
    if (r.command.kind === "credit") writes.push({ path: `shadowV2Purchases/${r.command.source.purchaseId}`,
      value: { scope: this.scope, source: r.command.source, receipt: digest(r) }, create: true });
    if (r.outcome === "purchased") { insist(r.command.kind === "spend"); writes.push({ path: `${this.path}/grants/${itemKey(r.command.request)}`, value: grantMirror(r), create: true }); }
    for (const [id, n] of tree.staged) {
      const path = `${this.path}/nodes/${id}`; const existing = await s.get(path);
      if (existing === undefined) writes.push({ path, value: n, create: true }); else insist(equal(existing, n));
    }
    return writes;
  }
  /** Read-only recovery after an ambiguous commit; no command is retried and no projection is repaired. */
  async lookup(id: string): Promise<{ receipt: Receipt | null; head: Head }> {
    insist(/^[a-f0-9]{64}$/u.test(id), "invalid");
    return this.run(async (s) => {
      const current = await projection(s, this.scope); insist(current);
      await this.currentGrants(s, current);
      const r = await s.get(`${this.path}/receipts/${id}`) as Receipt | undefined;
      if (r) { validateReceipt(r, this.scope); this.past(current.head, r); await receiptMirrors(s, r); }
      return { receipt: r ? detach(r) : null, head: current.head };
    }, true);
  }
}
