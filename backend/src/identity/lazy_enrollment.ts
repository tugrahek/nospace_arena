import { assertVerifiedIdentity } from "./verified_principal.js";
import type { VerifiedIdentityPrincipal } from "./verified_principal.js";

export type EnrollmentReason = "purchase_preparation" | "pending_purchase_recovery";
export interface EnrollmentRequest { readonly requestId: string; readonly reason: EnrollmentReason }

/** Positive authoritative game-account evidence, never inferred from a missing financial row. */
export interface GameAccountOwnership {
  readonly uid: string;
  readonly gameAccountId: string;
  readonly ownershipRevision: string;
  readonly enrollmentId: string;
  readonly ownership: "verified_game_account";
  readonly financialState: "eligible_new" | "enrolled";
}

/** Immutable durable journal entry. This is not an enrollment execution capability. */
export interface EnrollmentReceipt extends EnrollmentRequest {
  readonly uid: string;
  readonly gameAccountId: string;
  readonly ownershipRevision: string;
  readonly enrollmentId: string;
}
export interface EnrollmentPreparation {
  readonly state: "enrollment_required" | "already_enrolled";
  readonly receipt: Readonly<EnrollmentReceipt>;
}

/** All methods are scoped to the transaction's UID. Unknown/absent ownership must return null. */
export interface EnrollmentJournalTransaction {
  readOwnership(): Promise<GameAccountOwnership | null>;
  readRequest(requestId: string): Promise<EnrollmentReceipt | null>;
  createRequest(receipt: Readonly<EnrollmentReceipt>): Promise<void>;
}
export interface EnrollmentBudget {
  readonly deadlineMs: number;
  readonly maxAttempts: 1;
  readonly signal: AbortSignal;
}
/** Trusted, separately qualified port: SERIALIZABLE, atomic create-only journal, no callback retry.
 * Recheck abort/deadline before commit; lock/statement/acquire timeouts must share this budget.
 * A commit transport failure is UNKNOWN. There is intentionally no production/SQL implementation.
 */
export interface EnrollmentJournal {
  transaction<T>(uid: string, budget: EnrollmentBudget,
    body: (tx: EnrollmentJournalTransaction) => Promise<T>): Promise<T>;
}

export class EnrollmentContractError extends Error {
  constructor(readonly code: "invalid-request" | "ownership-unverified" | "identity-conflict" |
    "enrollment-conflict" | "outcome-unknown") { super(code); this.name = "EnrollmentContractError"; }
}
const MAX_BUDGET_MS = 1000;
const opaque = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const fail = (code: EnrollmentContractError["code"]): never => { throw new EnrollmentContractError(code); };

function requestSnapshot(value: unknown): Readonly<EnrollmentRequest> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return fail("invalid-request");
  const r = value as Record<string, unknown>;
  if (Object.keys(r).sort().join(",") !== "reason,requestId" || !opaque(r.requestId) ||
      (r.reason !== "purchase_preparation" && r.reason !== "pending_purchase_recovery")) return fail("invalid-request");
  return Object.freeze({ requestId: r.requestId, reason: r.reason });
}

function ownershipSnapshot(value: GameAccountOwnership | null, uid: string): Readonly<GameAccountOwnership> {
  if (!value || value.ownership !== "verified_game_account") return fail("ownership-unverified");
  if (value.uid !== uid) return fail("identity-conflict");
  if (![value.gameAccountId, value.ownershipRevision, value.enrollmentId].every(opaque) ||
      (value.financialState !== "eligible_new" && value.financialState !== "enrolled")) return fail("ownership-unverified");
  return Object.freeze({ uid, gameAccountId: value.gameAccountId, ownershipRevision: value.ownershipRevision,
    enrollmentId: value.enrollmentId, ownership: value.ownership, financialState: value.financialState });
}

/** Explicit financial need only. No activation, account creation, purchase, wallet read or transfer.
 * Persisting a preparation is the entire contract; a privileged executor requires separate approval.
 */
export async function prepareLazyEnrollment(principal: VerifiedIdentityPrincipal, input: unknown,
  journal: EnrollmentJournal, budgetMs = MAX_BUDGET_MS): Promise<Readonly<EnrollmentPreparation>> {
  assertVerifiedIdentity(principal);
  const request = requestSnapshot(input);
  if (!Number.isInteger(budgetMs) || budgetMs < 1 || budgetMs > MAX_BUDGET_MS) return fail("invalid-request");
  const controller = new AbortController();
  const budget = Object.freeze({ deadlineMs: Date.now() + budgetMs, maxAttempts: 1 as const, signal: controller.signal });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      Promise.resolve().then(() => journal.transaction(principal.uid, budget,
        tx => prepareInTransaction(principal, request, tx, budget))),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new EnrollmentContractError("outcome-unknown")); }, budgetMs);
      }),
    ]);
    assertCurrent(principal, budget);
    return result;
  } catch (error) {
    if (error instanceof EnrollmentContractError) throw error;
    return fail("outcome-unknown");
  } finally {
    controller.abort();
    clearTimeout(timer);
  }
}

function assertCurrent(principal: VerifiedIdentityPrincipal, budget: EnrollmentBudget): void {
  assertVerifiedIdentity(principal);
  if (budget.signal.aborted || Date.now() >= budget.deadlineMs) fail("outcome-unknown");
}

async function prepareInTransaction(principal: VerifiedIdentityPrincipal, request: Readonly<EnrollmentRequest>,
  tx: EnrollmentJournalTransaction, budget: EnrollmentBudget): Promise<Readonly<EnrollmentPreparation>> {
  assertCurrent(principal, budget);
  const owner = ownershipSnapshot(await tx.readOwnership(), principal.uid);
  const receipt = Object.freeze({ ...request, uid: principal.uid, gameAccountId: owner.gameAccountId,
    ownershipRevision: owner.ownershipRevision, enrollmentId: owner.enrollmentId });
  const previous = await tx.readRequest(request.requestId);
  assertCurrent(principal, budget);
  if (previous && (Object.keys(receipt) as (keyof EnrollmentReceipt)[]).some(key => previous[key] !== receipt[key])) {
    return fail("enrollment-conflict");
  }
  if (request.reason === "pending_purchase_recovery" && owner.financialState !== "enrolled") return fail("ownership-unverified");
  if (!previous) await tx.createRequest(receipt);
  assertCurrent(principal, budget);
  return Object.freeze({ state: owner.financialState === "enrolled" ? "already_enrolled" : "enrollment_required", receipt });
}
