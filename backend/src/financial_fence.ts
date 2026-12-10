import { createHash } from "node:crypto";
import type { DocumentSnapshot, Firestore, Transaction } from "firebase-admin/firestore";
import type { WalletPrincipal } from "./auth.js";
import type { WalletDeployment } from "./verification_contracts.js";
import { assertShadowEmulator } from "./shadow_funding_snapshot.js";
import { checkFenceBudget, FenceError, fenceAssert, fenceCommand, fenceControl, fenceEnrollment,
  fenceEqual, fenceObservation, fenceReceipt, fenceRegistration, nextFenceControl } from "./financial_fence_contracts.js";
import type { FenceCommand, FenceControl, FenceEnrollment, FenceObservation, FencePin, FenceReceipt } from "./financial_fence_contracts.js";

const hash = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const size = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));
/** Opaque transaction-bound capability. Structural casts cannot manufacture one. */
export interface FenceTicket { readonly kind: "financial-fence-ticket"; readonly replay: boolean }
interface Pending {
  owner: FinancialFence; tx: Transaction; receipt: Readonly<FenceReceipt>; path: string; pair: readonly string[];
  replay: boolean; registration: boolean; enrollmentPath: string;
}
const tickets = new WeakMap<object, Pending>();
const preparedTransactions = new WeakSet<object>();

