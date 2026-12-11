import { createHash, randomBytes } from "node:crypto";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import type { Firestore, Transaction } from "firebase-admin/firestore";
import { assertDeployment, isOpaqueId, isRecord, VerificationError } from "./verification_contracts.js";
import type { WalletDeployment } from "./verification_contracts.js";
import type { ConsumptionOutbox } from "./models.js";

import { applyWriterMutation, inspectWorkerContinuation, inspectWriter, pinWorkerExecution, pinWriter,
  prepareWriterMutation, workerTargetUid, writerOptions } from "./financial_writer_fence.js";
import type { WorkerTarget, WorkerTargets, WriterContinuation, WriterPin } from "./financial_writer_fence.js";

const claims = new WeakMap<object, { db: Firestore; target: Readonly<WorkerTarget>; continuation: Readonly<WriterContinuation>;
  execution?: Promise<Readonly<WriterPin>> }>();
const identity = (id: string, generation: number) => createHash("sha256").update(JSON.stringify([id, generation])).digest("hex");
export const LEASE_MS = 120_000;
export const MAX_ATTEMPTS = 8;
export const MAX_RECONCILIATION_ATTEMPTS = 3;
export const CALL_BUDGET_MS = 30_000;
export type Clock = () => Timestamp;
export interface Lease {
  readonly purchaseId: string;
  readonly token: string;
  readonly generation: number;
  readonly reconciliationOnly: boolean;
}

/** All-or-none active lease metadata; generation persists when a lease is cleared. */
export function validateOutbox(value: unknown, id: string): ConsumptionOutbox {
  if (!isRecord(value) || value.purchaseId !== id || typeof value.uid !== "string" || !value.uid ||
      typeof value.state !== "string" || !["pending", "consumed", "review_required"].includes(value.state) ||
      !Number.isSafeInteger(value.attempts) || (value.attempts as number) < 0 ||
      (value.reconciliationAttempts !== undefined && (!Number.isSafeInteger(value.reconciliationAttempts) ||
        (value.reconciliationAttempts as number) < 0)) ||
      !(value.nextAttemptAt instanceof Timestamp) || !(value.acknowledgementDeadlineAt instanceof Timestamp) ||
      (value.leaseGeneration !== undefined && (!Number.isSafeInteger(value.leaseGeneration) ||
        (value.leaseGeneration as number) < 0)) ||
      ((value.leaseToken !== undefined || value.leaseExpiresAt !== undefined) &&
        (!isOpaqueId(value.leaseToken) || !(value.leaseExpiresAt instanceof Timestamp) ||
          !Number.isSafeInteger(value.leaseGeneration) || (value.leaseGeneration as number) < 1))) {
    throw new VerificationError("review-required");
  }
  return value as unknown as ConsumptionOutbox;
}

/** Checks fencing in the transaction snapshot, never trusting caller expiry. */
export function ownsLease(work: ConsumptionOutbox, lease: Lease, now: Timestamp): boolean {
  return work.state === "pending" && work.leaseToken === lease.token &&
    work.leaseGeneration === lease.generation && work.leaseExpiresAt instanceof Timestamp &&
    work.leaseExpiresAt.toMillis() > now.toMillis();
}

const clearLease = () => ({ leaseToken: FieldValue.delete(), leaseExpiresAt: FieldValue.delete() });

/** Server-only persistence. Outbox transitions atomically include registered fence writes; never wallets or credits. */
export class ConsumptionOutboxStore {
  private readonly deployment: WalletDeployment;
  constructor(private readonly db: Firestore, deployment: WalletDeployment,
    readonly clock: Clock = () => Timestamp.now(), private readonly jitter: () => number = Math.random,
    private readonly targets: WorkerTargets = () => undefined) {
    assertDeployment(db, deployment);
    this.deployment = Object.freeze({ ...deployment });
  }

  /** Bounded due query; active jobs are postponed to lease expiry, avoiding starvation. */
  async due(limit: number): Promise<string[]> {
    assertDeployment(this.db, this.deployment);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new VerificationError("invalid-request");
    const docs = await this.db.collection("consumptionOutbox").where("state", "==", "pending")
      .where("nextAttemptAt", "<=", this.clock()).orderBy("nextAttemptAt").limit(limit).get();
    return docs.docs.map((doc) => doc.id);
  }


