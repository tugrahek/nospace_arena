import { pinWriter, registeredWriterObservation, checkWriterDispatch } from "./financial_writer_fence.js";
import type { WriterPin } from "./financial_writer_fence.js";
import { FenceError, fenceObservation } from "./financial_fence_contracts.js";
import { randomBytes } from "node:crypto";
import { FieldPath } from "firebase-admin/firestore";
import { performance } from "node:perf_hooks";
import type { Firestore } from "firebase-admin/firestore";
import type { WalletPrincipal } from "./auth.js";
import type { WalletDeployment } from "./verification_contracts.js";
import { shadowDigest } from "./financial_audit_contracts.js";
import { timestamp } from "./spending_contracts.js";
import { buildFundingIndex, fundingIndexDigest, verifyFundingIndex } from "./funding_index.js";
import { assertShadowEmulator, captureFundingSnapshot, checkCaptureWindow, startCaptureClock } from "./shadow_funding_snapshot.js";
import type { CaptureClock } from "./shadow_funding_snapshot.js";
import { FundingIndexError, INDEX_BUDGET, encodedBytes, indexCheck, nodeHash, opaque, sameIndex, migrationFinancial, migrationCandidate, publicationIdentity, MIGRATION_FENCE_READS, MIGRATION_FENCE_BYTES } from "./funding_index_contracts.js";
import type { CaptureSeal, FundingIndex, FundingNode, IndexSnapshot, MigrationControl, MigrationJob, MigrationLease, NodeReference, InputSettlement } from "./funding_index_contracts.js";

