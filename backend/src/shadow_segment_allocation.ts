import { FieldPath, Timestamp } from "firebase-admin/firestore";
import type { Firestore, Transaction } from "firebase-admin/firestore";
import type { WalletPrincipal } from "./auth.js";
import type { WalletDeployment } from "./verification_contracts.js";
import { assertShadowEmulator } from "./shadow_funding_snapshot.js";
import { captureShadowDocument, shadowDigest } from "./financial_audit_contracts.js";
import type { ShadowReader } from "./financial_audit_contracts.js";
import { encodedBytes, sameIndex } from "./funding_index_contracts.js";
import { catalogDigest, validateUnlockCatalog } from "./unlock_catalog.js";
import type { UnlockCatalog } from "./unlock_catalog.js";
import { itemKey, unlockRequest } from "./spending_contracts.js";
import { allocateSegments, assertSegmentGeneration, auditSegmentGeneration, expandSegmentInterval, generationGrants, verifySegmentProof } from "./fifo_segments.js";
import type { VerifiedSegmentGeneration } from "./fifo_segments.js";
import { SEGMENT_BUDGET, SegmentError, applySegmentReceipt, documentBudget, emptyChain, receiptId,
  segmentCheck, segmentIntent, sequenceId, validateSegmentReceipt, validateSegmentState } from "./fifo_segment_contracts.js";
import type { SegmentProof, SegmentReceipt, SegmentState } from "./fifo_segment_contracts.js";
import { traceSegmentRefund } from "./fifo_segment_trace.js";
import type { SegmentTraceRecord } from "./fifo_segment_trace.js";