  /** A missing trusted job is a bounded skip, never an inferred legacy scope or a provider request. */
  async claim(id: string): Promise<Lease | null> {
    assertDeployment(this.db, this.deployment);
    if (!isOpaqueId(id)) throw new VerificationError("invalid-request");
    const target = this.targets(id); if (!target) return null;
    const uid = workerTargetUid(this.db, this.deployment.environment, id, target);
    const pin = await pinWriter(this.db, uid, this.deployment.environment); const token = randomBytes(32).toString("hex");
    const result = await this.db.runTransaction(async (tx) => {
      const ref = this.db.doc(`consumptionOutbox/${id}`); const doc = await tx.get(ref); const raw = doc.data();
      if (!raw || raw.state === "consumed" || raw.state === "review_required") { await inspectWriter(tx, pin); return null; }
      let work: ConsumptionOutbox;
      try { work = validateOutbox(raw, id); }
      catch { await this.review(tx, id, pin); return null; }
      // The last authorized reconciliation keeps its active lease, even after its budget is spent.
      if (this.skip(work)) { await inspectWriter(tx, pin); return null; }
      const generation = (work.leaseGeneration ?? 0) + 1;
      if ((work.reconciliationAttempts ?? 0) >= MAX_RECONCILIATION_ATTEMPTS ||
          !Number.isSafeInteger(generation) || work.attempts > MAX_ATTEMPTS) {
        await this.review(tx, id, pin); return null;
      }
      const mutation = await prepareWriterMutation(tx, pin, "worker-claim", identity(id, generation));
      // Fence reads may wait on locks: reclassify budgets/deadline from the final clock before writing.
      if (this.skip(work)) return null;
      const now = this.clock(); const reconciliationOnly = work.attempts >= MAX_ATTEMPTS ||
        work.acknowledgementDeadlineAt.toMillis() <= now.toMillis();
      const expires = Timestamp.fromMillis(now.toMillis() + LEASE_MS);
      tx.update(ref, { leaseToken: token, leaseGeneration: generation, leaseExpiresAt: expires,
        reconciliationAttempts: (work.reconciliationAttempts ?? 0) + (reconciliationOnly ? 1 : 0),
        attempts: work.attempts + (reconciliationOnly ? 0 : 1), nextAttemptAt: expires });
      return { lease: Object.freeze({ purchaseId: id, token, generation, reconciliationOnly }), continuation: applyWriterMutation(tx, mutation) };
    }, writerOptions(pin));
    if (!result) return null;
    claims.set(result.lease, { db: this.db, target, continuation: result.continuation }); return result.lease;
  }

  private skip(work: ConsumptionOutbox): boolean {
    const now = this.clock().toMillis();
    return Boolean(work.leaseExpiresAt && work.leaseExpiresAt.toMillis() > now) ||
      ((work.reconciliationAttempts ?? 0) < MAX_RECONCILIATION_ATTEMPTS && work.nextAttemptAt.toMillis() > now);
  }
  private async review(tx: Transaction, id: string, pin: Readonly<WriterPin>): Promise<void> {
    const mutation = await prepareWriterMutation(tx, pin, "worker-review", id);
    tx.update(this.db.doc(`consumptionOutbox/${id}`), { state: "review_required", ...clearLease() }); applyWriterMutation(tx, mutation);
  }
  /** A continuation is available only after a successful claim commit; rejected/lost ACK bodies grant nothing. */
  execution(lease: Lease): Promise<Readonly<WriterPin>> {
    const claim = claims.get(lease);
    if (!claim || claim.db !== this.db) return Promise.reject(new VerificationError("review-required"));
    claim.execution ??= pinWorkerExecution(this.db, this.deployment.environment, lease.purchaseId, claim.target, claim.continuation);
    return claim.execution;
  }
  targetUid(lease: Lease): string {
    const claim = claims.get(lease);
    if (!claim || claim.db !== this.db) throw new VerificationError("review-required");
    return workerTargetUid(this.db, this.deployment.environment, lease.purchaseId, claim.target);
  }
  /** All reads precede preparation/writes. The same execution pin gates every settlement, including cleanup. */
  async finish(lease: Lease, outcome: "consumed" | "review_required" | "retry",
    check?: (tx: Transaction) => Promise<void>, supplied?: Readonly<WriterPin>): Promise<boolean> {
    if (!claims.has(lease) || claims.get(lease)!.db !== this.db) return false;
    const execution = await this.execution(lease);
    if (supplied !== undefined && supplied !== execution) throw new VerificationError("review-required");
    return this.db.runTransaction(async (tx) => {
      const ref = this.db.doc(`consumptionOutbox/${lease.purchaseId}`); const doc = await tx.get(ref);
      if (!doc.exists) { await inspectWriter(tx, execution); return false; }
      const work = validateOutbox(doc.data(), lease.purchaseId);
      if (!ownsLease(work, lease, this.clock())) { await inspectWriter(tx, execution); return false; }
      inspectWorkerContinuation(execution, doc); if (check) await check(tx);
      const mutation = await prepareWriterMutation(tx, execution, outcome === "retry" ? "worker-retry" :
        outcome === "consumed" ? "worker-consumed" : "worker-review",
      outcome === "retry" ? identity(lease.purchaseId, lease.generation) : lease.purchaseId);
      const now = this.clock(); if (!ownsLease(work, lease, now)) return false;
      tx.update(ref, outcome === "retry" ? { ...this.retry(work, now), ...clearLease() } : { state: outcome, ...clearLease() });
      applyWriterMutation(tx, mutation); return true;
    }, writerOptions(execution));
  }
  private retry(work: ConsumptionOutbox, now: Timestamp) {
    const random = this.jitter();
    if (!Number.isFinite(random) || random < 0 || random > 1) throw new VerificationError("invalid-request");
    const delay = Math.min(300_000, 5_000 * 2 ** Math.min(work.attempts - 1, 6) * (1 + random));
    const next = Math.min(now.toMillis() + delay, work.acknowledgementDeadlineAt.toMillis());
    return { nextAttemptAt: Timestamp.fromMillis(Math.max(now.toMillis(), next)) };
  }
}
