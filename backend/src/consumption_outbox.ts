import { randomBytes } from "node:crypto";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import type { Firestore } from "firebase-admin/firestore";
import { assertDeployment, isOpaqueId, isRecord, VerificationError } from "./verification_contracts.js";
import type { WalletDeployment } from "./verification_contracts.js";
import type { ConsumptionOutbox } from "./models.js";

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

/** Server-only persistence. This class can write only consumptionOutbox documents. */
export class ConsumptionOutboxStore {
  private readonly deployment: WalletDeployment;
  constructor(private readonly db: Firestore, deployment: WalletDeployment,
    readonly clock: Clock = () => Timestamp.now(), private readonly jitter: () => number = Math.random) {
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

  /** Retries the transaction, not an external effect. No network/KMS inside. */
  async claim(id: string): Promise<Lease | null> {
    assertDeployment(this.db, this.deployment);
    if (!isOpaqueId(id)) throw new VerificationError("invalid-request");
    const token = randomBytes(32).toString("hex");
    return this.db.runTransaction(async (tx) => {
      const ref = this.db.doc(`consumptionOutbox/${id}`);
      const doc = await tx.get(ref);
      if (!doc.exists) return null;
      const raw = doc.data()!;
      if (raw.state === "consumed" || raw.state === "review_required") return null;
      let work: ConsumptionOutbox;
      try { work = validateOutbox(raw, id); }
      catch { tx.update(ref, { state: "review_required", ...clearLease() }); return null; }
      const now = this.clock();
      // The last authorized reconciliation keeps its lease even after spending the budget.
      if (work.leaseExpiresAt && work.leaseExpiresAt.toMillis() > now.toMillis()) return null;
      const reconciliationAttempts = work.reconciliationAttempts ?? 0;
      if (reconciliationAttempts >= MAX_RECONCILIATION_ATTEMPTS) {
        tx.update(ref, { state: "review_required", ...clearLease() }); return null;
      }
      if (work.nextAttemptAt.toMillis() > now.toMillis()) return null;
      const generation = (work.leaseGeneration ?? 0) + 1;
      if (!Number.isSafeInteger(generation) || work.attempts > MAX_ATTEMPTS) {
        tx.update(ref, { state: "review_required", ...clearLease() }); return null;
      }
      const reconciliationOnly = work.attempts >= MAX_ATTEMPTS ||
        work.acknowledgementDeadlineAt.toMillis() <= now.toMillis();
      const expires = Timestamp.fromMillis(now.toMillis() + LEASE_MS);
      tx.update(ref, { leaseToken: token, leaseGeneration: generation, leaseExpiresAt: expires,
        reconciliationAttempts: reconciliationOnly ? reconciliationAttempts + 1 : reconciliationAttempts,
        attempts: reconciliationOnly ? work.attempts : work.attempts + 1, nextAttemptAt: expires });
      return Object.freeze({ purchaseId: id, token, generation, reconciliationOnly });
    });
  }

  /** Fenced terminal/retry update. Success also revalidates all critical documents. */
  async finish(lease: Lease, outcome: "consumed" | "review_required" | "retry",
    check?: (tx: import("firebase-admin/firestore").Transaction) => Promise<void>): Promise<boolean> {
    return this.db.runTransaction(async (tx) => {
      const ref = this.db.doc(`consumptionOutbox/${lease.purchaseId}`);
      const doc = await tx.get(ref);
      if (!doc.exists) return false;
      const work = validateOutbox(doc.data(), lease.purchaseId);
      if (!ownsLease(work, lease, this.clock())) return false;
      if (check) await check(tx);
      // Recheck after reads: waiting for locks must not extend a worker's authority.
      const now = this.clock();
      if (!ownsLease(work, lease, now)) return false;
      if (outcome !== "retry") {
        tx.update(ref, { state: outcome, ...clearLease() }); return true;
      }
      const random = this.jitter();
      if (!Number.isFinite(random) || random < 0 || random > 1) throw new VerificationError("invalid-request");
      const delay = Math.min(300_000, 5_000 * 2 ** Math.min(work.attempts - 1, 6) * (1 + random));
      const next = Math.min(now.toMillis() + delay, work.acknowledgementDeadlineAt.toMillis());
      tx.update(ref, { nextAttemptAt: Timestamp.fromMillis(Math.max(now.toMillis(), next)), ...clearLease() });
      return true;
    });
  }
}
