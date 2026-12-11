import { Timestamp } from "firebase-admin/firestore";
import type { Firestore } from "firebase-admin/firestore";
import { ConsumptionOutboxStore, CALL_BUDGET_MS, MAX_ATTEMPTS } from "./consumption_outbox.js";
import type { Clock, Lease } from "./consumption_outbox.js";
import { readConsumptionIntegrity } from "./consumption_integrity.js";
import type { ConsumptionIntegrity } from "./consumption_integrity.js";
import type { PlayClient } from "./play_client.js";
import { verifyPlayResponse } from "./play_verifier.js";
import { decryptConsumptionEnvelope } from "./token_store.js";
import type { KeyWrapper } from "./token_store.js";
import { assertDeployment, VerificationError } from "./verification_contracts.js";
import { checkWriterDispatch } from "./financial_writer_fence.js";
import type { WorkerTargets, WriterPin } from "./financial_writer_fence.js";
import { FenceError } from "./financial_fence_contracts.js";
import type { WalletDeployment } from "./verification_contracts.js";

export type WorkerResult = "skipped" | "stale" | "consumed" | "review_required" | "retry";
const transient = (error: unknown): boolean => error instanceof VerificationError &&
  ["play-timeout", "play-transient", "play-unavailable"].includes(error.code);

/** Internal core only: no scheduler, endpoint, credit writer or wallet writes.
 * Fencing protects local writes; it cannot cancel a request already accepted by Play.
 */
export class ConsumptionWorker {
  private readonly store: ConsumptionOutboxStore;
  private readonly deployment: WalletDeployment;
  constructor(private readonly db: Firestore, deployment: WalletDeployment,
    private readonly play: PlayClient, private readonly keys: KeyWrapper,
    private readonly clock: Clock = () => Timestamp.now(), jitter: () => number = Math.random, targets: WorkerTargets = () => undefined) {
    assertDeployment(db, deployment);
    this.deployment = Object.freeze({ ...deployment });
    this.store = new ConsumptionOutboxStore(db, this.deployment, clock, jitter, targets);
  }

  /** Sequential bounded batch: query races are resolved by transactional claims. */
  async processDueBatch(limit: number): Promise<readonly WorkerResult[]> {
    try {
      const ids = await this.store.due(limit);
      const results: WorkerResult[] = [];
      for (const id of ids) results.push(await this.processConsumption(id));
      return results;
    } catch (error) { throw this.safeError(error); }
  }

  /** No raw external/Firestore/KMS error, token URL or credentials escape. */
  async processConsumption(id: string): Promise<WorkerResult> {
    try {
      const lease = await this.store.claim(id);
      if (!lease) return "skipped";
      const pin = await this.store.execution(lease);
      try { return await this.run(lease, pin); }
      catch (error) {
        if (error instanceof FenceError) return "stale";
        return await this.finish(lease, pin, transient(error) && !lease.reconciliationOnly
          ? "retry" : "review_required");
      }
    } catch (error) { if (error instanceof FenceError) return "stale"; throw this.safeError(error); }
  }

  private safeError(error: unknown): VerificationError {
    return error instanceof VerificationError ? error : new VerificationError("review-required");
  }

  private async snapshot(lease: Lease, pin: Readonly<WriterPin>, original?: ConsumptionIntegrity,
    dispatch = false): Promise<ConsumptionIntegrity> {
    return this.db.runTransaction(async (tx) => {
      const state = await readConsumptionIntegrity(tx, this.db, this.deployment, lease.purchaseId, this.clock, lease, { uid: this.store.targetUid(lease), pin });
      if (original && state.fingerprint !== original.fingerprint) throw new VerificationError("review-required");
      if (dispatch) {
        // Reserve a full maximum transport wait plus margin. Re-read expiry, not caller data.
        const work = (await tx.get(this.db.doc(`consumptionOutbox/${lease.purchaseId}`))).data()!;
        if (!(work.leaseExpiresAt instanceof Timestamp) ||
            work.leaseExpiresAt.toMillis() - this.clock().toMillis() <= CALL_BUDGET_MS + 1_000) {
          throw new VerificationError("play-unavailable");
        }
      }
      await checkWriterDispatch(tx, pin);
      if (state.leaseUntil <= this.clock().toMillis()) throw new VerificationError("play-unavailable");
      return state;
    }, { readOnly: true });
  }

  private async reconcile(lease: Lease, pin: Readonly<WriterPin>, state: ConsumptionIntegrity, token: string) {
    const dispatch = await this.snapshot(lease, pin, state, true);
    if (dispatch.leaseUntil - this.clock().toMillis() <= CALL_BUDGET_MS + 1_000) {
      throw new VerificationError("play-unavailable");
    }
    const decision = verifyPlayResponse(await this.play.getPurchase(token), state.expected, this.clock());
    if (decision.state !== "purchased" || !decision.deadlineAt.isEqual(state.deadline) ||
        decision.completedAt.toMillis() < state.intentCreatedAt.toMillis() ||
        decision.completedAt.toMillis() > state.intentExpiresAt.toMillis()) {
      throw new VerificationError("review-required");
    }
    return decision;
  }

  private async run(lease: Lease, pin: Readonly<WriterPin>): Promise<WorkerResult> {
    const state = await this.snapshot(lease, pin);
    const token = await decryptConsumptionEnvelope(state.protectedToken, state.context, this.keys);
    const decision = await this.reconcile(lease, pin, state, token);
    if (decision.consumed) return this.finish(lease, pin, "consumed", state);
    if (lease.reconciliationOnly || state.deadline.toMillis() <= this.clock().toMillis()) {
      return this.finish(lease, pin, "review_required");
    }
    const dispatch = await this.snapshot(lease, pin, state, true);
    // No await between the final clock/deadline gate and starting POST.
    if (dispatch.leaseUntil - this.clock().toMillis() <= CALL_BUDGET_MS + 1_000 ||
        state.deadline.toMillis() - this.clock().toMillis() <= CALL_BUDGET_MS) {
      return this.finish(lease, pin, "retry");
    }
    try { await this.play.consumePurchase(state.context.sku, token); }
    catch (error) {
      // Any failed POST is ambiguous. Only authoritative V2 can establish consumption.
      try {
        if ((await this.reconcile(lease, pin, state, token)).consumed) return this.finish(lease, pin, "consumed", state);
      } catch (reconciliationError) {
        if (reconciliationError instanceof FenceError) throw reconciliationError;
        return this.finish(lease, pin, transient(reconciliationError) && transient(error) &&
          state.attempts < MAX_ATTEMPTS ? "retry" : "review_required");
      }
      return this.finish(lease, pin, transient(error) && state.attempts < MAX_ATTEMPTS ? "retry" : "review_required");
    }
    return this.finish(lease, pin, "consumed", state);
  }

  private async finish(lease: Lease, pin: Readonly<WriterPin>, outcome: "consumed" | "review_required" | "retry",
    original?: ConsumptionIntegrity): Promise<WorkerResult> {
    // On the last normal attempt permit one final GET on a subsequent claim, never another POST.
    const changed = await this.store.finish(lease, outcome, outcome === "consumed" ? async (tx) => {
      const state = await readConsumptionIntegrity(tx, this.db, this.deployment, lease.purchaseId, this.clock, lease, { uid: this.store.targetUid(lease), pin });
      if (state.fingerprint !== original?.fingerprint) throw new VerificationError("review-required");
    } : undefined, pin);
    return changed ? outcome : "stale";
  }
}
