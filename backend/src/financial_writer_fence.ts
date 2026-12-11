import { createHash } from "node:crypto";
import type { DocumentSnapshot, Firestore, Transaction } from "firebase-admin/firestore";
import type { WalletPrincipal } from "./auth.js";
import { isOpaqueId } from "./verification_contracts.js";
import type { WalletDeployment } from "./verification_contracts.js";
import { assertShadowEmulator } from "./shadow_funding_snapshot.js";
import { FinancialFence } from "./financial_fence.js";
import type { FenceTicket } from "./financial_fence.js";
import { fenceAssert, fenceEnrollment, fenceEqual, fenceObservation } from "./financial_fence_contracts.js";
import type { FenceControl, FenceEnrollment, FenceObservation } from "./financial_fence_contracts.js";

/** Opaque server composition handles; JSON, casts and request fields confer no provenance. */
export interface WriterEnrollment { readonly kind: "writer-enrollment" }
export interface WriterPin { readonly kind: "writer-pin" }
export interface WriterMutation { readonly kind: "writer-mutation" }
interface Enrollment {
  readonly db: Firestore; readonly uid: string; readonly principal: WalletPrincipal;
  readonly deployment: Readonly<WalletDeployment>; readonly enrollment: Readonly<FenceEnrollment>; readonly fence: FinancialFence;
}
interface Pinned { readonly owner: Enrollment; readonly observation: Readonly<FenceObservation> }
const enrollments = new WeakMap<object, Readonly<Enrollment>>();
const installed = new WeakMap<Firestore, Map<string, Readonly<Enrollment>>>();
const pins = new WeakMap<object, Readonly<Pinned>>();
const mutations = new WeakMap<object, { readonly tx: Transaction; readonly pin: Readonly<Pinned>; readonly ticket: Readonly<FenceTicket> | null }>();