/** Emulator-only foundation. No existing writer imports this module; no production entry or cutover path. */
export class FinancialFence {
  readonly scope: string; readonly policy: string;
  readonly paths: Readonly<{ policyControl: string; policyRegistration: string; policyEnrollment: string;
    scopeControl: string; scopeRegistration: string; scopeEnrollment: string }>;
  private readonly principal: WalletPrincipal; private readonly deployment: WalletDeployment;
  constructor(private readonly db: Firestore, principal: WalletPrincipal, deployment: WalletDeployment) {
    assertShadowEmulator(db, principal, deployment); this.principal = principal; this.deployment = Object.freeze({ ...deployment });
    this.policy = hash(["nospace:financial-fence-policy:v1", deployment.projectId, deployment.environment]);
    this.scope = hash(["nospace:financial-fence-scope:v1", this.policy, principal.uid]);
    this.paths = Object.freeze({ policyControl: "shadowFinancialFencePolicy/control", policyRegistration: "shadowFinancialFencePolicy/registration",
      policyEnrollment: "shadowFinancialFencePolicy/enrollment", scopeControl: `shadowFinancialFenceScopes/${this.scope}`,
      scopeRegistration: `shadowFinancialFenceRegistrations/${this.scope}`, scopeEnrollment: `shadowFinancialFenceEnrollments/${this.scope}` });
    Object.freeze(this);
  }
  private guard(): void { assertShadowEmulator(this.db, this.principal, this.deployment); }
  private async run<T>(body: (tx: Transaction) => Promise<T>, readOnly = false): Promise<T> {
    this.guard();
    try { return await this.db.runTransaction(body, readOnly ? { readOnly: true } : { maxAttempts: 1 }); }
    catch (e) { if (e instanceof FenceError) throw e; throw new FenceError("unavailable"); }
  }
  private pair(a: DocumentSnapshot, b: DocumentSnapshot, enrollment: DocumentSnapshot,
    kind: FenceControl["kind"], identity: string): Readonly<FencePin> | null {
    fenceAssert(a.exists === b.exists && a.exists === enrollment.exists);
    if (!a.exists) return null;
    const control = fenceControl(a.data()); const registered = fenceControl(b.data());
    fenceAssert(control.kind === kind && control.identity === identity && fenceEqual(control, registered));
    const sentinel = fenceRegistration(enrollment.data());
    fenceAssert(fenceEqual(sentinel, this.registration(control)));
    fenceAssert(a.updateTime && b.updateTime && a.updateTime.isEqual(b.updateTime));
    const revision = `${a.updateTime.seconds}:${String(a.updateTime.nanoseconds).padStart(9, "0")}`;
    return Object.freeze({ control, revision });
  }
  private registration(c: Readonly<FenceControl>) {
    return fenceRegistration({ format: 1, kind: c.kind, identity: c.identity,
      registrationId: c.registrationId, policyRegistrationId: c.policyRegistrationId });
  }
  private async read(tx: Transaction): Promise<Readonly<FenceObservation>> {
    this.guard();
    const paths = [this.paths.policyControl, this.paths.policyRegistration, this.paths.policyEnrollment,
      this.paths.scopeControl, this.paths.scopeRegistration, this.paths.scopeEnrollment];
    const docs = await tx.getAll(...paths.map((p) => this.db.doc(p)));
    for (const doc of docs) if (doc.exists) checkFenceBudget(6, 0, size(doc.data()), 0);
    const policy = this.pair(docs[0]!, docs[1]!, docs[2]!, "policy", this.policy);
    const scope = this.pair(docs[3]!, docs[4]!, docs[5]!, "scope", this.scope);
    fenceAssert(!scope || (policy && scope.control.policyRegistrationId === policy.control.registrationId));
    return Object.freeze({ policy, scope });
  }
  private context(value: Readonly<FenceObservation>): void {
    fenceAssert(!value.policy || (value.policy.control.kind === "policy" && value.policy.control.identity === this.policy), "invalid");
    fenceAssert(!value.scope || (value.scope.control.kind === "scope" && value.scope.control.identity === this.scope), "invalid");
    fenceAssert(!value.scope || value.scope.control.policyRegistrationId === value.policy?.control.registrationId, "invalid");
  }
  /** Explicit enrollment survives restarts outside this mutable store; registered absence always rejects. */
  async observe(input: FenceEnrollment): Promise<Readonly<FenceObservation>> {
    const enrolled = fenceEnrollment(input);
    return this.run(async (tx) => {
      const current = await this.read(tx);
      fenceAssert((current.policy?.control.registrationId ?? null) === enrolled.policy &&
        (current.scope?.control.registrationId ?? null) === enrolled.scope, "stale");
      return current;
    }, true);
  }
  /** Transaction-local enrollment/CAS validation for historical reads; frozen mode grants no new writes. */
  async inspect(tx: Transaction, input: FenceEnrollment, observation: FenceObservation): Promise<void> {
    const enrolled = fenceEnrollment(input); const expected = fenceObservation(observation); this.context(expected);
    const current = await this.read(tx);
    fenceAssert((current.policy?.control.registrationId ?? null) === enrolled.policy &&
      (current.scope?.control.registrationId ?? null) === enrolled.scope && fenceEqual(current, expected), "stale");
  }
  /** Future participants must call inside their financial transaction, never authorize from observe(). */
  async check(tx: Transaction, input: FenceObservation): Promise<void> {
    const expected = fenceObservation(input); this.context(expected);
    const current = await this.read(tx); fenceAssert(fenceEqual(current, expected), "stale");
    fenceAssert((!current.policy || current.policy.control.mode === "v1") &&
      (!current.scope || current.scope.control.mode === "v1"), "frozen");
  }
  private target(command: Readonly<FenceCommand>): "policy" | "scope" {
    return command.kind === "register-policy" || command.kind === "policy-mode" ? "policy" : "scope";
  }
  private receiptPath(command: Readonly<FenceCommand>): string {
    return this.target(command) === "policy" ? `shadowFinancialFencePolicyReceipts/${command.requestId}` :
      `${this.paths.scopeControl}/receipts/${command.requestId}`;
  }
  private allow(current: Readonly<FenceObservation>, command: Readonly<FenceCommand>): void {
    if (command.kind === "register-policy") fenceAssert(!current.policy && !current.scope, "stale");
    else fenceAssert(current.policy, "stale");
    if (command.kind === "register-scope") fenceAssert(!current.scope && current.policy?.control.mode === "v1", "frozen");
    if (command.kind === "scope-mode" || command.kind === "invalidate") fenceAssert(current.scope, "stale");
    if (command.kind === "scope-mode" && command.mode === "v1") fenceAssert(current.policy?.control.mode === "v1", "frozen");
  }
  private retained(current: Readonly<FencePin> | null, prior: Readonly<FenceControl> | null): void {
    if (prior) fenceAssert(current && current.control.registrationId === prior.registrationId &&
      current.control.epoch >= prior.epoch && current.control.eligibilityVersion >= prior.eligibilityVersion, "stale");
  }
  private replay(raw: unknown, expected: Readonly<FenceObservation>, command: Readonly<FenceCommand>,
    current: Readonly<FenceObservation>): Readonly<FenceReceipt> {
    const r = fenceReceipt(raw); this.context(r.before);
    const target = this.target(command); const identity = target === "policy" ? this.policy : this.scope;
    fenceAssert(r.identity === identity && fenceEqual(r.command, command) && fenceEqual(r.before, expected), "stale");
    this.allow(r.before, command);
    fenceAssert(fenceEqual(r.after, nextFenceControl(r.before[target]?.control ?? null, command, identity, r.before.policy?.control.registrationId)));
    this.retained(current.policy, target === "policy" ? r.after : r.before.policy?.control ?? null);
    this.retained(current.scope, target === "scope" ? r.after : r.before.scope?.control ?? null);
    return r;
  }
  /** Read/validate/CAS preparation; all caller evidence reads must precede apply(). No external effects. */
  async prepare(tx: Transaction, observation: FenceObservation, input: FenceCommand): Promise<Readonly<FenceTicket>> {
    fenceAssert(!preparedTransactions.has(tx), "invalid"); preparedTransactions.add(tx);
    const expected = fenceObservation(observation); const command = fenceCommand(input); this.context(expected);
    const current = await this.read(tx); const path = this.receiptPath(command); const saved = await tx.get(this.db.doc(path));
    if (saved.exists) checkFenceBudget(7, 0, size(saved.data()), 0);
    const target = this.target(command); const identity = target === "policy" ? this.policy : this.scope;
    let receipt: Readonly<FenceReceipt>;
    if (saved.exists) receipt = this.replay(saved.data(), expected, command, current);
    else {
      fenceAssert(fenceEqual(current, expected), "stale"); this.allow(current, command);
      const after = nextFenceControl(current[target]?.control ?? null, command, identity, current.policy?.control.registrationId);
      receipt = fenceReceipt({ format: 1, identity, command, before: current, after });
    }
    const pair = target === "policy" ? [this.paths.policyControl, this.paths.policyRegistration] :
      [this.paths.scopeControl, this.paths.scopeRegistration];
    const registration = command.kind.startsWith("register-");
    const enrollmentPath = target === "policy" ? this.paths.policyEnrollment : this.paths.scopeEnrollment;
    const writes = saved.exists ? 0 : registration ? 4 : 3;
    const documentBytes = Math.max(size(receipt), size(receipt.after));
    const requestBytes = size(receipt) + 2 * size(receipt.after) + (registration ? size(this.registration(receipt.after)) : 0) +
      [...pair, path, ...(registration ? [enrollmentPath] : [])].reduce((n, p) => n + Buffer.byteLength(p), 0);
    checkFenceBudget(7, writes, documentBytes, requestBytes);
    const ticket = Object.freeze({ kind: "financial-fence-ticket" as const, replay: saved.exists });
    tickets.set(ticket, { owner: this, tx, receipt, path, pair, replay: saved.exists, registration, enrollmentPath });
    return ticket;
  }
  /** Synchronous single-use commit participant; forged/cross-transaction tickets cannot stage writes. */
  apply(tx: Transaction, ticket: Readonly<FenceTicket>): Readonly<FenceReceipt> {
    this.guard(); const pending = tickets.get(ticket);
    fenceAssert(pending && pending.owner === this && pending.tx === tx, "invalid"); tickets.delete(ticket);
    if (!pending.replay) {
      for (const path of pending.pair) {
        const ref = this.db.doc(path);
        if (pending.registration) tx.create(ref, pending.receipt.after); else tx.set(ref, pending.receipt.after);
      }
      if (pending.registration) tx.create(this.db.doc(pending.enrollmentPath), this.registration(pending.receipt.after));
      tx.create(this.db.doc(pending.path), pending.receipt);
    }
    return pending.receipt;
  }
  /** Single-attempt local transition. Lost acknowledgements reconcile by the same request/body; never auto-retry. */
  async change(observation: FenceObservation, input: FenceCommand): Promise<Readonly<FenceReceipt>> {
    const expected = fenceObservation(observation); const command = fenceCommand(input);
    return this.run(async (tx) => this.apply(tx, await this.prepare(tx, expected, command)));
  }
}