/** Closed job/control schemas keep corrupted durable budget or fencing metadata fail-closed. */
function closed(value: unknown, keys: readonly string[]): asserts value is Record<string, unknown> {
  encodedBytes(value); indexCheck(value !== null && typeof value === "object" && !Array.isArray(value));
  indexCheck(Object.keys(value).length === keys.length && keys.every((k) => Object.hasOwn(value, k)));
}
function controlShape(c: MigrationControl, scope: string): void {
  closed(c, ["format", "scope", "epoch", "sequence", "jobId", "owner", "until", "published"]);
  indexCheck(c.format === 1 && c.scope === scope && opaque(c.jobId) && opaque(c.owner));
  for (const n of [c.epoch, c.sequence, c.until]) indexCheck(Number.isSafeInteger(n) && n > 0);
  if (c.published) {
    const extra = c.published.format === 2 ? ["format", "financial", "seal", "parent"] : [];
    closed(c.published, ["id", "sequence", "readTime", "root", "authority", "trustedRoot", "freshness", ...extra]);
    if (extra.length) {
      const financial = fenceObservation(c.published.financial);
      indexCheck(financial.policy && financial.scope && opaque(c.published.seal) &&
        (c.published.parent === null || opaque(c.published.parent)));
    }
    indexCheck(opaque(c.published.id) && opaque(c.published.root) && Number.isSafeInteger(c.published.sequence) &&
      c.published.sequence > 0 && c.published.sequence <= c.sequence && timestamp(c.published.readTime) &&
      c.published.authority === "none" && c.published.trustedRoot === false && c.published.freshness === "unclaimed");
  }
}
function jobShape(j: MigrationJob, scope: string, id: string, legacy = false): void {
  indexCheck(j && (j.format === 2 || (legacy && j.format === 1)), "shadow-index-stale");
  closed(j, ["format", "scope", "id", "sequence", "epoch", "owner", "started", "phase", "reads", "writes", "bytes", "documents",
    "readTime", "head", "plan", "sources", "active", "authority", "trustedRoot", "freshness", "reservation", "capture", ...(j.format === 2 ? ["financial", "parent"] : [])]);
  if (j.format === 2) migrationFinancial(j);
  indexCheck(j.scope === scope && j.id === id && opaque(j.id) && opaque(j.owner));
  indexCheck(["CAPTURING", "SEALED", "VERIFIED", "PUBLISHED", "QUARANTINED"].includes(j.phase));
  for (const n of [j.sequence, j.epoch, j.started]) indexCheck(Number.isSafeInteger(n) && n > 0);
  for (const n of [j.reads, j.writes, j.bytes, j.documents]) indexCheck(Number.isSafeInteger(n) && n >= 0);
  indexCheck(j.readTime === null || timestamp(j.readTime));
  if (j.reservation !== null) {
    closed(j.reservation, ["token", "bytes"]);
    indexCheck(opaque(j.reservation.token) && Number.isSafeInteger(j.reservation.bytes) && j.reservation.bytes > 0 &&
      j.reservation.bytes <= INDEX_BUDGET.page * INDEX_BUDGET.documentBytes && j.reservation.bytes <= j.bytes);
  }
  indexCheck(Array.isArray(j.plan) && j.plan.length <= INDEX_BUDGET.documents - 2 && j.authority === "none" && j.trustedRoot === false && j.freshness === "unclaimed");
  if (j.head) indexCheck(j.readTime && sameIndex(j.head.readTime, j.readTime) && opaque(j.head.lotsDigest));
  if (j.phase !== "CAPTURING" && j.phase !== "QUARANTINED") indexCheck(j.head && j.sources && j.active && j.plan.length > 0);
  captureShape(j);
  indexCheck(encodedBytes(j) <= INDEX_BUDGET.documentBytes, "shadow-index-budget");
}
function captureRoot(j: MigrationJob): string {
  indexCheck(j.head && j.sources && j.active);
  return fundingIndexDigest({ head: j.head, sources: j.sources, active: j.active, nodes: new Map() });
}
function captureDigest(j: MigrationJob, content: Omit<NonNullable<CaptureSeal["confirmation"]>, "digest">): string {
  indexCheck(j.capture);
  return shadowDigest(["nospace:shadow-capture-confirmation:v2", j.scope, j.id, j.readTime, j.financial, j.parent,
    j.capture.token, j.capture.epoch, j.capture.owner, content]);
}
/** A durable seal alone is never eligible. Only its live writer can observe a timely acknowledgement. */
function captureShape(j: MigrationJob): void {
  if (j.capture === null) { indexCheck(j.phase === "CAPTURING" || j.phase === "QUARANTINED"); return; }
  const s = j.capture; closed(s, ["token", "epoch", "owner", "confirmation"]);
  indexCheck(j.phase !== "CAPTURING" && opaque(s.token) && opaque(s.owner) && Number.isSafeInteger(s.epoch) && s.epoch > 0 && s.epoch <= j.epoch);
  if (!s.confirmation) { indexCheck(j.phase === "SEALED" || j.phase === "QUARANTINED"); return; }
  const c = s.confirmation; closed(c, ["startedAt", "observedAt", "elapsedMs", "root", "digest"]);
  indexCheck(Number.isSafeInteger(c.startedAt) && c.startedAt > 0 && Number.isSafeInteger(c.observedAt) &&
    c.observedAt >= c.startedAt && c.observedAt - c.startedAt <= INDEX_BUDGET.captureMs &&
    Number.isSafeInteger(c.elapsedMs) && c.elapsedMs >= 0 && c.elapsedMs <= INDEX_BUDGET.captureMs);
  indexCheck(j.readTime && c.observedAt - j.readTime.toMillis() >= -5000 &&
    c.observedAt - j.readTime.toMillis() <= INDEX_BUDGET.captureMs && opaque(c.root) && opaque(c.digest));
}
function confirmedCapture(j: MigrationJob): void {
  captureShape(j); indexCheck(j.capture?.confirmation, "shadow-index-stale");
  const { digest, ...content } = j.capture.confirmation;
  indexCheck(content.root === captureRoot(j) && digest === captureDigest(j, content), "shadow-index-conflict");
}
/** Cumulative logical reservations persist across resumes; caps cannot be supplied/reset by a caller. */
export function checkMigrationBudget(j: MigrationJob, now: number): void {
  for (const n of [j.reads, j.writes, j.bytes, j.documents]) indexCheck(Number.isSafeInteger(n) && n >= 0, "shadow-index-budget");
  indexCheck(Number.isSafeInteger(now) && now >= j.started && now - j.started <= INDEX_BUDGET.jobMs, "shadow-index-expired");
  indexCheck(j.reads <= INDEX_BUDGET.reads && j.writes <= INDEX_BUDGET.writes && j.bytes <= INDEX_BUDGET.bytes &&
    j.documents <= INDEX_BUDGET.documents, "shadow-index-budget");
}
function checkWorkBudget(j: MigrationJob): void {
  // Reserve one fenced terminal record so a rejected post-read charge cannot be replayed indefinitely.
  indexCheck(j.reads <= INDEX_BUDGET.reads - 4 && j.writes <= INDEX_BUDGET.writes - 2 &&
    j.bytes <= INDEX_BUDGET.bytes - 131072, "shadow-index-budget");
}
/** Only unused prepaid capacity can settle once. A lost response/crash retains the entire reservation. */
export function settleInputReservation(j: MigrationJob, previous: InputSettlement): void {
  indexCheck(j.reservation && j.reservation.token === previous.token && Number.isSafeInteger(previous.refund) &&
    previous.refund >= 0 && previous.refund <= j.reservation.bytes && previous.refund <= j.bytes, "shadow-index-fenced");
  j.bytes -= previous.refund; j.reservation = null;
}
export function assertMigrationFence(c: MigrationControl, j: MigrationJob, lease: MigrationLease, now: number): void {
  indexCheck(c.jobId === lease.id && j.id === lease.id && c.epoch === lease.epoch && j.epoch === lease.epoch &&
    c.owner === lease.owner && j.owner === lease.owner && c.until > now, "shadow-index-fenced");
}
interface Mutation { node?: FundingNode; publish?: string; reads?: number; bytes?: number; captureStarted?: CaptureClock }
function normalized(error: unknown): FundingIndexError {
  if (error instanceof FundingIndexError) return error;
  if (error instanceof FenceError) return new FundingIndexError(error.code === "unavailable" ? "shadow-index-unavailable" :
    error.code === "budget" ? "shadow-index-budget" : error.code === "invalid" || error.code === "corrupt" ? "shadow-index-invalid" : "shadow-index-stale");
  return new FundingIndexError(error instanceof Error && ["ShadowAuditError", "FundingError", "SpendingError"].includes(error.name)
    ? "shadow-index-invalid" : "shadow-index-unavailable");
}
/** Emulator-only, explicitly invoked shadow writer. Never invokes any financial mutation/provider. */
export class ShadowFundingMigration {
  readonly namespace: string;
  private readonly pins = new Map<string, Readonly<WriterPin>>();
  private readonly owner = randomBytes(32).toString("hex");
  private readonly scope: string;
  private readonly deployment: WalletDeployment;
  constructor(private readonly db: Firestore, private readonly principal: WalletPrincipal, deployment: WalletDeployment,
    private readonly clock: () => number = Date.now) {
    assertShadowEmulator(db, principal, deployment); this.deployment = Object.freeze({ ...deployment });
    this.scope = shadowDigest(["nospace:shadow-funding-scope:v1", principal.uid, deployment.environment, deployment.projectId]);
    this.namespace = `shadowFunding/${this.scope}`;
    Object.freeze(this);
  }
  private guard(): void { assertShadowEmulator(this.db, this.principal, this.deployment); }
  private jobPath(id: string): string { indexCheck(opaque(id)); return `${this.namespace}/generations/${id}`; }
  private safe(error: unknown): never {
    throw normalized(error);
  }
  /** Allocate one monotonic generation sequence, or reclaim an expired lease without resetting any budget. */
  async begin(id: string): Promise<MigrationLease> {
    this.guard(); const ref = this.db.doc(this.namespace); const jobRef = this.db.doc(this.jobPath(id));
    try {
      const pin = await pinWriter(this.db, this.principal.uid, this.deployment.environment);
      const financial = registeredWriterObservation(pin);
      const lease = await this.db.runTransaction(async (tx) => {
      this.guard(); const [cDoc, jDoc] = await tx.getAll(ref, jobRef); const now = this.clock();
      const saved = cDoc!.data() as MigrationControl | undefined; if (saved) controlShape(saved, this.scope);
      indexCheck(!saved || saved.until <= now || (saved.owner === this.owner && saved.jobId === id), "shadow-index-fenced");
      const prior = jDoc!.data() as MigrationJob | undefined;
      if (prior) { this.validateJob(prior, id); registeredWriterObservation(pin, migrationFinancial(prior)); }
      await checkWriterDispatch(tx, pin);
      indexCheck(!prior || (prior.phase !== "QUARANTINED" && prior.phase !== "PUBLISHED"), "shadow-index-stale");
      if (prior && prior.phase !== "CAPTURING") confirmedCapture(prior);
      indexCheck(!prior || !saved?.published || prior.sequence > saved.published.sequence, "shadow-index-stale");
      const epoch = (saved?.epoch ?? 0) + 1; const sequence = prior?.sequence ?? (saved?.sequence ?? 0) + 1;
      const c: MigrationControl = { format: 1, scope: this.scope, epoch, sequence: Math.max(sequence, saved?.sequence ?? 0),
        jobId: id, owner: this.owner, until: now + INDEX_BUDGET.leaseMs, published: saved?.published ?? null };
      const j: MigrationJob = prior ? { ...prior, epoch, owner: this.owner } : { format: 2, financial, parent: publicationIdentity(saved?.published ?? null), scope: this.scope, id, sequence, epoch,
        owner: this.owner, started: now, phase: "CAPTURING", reads: 0, writes: 0, bytes: 0, documents: saved ? 1 : 2,
        readTime: null, head: null, plan: [], sources: null, active: null, authority: "none", trustedRoot: false, freshness: "unclaimed", reservation: null, capture: null };
      j.reservation = null; // Abandoned reservations remain charged across epoch changes.
      j.reads += 2 + 2 * MIGRATION_FENCE_READS; j.writes += 2; j.bytes += encodedBytes(c) + encodedBytes(j) + 1024 + 2 * MIGRATION_FENCE_BYTES;
      checkMigrationBudget(j, now); checkWorkBudget(j); controlShape(c, this.scope); jobShape(j, this.scope, id);
      indexCheck(this.clock() < c.until, "shadow-index-fenced"); this.guard(); tx.set(ref, c); tx.set(jobRef, j); return Object.freeze({ id, epoch, owner: this.owner });
    }, { maxAttempts: 1 }); this.pins.set(id, pin); return lease; } catch (error) { return this.safe(error); }
  }
  private async mutate(lease: MigrationLease, change: (j: MigrationJob, c: MigrationControl) => Mutation,
    target?: NodeReference, qualified = false): Promise<MigrationJob> {
    this.guard(); const cRef = this.db.doc(this.namespace); const jRef = this.db.doc(this.jobPath(lease.id));
    const nRef = target ? this.db.doc(`${jRef.path}/nodes/${target.id}`) : null;
    try { const result = await this.db.runTransaction(async (tx) => {
      this.guard(); const docs = await tx.getAll(cRef, jRef, ...(nRef ? [nRef] : []));
      const c = docs[0]!.data() as MigrationControl; const j = docs[1]!.data() as MigrationJob;
      controlShape(c, this.scope); this.validateJob(j, lease.id); const now = this.clock(); const deadline = c.until;
      assertMigrationFence(c, j, lease, now); checkMigrationBudget(j, now);
      const pin = this.pins.get(lease.id); indexCheck(pin, "shadow-index-fenced");
      registeredWriterObservation(pin, migrationFinancial(j));
      const previousPhase = j.phase; const confirmed = !!j.capture?.confirmation;
      indexCheck(j.phase !== "QUARANTINED", "shadow-index-conflict"); const action = change(j, c);
      let conflict = false; let create = false;
      if (action.node && target) {
        indexCheck(target.hash === nodeHash(action.node) && j.plan.some((p) => sameIndex(p, target)));
        const previous = docs[2]!.data(); conflict = previous !== undefined && !sameIndex(previous, action.node); create = previous === undefined;
        if (conflict) j.phase = "QUARANTINED";
      }
      const check = qualified || !!action.publish || (j.phase === "SEALED" && previousPhase === "CAPTURING") ||
        (j.phase === "VERIFIED" && previousPhase !== "VERIFIED") || (!!j.capture?.confirmation && !confirmed);
      if (check) await checkWriterDispatch(tx, pin);
      if (action.publish) this.publication(c, j, action.publish);
      j.reads += (check ? MIGRATION_FENCE_READS : 0) + docs.length + (action.reads ?? 0); j.writes += 2 + (create ? 1 : 0); j.documents += create ? 1 : 0;
      c.until = now + INDEX_BUDGET.leaseMs;
      const bytes = encodedBytes(c) + encodedBytes(j) + (create ? encodedBytes(action.node) : 0) + 1024;
      indexCheck(bytes <= INDEX_BUDGET.requestBytes, "shadow-index-budget"); j.bytes += bytes + (action.bytes ?? 0) + (check ? MIGRATION_FENCE_BYTES : 0);
      checkMigrationBudget(j, now); if (j.phase !== "QUARANTINED") checkWorkBudget(j);
      jobShape(j, this.scope, lease.id); controlShape(c, this.scope);
      assertMigrationFence(c, j, lease, this.clock()); indexCheck(this.clock() < deadline, "shadow-index-fenced"); this.guard();
      if (action.captureStarted !== undefined) checkCaptureWindow(action.captureStarted, j.readTime);
      if (create && nRef && !conflict) tx.create(nRef, action.node!);
      tx.set(cRef, c); tx.set(jRef, j); return { j, conflict };
    }, { maxAttempts: 1 }); indexCheck(!result.conflict, "shadow-index-conflict"); return result.j;
    } catch (error) { return this.safe(error); }
  }
  private validateJob(j: MigrationJob, id: string, legacy = false): void {
    jobShape(j, this.scope, id, legacy);
    indexCheck(!j.head || (j.head.checkpoint.uid === this.principal.uid && j.head.checkpoint.environment === "test" && timestamp(j.head.readTime)));
  }
  private publication(c: MigrationControl, j: MigrationJob, candidate: string): void {
    indexCheck(migrationCandidate(j) === candidate, "shadow-index-conflict"); confirmedCapture(j);
    indexCheck((j.phase === "VERIFIED" || j.phase === "PUBLISHED") && j.head && j.sources && j.active);
    const root = fundingIndexDigest({ head: j.head, sources: j.sources, active: j.active, nodes: new Map() });
    const p = c.published;
    indexCheck(!p || (p.sequence <= j.sequence && p.readTime.valueOf() <= j.head.readTime.valueOf()), "shadow-index-stale");
    indexCheck(!p || p.sequence !== j.sequence || (p.id === j.id && p.root === root), "shadow-index-conflict");
    const published = { format: 2 as const, financial: migrationFinancial(j), seal: j.capture!.confirmation!.digest,
      parent: j.parent!, id: j.id, sequence: j.sequence, readTime: j.head.readTime, root,
      authority: "none" as const, trustedRoot: false as const, freshness: "unclaimed" as const };
    indexCheck(p?.id === j.id ? sameIndex(p, published) : publicationIdentity(p) === j.parent, "shadow-index-stale");
    j.phase = "PUBLISHED"; c.published = published;
  }
  private state(lease: MigrationLease): Promise<MigrationJob> { return this.mutate(lease, () => ({}), undefined, true); }
  /** One unsettled reservation blocks further input until an explicit fenced epoch reclaim. */
  private async prepay(lease: MigrationLease, reads: number): Promise<{ token: string; bytes: number }> {
    const held = { token: randomBytes(32).toString("hex"), bytes: reads * INDEX_BUDGET.documentBytes };
    await this.reserve(lease, reads, held.bytes, held.token); this.guard(); return held;
  }
  private settle(lease: MigrationLease, held: { token: string; bytes: number }, bytes: number): Promise<MigrationJob> {
    indexCheck(Number.isSafeInteger(bytes) && bytes >= 0 && bytes <= held.bytes, "shadow-index-budget");
    return this.reserve(lease, 0, 0, undefined, { token: held.token, refund: held.bytes - bytes });
  }
  private reserve(lease: MigrationLease, reads: number, bytes = 0, token?: string, previous?: InputSettlement): Promise<MigrationJob> {
    indexCheck(Number.isSafeInteger(reads) && reads >= 0 && reads <= INDEX_BUDGET.page && Number.isSafeInteger(bytes) && bytes >= 0);
    return this.mutate(lease, (j) => {
      if (previous) settleInputReservation(j, previous);
      if (token) {
        indexCheck(opaque(token) && !j.reservation && bytes === reads * INDEX_BUDGET.documentBytes, "shadow-index-fenced");
        j.reservation = { token, bytes };
      }
      return { reads, bytes };
    });
  }
  private async quarantine(lease: MigrationLease, error: unknown): Promise<never> {
    const failure = normalized(error);
    if (["shadow-index-conflict", "shadow-index-invalid", "shadow-index-budget", "shadow-index-expired"].includes(failure.code)) {
      await this.mutate(lease, (j) => { indexCheck(j.phase !== "PUBLISHED"); j.phase = "QUARANTINED"; return {}; }).catch(() => undefined);
    }
    throw failure;
  }
  /** The fenced write and its acknowledgement must both remain inside this capture window. */
  private async captureWrite(lease: MigrationLease, started: CaptureClock, change: (j: MigrationJob) => Mutation,
    target?: NodeReference): Promise<MigrationJob> {
    const result = await this.mutate(lease, (j) => {
      indexCheck(j.phase === "CAPTURING"); checkCaptureWindow(started, j.readTime);
      return { ...change(j), captureStarted: started };
    }, target);
    checkCaptureWindow(started, result.readTime); return result;
  }
  /** This proof is created only after this invocation observes its seal succeed inside the window. */
  private async confirmCapture(lease: MigrationLease, started: CaptureClock, sealed: MigrationJob): Promise<MigrationJob> {
    checkCaptureWindow(started, sealed.readTime);
    const content = { startedAt: started.wall, observedAt: Date.now(), elapsedMs: Math.ceil(performance.now() - started.monotonic), root: captureRoot(sealed) };
    const proof = { ...content, digest: captureDigest(sealed, content) };
    checkCaptureWindow(started, sealed.readTime);
    return this.mutate(lease, (j) => {
      indexCheck(j.phase === "SEALED" && j.capture && !j.capture.confirmation && sealed.capture &&
        j.capture.token === sealed.capture.token && j.capture.epoch === lease.epoch && j.capture.owner === lease.owner &&
        captureRoot(j) === proof.root, "shadow-index-fenced");
      j.capture.confirmation = proof; return {};
    });
  }
  /** Capture can be retried only at its durable readTime. Partial source chunks never become a new snapshot. */
  async capture(lease: MigrationLease, steps: number = INDEX_BUDGET.documents): Promise<MigrationJob> {
    const started = startCaptureClock(); this.steps(steps);
    try {
      const initial = await this.state(lease);
      if (initial.phase !== "CAPTURING") { confirmedCapture(initial); return initial; }
      checkCaptureWindow(started, initial.readTime);
      const snapshot = await captureFundingSnapshot(this.db, this.principal, this.deployment, initial.readTime, {
        check: async (tx) => {
          const pin = this.pins.get(lease.id); indexCheck(pin, "shadow-index-fenced");
          try { registeredWriterObservation(pin, migrationFinancial(initial)); await checkWriterDispatch(tx, pin); }
          catch (error) { this.safe(error); }
        },
        reserve: async (reads, bytes, token, previous) => { await this.reserve(lease, reads, bytes, token, previous); },
        pin: async (time) => { await this.captureWrite(lease, started, (j) => { indexCheck(!j.readTime || sameIndex(j.readTime, time)); j.readTime = time; return {}; }); },
      });
      checkCaptureWindow(started, snapshot.readTime);
      const index = buildFundingIndex(snapshot); const plan = [...index.nodes.values()].map((n) => ({
        id: `${n.kind}_${n.level}_${String(n.position).padStart(4, "0")}`, hash: nodeHash(n) }));
      await this.captureWrite(lease, started, (j) => {
        indexCheck(!j.head || (sameIndex(j.head, index.head) && sameIndex(j.plan, plan)), "shadow-index-conflict");
        j.head = index.head; j.plan = plan; j.sources = index.sources; j.active = index.active; return {};
      });
      const sources = plan.filter((p) => p.id.startsWith("sources_0_"));
      for (const p of sources.slice(0, steps)) await this.captureWrite(lease, started, () => ({ node: index.nodes.get(p.id)! }), p);
      if (steps < sources.length) return await this.captureWrite(lease, started, () => ({}));
      const token = randomBytes(32).toString("hex");
      const sealed = await this.captureWrite(lease, started, (j) => {
        j.phase = "SEALED"; j.capture = { token, epoch: lease.epoch, owner: lease.owner, confirmation: null }; return {};
      });
      return await this.confirmCapture(lease, started, sealed);
    } catch (error) { return this.quarantine(lease, error); }
  }
  private steps(value: number): void {
    indexCheck(Number.isSafeInteger(value) && value > 0 && value <= INDEX_BUDGET.documents, "shadow-index-budget");
  }
  /** Metadata-only recovery inspection, including a publication whose response was lost. No financial reads. */
  async inspect(id: string): Promise<MigrationJob> {
    this.guard();
    try { const j = (await this.db.doc(this.jobPath(id)).get()).data() as MigrationJob;
      this.validateJob(j, id, true); return j;
    } catch (error) { return this.safe(error); }
  }
  private async sourceSnapshot(lease: MigrationLease, j: MigrationJob): Promise<IndexSnapshot> {
    indexCheck(j.head && j.readTime); const lots: IndexSnapshot["lots"][number][] = [];
    const plan = j.plan.filter((p) => p.id.startsWith("sources_0_"));
    for (let i = 0; i < plan.length; i += INDEX_BUDGET.page) {
      const group = plan.slice(i, i + INDEX_BUDGET.page); const held = await this.prepay(lease, group.length);
      const docs = await this.db.getAll(...group.map((p) => this.db.doc(`${this.jobPath(lease.id)}/nodes/${p.id}`)));
      let bytes = 0;
      for (const [n, d] of docs.entries()) {
        const node = d.data() as FundingNode; indexCheck(d.exists && nodeHash(node) === group[n]!.hash, "shadow-index-conflict");
        const size = encodedBytes(node); indexCheck(size <= INDEX_BUDGET.documentBytes, "shadow-index-conflict"); bytes += size; lots.push(...node.lots);
      }
      await this.settle(lease, held, bytes);
    }
    const snapshot = { checkpoint: j.head.checkpoint, readTime: j.readTime, lots };
    indexCheck(sameIndex(buildFundingIndex(snapshot).head, j.head), "shadow-index-conflict"); return snapshot;
  }
  private async stored(lease: MigrationLease, j: MigrationJob): Promise<FundingIndex> {
    indexCheck(j.head && j.sources && j.active); const nodes = new Map<string, FundingNode>(); let after: string | null = null;
    do {
      const held = await this.prepay(lease, INDEX_BUDGET.page);
      let query = this.db.collection(`${this.jobPath(lease.id)}/nodes`).orderBy(FieldPath.documentId()).limit(INDEX_BUDGET.page);
      if (after !== null) query = query.startAfter(after);
      const page = await query.get();
      let bytes = 0;
      for (const doc of page.docs) {
        indexCheck(nodes.size < INDEX_BUDGET.documents - 2, "shadow-index-budget");
        const node = doc.data() as FundingNode; const size = encodedBytes(node);
        indexCheck(size <= INDEX_BUDGET.documentBytes, "shadow-index-conflict"); bytes += size; nodes.set(doc.id, node);
      }
      await this.settle(lease, held, bytes);
      after = page.size === INDEX_BUDGET.page ? page.docs.at(-1)!.id : null;
    } while (after !== null);
    return { head: j.head, sources: j.sources, active: j.active, nodes };
  }
  /** Sealed source pages survive snapshot expiry; exact source binding is checked before building/verification. */
  async build(lease: MigrationLease, steps: number = INDEX_BUDGET.documents): Promise<MigrationJob> {
    this.steps(steps);
    try {
      const j = await this.state(lease);
      confirmedCapture(j); if (j.phase === "VERIFIED" || j.phase === "PUBLISHED") return j;
      indexCheck(j.phase === "SEALED");
      const snapshot = await this.sourceSnapshot(lease, j); const expected = buildFundingIndex(snapshot);
      const pending = j.plan.filter((p) => !p.id.startsWith("sources_0_"));
      for (const p of pending.slice(0, steps)) await this.mutate(lease, (current) => { confirmedCapture(current); indexCheck(current.phase === "SEALED"); return { node: expected.nodes.get(p.id)! }; }, p);
      if (steps < pending.length) return this.state(lease);
      verifyFundingIndex(snapshot, await this.stored(lease, j));
      return this.mutate(lease, (current) => { confirmedCapture(current); indexCheck(current.phase === "SEALED"); current.phase = "VERIFIED"; return {}; });
    } catch (error) { return this.quarantine(lease, error); }
  }
  /** Publication is monotonic and fenced; repeated publication of the same verified content is idempotent. */
  async publish(lease: MigrationLease): Promise<MigrationJob> {
    try {
      const j = await this.state(lease);
      confirmedCapture(j); indexCheck(j.phase === "VERIFIED" || j.phase === "PUBLISHED");
      const snapshot = await this.sourceSnapshot(lease, j); verifyFundingIndex(snapshot, await this.stored(lease, j));
      return this.mutate(lease, () => ({ publish: migrationCandidate(j) }));
    } catch (error) { return this.quarantine(lease, error); }
  }
}