/** Synthetic trusted bootstrap only. No endpoint, production issuer or inference from database absence. */
export function issueWriterEnrollment(db: Firestore, principal: WalletPrincipal, deployment: WalletDeployment,
  input: FenceEnrollment): Readonly<WriterEnrollment> {
  assertShadowEmulator(db, principal, deployment); const enrollment = fenceEnrollment(input);
  const owner = Object.freeze({ db, uid: principal.uid, principal, deployment: Object.freeze({ ...deployment }),
    enrollment, fence: new FinancialFence(db, principal, deployment) });
  const capability = Object.freeze({ kind: "writer-enrollment" as const }); enrollments.set(capability, owner); return capability;
}
/** One immutable enrollment per DB/UID lifetime. No replace, downgrade, uninstall or optional legacy default. */
export function installWriterEnrollment(db: Firestore, capability: Readonly<WriterEnrollment>): void {
  const owner = enrollments.get(capability); fenceAssert(owner && owner.db === db, "invalid");
  assertShadowEmulator(db, owner.principal, owner.deployment);
  const scopes = installed.get(db) ?? new Map<string, Readonly<Enrollment>>();
  fenceAssert(!scopes.has(owner.uid) || scopes.get(owner.uid) === owner, "invalid");
  scopes.set(owner.uid, owner); installed.set(db, scopes);
}
function enrollmentFor(db: Firestore, uid: string, environment: string): Readonly<Enrollment> {
  const owner = installed.get(db)?.get(uid); fenceAssert(owner && owner.deployment.environment === environment, "invalid");
  assertShadowEmulator(db, owner.principal, owner.deployment); return owner;
}
function pinned(value: Readonly<WriterPin>): Readonly<Pinned> {
  const pin = pins.get(value); fenceAssert(pin, "invalid");
  fenceAssert(enrollmentFor(pin.owner.db, pin.owner.uid, pin.owner.deployment.environment) === pin.owner, "invalid"); return pin;
}
/** Pins are captured before the financial transaction; acquisition costs six separate metadata reads. */
export async function pinWriter(db: Firestore, uid: string, environment: string, supplied?: Readonly<WriterPin>): Promise<Readonly<WriterPin>> {
  const owner = enrollmentFor(db, uid, environment);
  if (supplied !== undefined) { fenceAssert(pinned(supplied).owner === owner, "invalid"); return supplied; }
  const observation = await owner.fence.observe(owner.enrollment);
  const value = Object.freeze({ kind: "writer-pin" as const }); pins.set(value, Object.freeze({ owner, observation })); return value;
}
/** Keep original V1 SDK retries only for explicitly unregistered scopes. Registered calls never auto-refresh stale pins. */
export function writerOptions(value: Readonly<WriterPin>): { maxAttempts: number } {
  return { maxAttempts: pinned(value).owner.enrollment.scope === null ? 5 : 1 };
}
/** Read-only business replay/no-op validates registered presence and exact pins, even while frozen or at counter exhaustion. */
export async function inspectWriter(tx: Transaction, value: Readonly<WriterPin>): Promise<void> {
  const pin = pinned(value); await pin.owner.fence.inspect(tx, pin.owner.enrollment, pin.observation);
}
/** Prepare exactly once after all business reads; freeze gates are stronger than the administrative invalidate operation. */
export async function prepareWriterMutation(tx: Transaction, value: Readonly<WriterPin>,
  operation: "credit" | "paid-unlock" | "account-binding" | "checkout-intent" | "checkout-claim" | "token-persist" | "funding-migration" | "worker-claim" | "worker-retry" | "worker-consumed" | "worker-review", businessId: string): Promise<Readonly<WriterMutation>> {
  const pin = pinned(value); const { owner, observation } = pin;
  fenceAssert((!observation.policy || observation.policy.control.mode === "v1") &&
    (!observation.scope || observation.scope.control.mode === "v1"), "frozen");
  let ticket: Readonly<FenceTicket> | null = null;
  if (owner.enrollment.scope === null) await owner.fence.check(tx, observation);
  else {
    const requestId = createHash("sha256").update(JSON.stringify(["nospace:financial-writer:v1", owner.fence.scope, operation, businessId])).digest("hex");
    ticket = await owner.fence.prepare(tx, observation, { kind: "invalidate", requestId });
    fenceAssert(!ticket.replay, "corrupt");
  }
  const result = Object.freeze({ kind: "writer-mutation" as const }); mutations.set(result, { tx, pin, ticket }); return result;
}
/** Atomically stage version/invalidation watermark and fence receipt alongside business writes. Never use a replay for a new effect. */
export function applyWriterMutation(tx: Transaction, value: Readonly<WriterMutation>): Readonly<WriterContinuation> {
  const mutation = mutations.get(value); fenceAssert(mutation && mutation.tx === tx, "invalid");
  enrollmentFor(mutation.pin.owner.db, mutation.pin.owner.uid, mutation.pin.owner.deployment.environment);
  mutations.delete(value);
  const after = mutation.ticket ? mutation.pin.owner.fence.apply(tx, mutation.ticket).after : null;
  const result = Object.freeze({ kind: "writer-continuation" as const });
  continuations.set(result, Object.freeze({ pin: mutation.pin, after })); return result;
}

/** Opaque, process-local trusted job authority. Never derive it from purchase/outbox fields. */
export interface WorkerTarget { readonly kind: "worker-target" }
export type WorkerTargets = (purchaseId: string) => Readonly<WorkerTarget> | undefined;
export interface WriterContinuation { readonly kind: "writer-continuation" }
const targets = new WeakMap<object, Readonly<{ owner: Enrollment; purchaseId: string }>>();
const jobOwners = new WeakMap<Firestore, Map<string, Readonly<Enrollment>>>();
const continuations = new WeakMap<object, Readonly<{ pin: Pinned; after: Readonly<FenceControl> | null }>>();