const claims = { authority: "none", trustedRoot: false, freshness: "unclaimed" } as const;
const detached = (d: FirebaseFirestore.DocumentSnapshot) => captureShadowDocument({ path: d.ref.path, id: d.id, data: d.data(), readTime: d.readTime });
/** One read-only SDK transaction supplies the accepted auditor with a single coherent snapshot. */
function snapshotReader(tx: Transaction, db: Firestore, uid: string): ShadowReader {
  return {
    async points(paths) { return (await tx.getAll(...paths.map((p) => db.doc(p)))).map(detached); },
    async page(kind, after, limit) {
      let q: FirebaseFirestore.Query = db.collection(kind === "purchases" ? kind : `wallets/${uid}/${kind}`);
      if (kind === "purchases") q = q.where("uid", "==", uid);
      q = q.orderBy(FieldPath.documentId()).limit(limit); if (after !== null) q = q.startAfter(after);
      const rows = await tx.get(q); return { documents: rows.docs.map(detached), readTime: rows.readTime,
        cursor: rows.size === limit ? rows.docs.at(-1)!.id : null };
    },
    async refunds(ids) { const rows = await tx.get(db.collection("refunds").where("purchaseId", "in", [...ids]).limit(1));
      return { documents: rows.docs.map(detached), cursor: null, readTime: rows.readTime }; },
  };
}
/** Emulator-only shadow mirror. This class never invokes financial writers or external providers. */
export class ShadowSegmentAllocation {
  readonly namespace: string;
  private readonly scope: string;
  private readonly catalog: UnlockCatalog;
  private readonly catalogHash: string;
  constructor(private readonly db: Firestore, private readonly principal: WalletPrincipal,
    private readonly deployment: WalletDeployment, private readonly generation: VerifiedSegmentGeneration, catalog: UnlockCatalog) {
    assertShadowEmulator(db, principal, deployment); assertSegmentGeneration(generation); validateUnlockCatalog(catalog);
    segmentCheck(generation.uid === principal.uid && generation.environment === "test");
    this.catalog = Object.freeze({ ...catalog, entries: Object.freeze(catalog.entries.map((e) => Object.freeze({ ...e }))) });
    this.catalogHash = catalogDigest(this.catalog);
    this.scope = shadowDigest(["nospace:shadow-segment-scope:v1", principal.uid, deployment.environment, deployment.projectId]);
    this.namespace = `shadowSegments/${this.scope}`; Object.freeze(this);
  }
  /** Expensive O(N) full validation, separate from the bounded allocation transaction; no writes. */
  static async capture(db: Firestore, p: WalletPrincipal, d: WalletDeployment): Promise<VerifiedSegmentGeneration> {
    assertShadowEmulator(db, p, d);
    try { return await db.runTransaction((tx) => auditSegmentGeneration(snapshotReader(tx, db, p.uid), { uid: p.uid, environment: "test" }), { readOnly: true }); }
    catch { throw new SegmentError("segment-evidence"); }
  }
  private guard(): void { assertShadowEmulator(this.db, this.principal, this.deployment); }
  private initial(): SegmentState {
    return { format: 1, scope: this.scope, generation: this.generation.generation, total: this.generation.total, cursor: 0,
      balance: this.generation.total, version: 0, count: 0, chain: emptyChain(this.scope, this.generation.generation),
      catalog: this.catalogHash, grants: [...generationGrants(this.generation)], ...claims };
  }
  /** Receipt lookup precedes generation checks, preserving scope-wide idempotency across rejected transitions. */
  async allocate(input: unknown, supplied?: SegmentProof): Promise<SegmentReceipt> {
    try {
      this.guard(); const request = unlockRequest(input); const id = receiptId(this.scope, request.requestId);
      // Detach optional caller evidence before awaiting; no caller-owned reference participates in a commit.
      const proof = supplied === undefined ? undefined : captureShadowDocument({ path: id, id, data: supplied,
        readTime: Timestamp.fromMillis(0) }).data as SegmentProof;
      return await this.db.runTransaction(async (tx) => {
        this.guard(); const rRef = this.db.doc(`${this.namespace}/receipts/${id}`);
        const sRef = this.db.doc(this.namespace); const rows = await tx.getAll(rRef, sRef);
        const prior = rows[0]!.data() as SegmentReceipt | undefined; const stored = rows[1]!.data() as SegmentState | undefined;
        if (prior) return this.replay(tx, prior, stored, request, id);
        const state = stored ?? this.initial(); validateSegmentState(state, this.scope);
        segmentCheck(state.generation === this.generation.generation && state.total === this.generation.total && state.catalog === this.catalogHash, "segment-conflict");
        const entry = this.catalog.entries.find((e) => e.itemKind === request.itemKind && e.itemId === request.itemId && e.enabled);
        segmentCheck(entry && request.catalogVersion === this.catalog.version && !state.grants.includes(itemKey(request)), "segment-conflict");
        await this.history(tx, state);
        const intent = segmentIntent(this.scope, request, this.catalogHash);
        const allocation = proof ?? allocateSegments(this.generation, state.version, state.cursor, entry.paidCoins, intent);
        verifySegmentProof(this.generation, allocation, state.version, state.cursor, entry.paidCoins, intent);
        const r: SegmentReceipt = { format: 1, scope: this.scope, generation: state.generation, id, request,
          catalog: this.catalogHash, catalogContent: this.catalog, sequence: state.count + 1, before: state.cursor, after: allocation.end,
          balance: state.total - allocation.end, previous: state.chain, proof: shadowDigest(allocation), ...claims };
        const next = applySegmentReceipt(state, r); const bytes = documentBudget(next) + 3 * documentBudget(r) + encodedBytes(allocation);
        segmentCheck(bytes <= SEGMENT_BUDGET.requestBytes, "segment-budget"); this.guard();
        tx.set(sRef, next); tx.create(rRef, r);
        tx.create(this.db.doc(`${this.namespace}/debits/${sequenceId(r.sequence)}`), r);
        tx.create(this.db.doc(`${this.namespace}/grants/${itemKey(request)}`), r); return r;
      }, { maxAttempts: 1 });
    } catch (e) { if (e instanceof SegmentError) throw e; throw new SegmentError("segment-unavailable"); }
  }
  private async history(tx: Transaction, state: SegmentState): Promise<void> {
    const base = generationGrants(this.generation); const added = state.grants.filter((k) => !base.includes(k));
    segmentCheck(base.every((k) => state.grants.includes(k)) && added.length === state.count);
    if (!state.count) { segmentCheck(sameIndex(state, this.initial())); return; }
    // At most three earlier grants before a new fourth distinct item: 2 + 3*3 = 11 reads.
    segmentCheck(added.length < 4, "segment-budget");
    const grants = await tx.getAll(...added.map((k) => this.db.doc(`${this.namespace}/grants/${k}`)));
    const records: SegmentTraceRecord[] = [];
    for (const [i, d] of grants.entries()) {
      const grant = d.data() as SegmentReceipt; validateSegmentReceipt(grant, this.scope);
      segmentCheck(itemKey(grant.request) === added[i]);
      const mirrors = await tx.getAll(this.db.doc(`${this.namespace}/receipts/${grant.id}`), this.db.doc(`${this.namespace}/debits/${sequenceId(grant.sequence)}`));
      records.push({ grant, receipt: mirrors[0]!.data() as SegmentReceipt, debit: mirrors[1]!.data() as SegmentReceipt });
    }
    records.sort((a, b) => a.receipt.sequence - b.receipt.sequence);
    const first = expandSegmentInterval(this.generation, 0, 1)[0]!.purchaseId;
    await traceSegmentRefund(this.generation, state, first, { page: async () => ({ generation: state.generation,
      version: state.version, after: 0, next: null, records }) });
  }
  private async replay(tx: Transaction, r: SegmentReceipt, state: SegmentState | undefined,
    request: ReturnType<typeof unlockRequest>, id: string): Promise<SegmentReceipt> {
    validateSegmentReceipt(r, this.scope); segmentCheck(state); validateSegmentState(state, this.scope);
    segmentCheck(r.id === id && sameIndex(r.request, request) && state.generation === r.generation &&
      r.sequence <= state.count && r.after <= state.cursor && state.grants.includes(itemKey(request)), "segment-conflict");
    const rows = await tx.getAll(this.db.doc(`${this.namespace}/debits/${sequenceId(r.sequence)}`), this.db.doc(`${this.namespace}/grants/${itemKey(request)}`));
    segmentCheck(rows.every((d) => d.exists && sameIndex(d.data(), r))); return r;
  }
  /** Version-bound, pinned reverse scan; any concurrent state change requires a fresh complete scan. */
  async trace(purchaseId: string) {
    this.guard();
    try { return await this.db.runTransaction(async (tx) => {
      const anchor = (await tx.get(this.db.doc(this.namespace))).data() as SegmentState | undefined;
      segmentCheck(anchor); validateSegmentState(anchor, this.scope);
      return traceSegmentRefund(this.generation, anchor, purchaseId, { page: async (after, limit) => {
        this.guard(); const end = Math.min(anchor.count, after + limit); const refs = [];
        for (let n = after + 1; n <= end; n++) refs.push(this.db.doc(`${this.namespace}/debits/${sequenceId(n)}`));
        const debits = refs.length ? await tx.getAll(...refs) : [];
        const records = [];
        for (const d of debits) {
          const debit = d.data() as SegmentReceipt; validateSegmentReceipt(debit, this.scope);
          const mirrors = await tx.getAll(this.db.doc(`${this.namespace}/receipts/${debit.id}`), this.db.doc(`${this.namespace}/grants/${itemKey(debit.request)}`));
          records.push({ receipt: mirrors[0]!.data() as SegmentReceipt, debit, grant: mirrors[1]!.data() as SegmentReceipt });
        }
        return { generation: anchor.generation, version: anchor.version, after, next: end < anchor.count ? end : null, records };
      } });
    }, { readOnly: true }); } catch (e) { if (e instanceof SegmentError) throw e; throw new SegmentError("segment-evidence"); }
  }
}
