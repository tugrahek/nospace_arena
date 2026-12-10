import { createHash } from "node:crypto";
import type { Firestore, Transaction } from "firebase-admin/firestore";
import type { WalletPrincipal } from "./auth.js";
import type { WalletDeployment } from "./verification_contracts.js";
import { assertShadowEmulator } from "./shadow_funding_snapshot.js";
import { FinancialFence } from "./financial_fence.js";
import type { FenceTicket } from "./financial_fence.js";
import { fenceAssert, fenceEnrollment } from "./financial_fence_contracts.js";
import type { FenceEnrollment, FenceObservation } from "./financial_fence_contracts.js";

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
  operation: "credit" | "paid-unlock" | "account-binding" | "checkout-intent" | "checkout-claim" | "token-persist" | "funding-migration", businessId: string): Promise<Readonly<WriterMutation>> {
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
export function applyWriterMutation(tx: Transaction, value: Readonly<WriterMutation>): void {
  const mutation = mutations.get(value); fenceAssert(mutation && mutation.tx === tx, "invalid");
  enrollmentFor(mutation.pin.owner.db, mutation.pin.owner.uid, mutation.pin.owner.deployment.environment);
  mutations.delete(value);
  if (mutation.ticket) mutation.pin.owner.fence.apply(tx, mutation.ticket);
}