/** Synthetic server composition only; immutable enrollment and job ownership survive only this DB lifetime. */
export function issueWorkerTarget(db: Firestore, principal: WalletPrincipal, deployment: WalletDeployment,
  purchaseId: string): Readonly<WorkerTarget> {
  assertShadowEmulator(db, principal, deployment); fenceAssert(isOpaqueId(purchaseId), "invalid");
  const owner = enrollmentFor(db, principal.uid, deployment.environment);
  const jobs = jobOwners.get(db) ?? new Map<string, Readonly<Enrollment>>();
  fenceAssert(!jobs.has(purchaseId) || jobs.get(purchaseId) === owner, "invalid");
  jobs.set(purchaseId, owner); jobOwners.set(db, jobs);
  const value = Object.freeze({ kind: "worker-target" as const });
  targets.set(value, Object.freeze({ owner, purchaseId })); return value;
}
/** Validate provenance and the exact DB/environment/job scope, including explicit legacy enrollment. */
export function workerTargetUid(db: Firestore, environment: string, purchaseId: string, target: Readonly<WorkerTarget>): string {
  const job = targets.get(target); fenceAssert(job && job.purchaseId === purchaseId && job.owner.db === db, "invalid");
  fenceAssert(enrollmentFor(db, job.owner.uid, environment) === job.owner, "invalid"); return job.owner.uid;
}
/** Bridge to the existing exact CAS and V1 mode gate; historical inspect alone grants no dispatch authority. */
export async function checkWriterDispatch(tx: Transaction, value: Readonly<WriterPin>): Promise<void> {
  const pin = pinned(value); await pin.owner.fence.check(tx, pin.observation);
}
/** Observe only the expected successor of this successful claim, never silently adopt a fresh fence. */
export async function pinWorkerExecution(db: Firestore, environment: string, purchaseId: string,
  target: Readonly<WorkerTarget>, continuation: Readonly<WriterContinuation>): Promise<Readonly<WriterPin>> {
  const uid = workerTargetUid(db, environment, purchaseId, target); const expected = continuations.get(continuation);
  fenceAssert(expected && expected.pin.owner === enrollmentFor(db, uid, environment), "invalid");
  const value = await pinWriter(db, uid, environment); const current = pinned(value).observation;
  fenceAssert(fenceEqual(current.policy, expected.pin.observation.policy), "stale");
  if (expected.after) {
    fenceAssert(current.scope && fenceEqual(current.scope.control, expected.after) &&
      current.scope.revision !== expected.pin.observation.scope?.revision, "stale");
  } else fenceAssert(fenceEqual(current.scope, expected.pin.observation.scope), "stale");
  return value;
}
/** The claim wrote this outbox and the successor scope pair in one commit: their SDK revisions must match.
 * This closes identical-control rewrites between claim and pin acquisition without an additional read.
 */
export function inspectWorkerContinuation(value: Readonly<WriterPin>, doc: DocumentSnapshot): void {
  const observation = pinned(value).observation;
  if (observation.scope) {
    const revision = doc.updateTime && `${doc.updateTime.seconds}:${String(doc.updateTime.nanoseconds).padStart(9, "0")}`;
    fenceAssert(revision === observation.scope.revision, "stale");
  }
}

/** Export evidence only from an installed opaque capability; durable JSON never creates a pin.
 * A resumed reader compares every field/revision with its newly acquired trusted pin, never refreshes C. */
export function registeredWriterObservation(value: Readonly<WriterPin>, expected?: Readonly<FenceObservation>): Readonly<FenceObservation> {
  const pin = pinned(value); const observation = pin.observation;
  fenceAssert(pin.owner.enrollment.policy && pin.owner.enrollment.scope && observation.policy && observation.scope, "invalid");
  fenceAssert(observation.policy.control.mode === "v1" && observation.scope.control.mode === "v1", "frozen");
  if (expected !== undefined) fenceAssert(fenceEqual(observation, fenceObservation(expected)), "stale");
  return observation;
}
