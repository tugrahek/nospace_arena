import { assertVerifiedIdentity } from "../verified_principal.js";
import type { VerifiedIdentityPrincipal } from "../verified_principal.js";
import { EnrollmentContractError } from "../lazy_enrollment.js";
import { LOCAL_IDENTITY_LIMITS } from "./config.js";
import { boundedIdentityOperation } from "./budget.js";
import type { LocalIdentityDatabase } from "./connection.js";
import { localIdentityTransaction } from "./transaction.js";

export interface LocalEnrollmentResult {
  readonly uid: string;
  readonly requestId: string;
  readonly gameAccountId: string;
  readonly ownershipRevision: string;
  readonly enrollmentId: string;
  readonly outcome: "enrolled" | "already_enrolled";
}
const opaque = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/u.test(v);

/** Explicit LOCAL enrollment only. Revalidates current registry/history, never grants financial auth. */
export async function enrollLocalIdentity(principal: VerifiedIdentityPrincipal, requestId: string,
  database: LocalIdentityDatabase, budgetMs: number = LOCAL_IDENTITY_LIMITS.maxBudgetMs): Promise<Readonly<LocalEnrollmentResult>> {
  assertVerifiedIdentity(principal);
  if (!opaque(requestId) || database.config.purpose !== "enroller") throw new EnrollmentContractError("invalid-request");
  return boundedIdentityOperation(budgetMs, async budget => {
    const result = await localIdentityTransaction(database, budget, async query => {
      assertVerifiedIdentity(principal);
      const r = await query("SELECT identity_local.enroll_prepared($1,$2) value", [principal.uid, requestId]);
      assertVerifiedIdentity(principal);
      return resultSnapshot(r.rows[0]?.value, principal.uid, requestId);
    });
    assertVerifiedIdentity(principal); return result;
  });
}

function resultSnapshot(value: unknown, uid: string, requestId: string): Readonly<LocalEnrollmentResult> {
  if (typeof value !== "object" || value === null) throw new EnrollmentContractError("outcome-unknown");
  const r = value as Record<string, unknown>;
  if (r.uid !== uid || r.requestId !== requestId || !opaque(r.gameAccountId) || !opaque(r.ownershipRevision) ||
      !opaque(r.enrollmentId) || (r.outcome !== "enrolled" && r.outcome !== "already_enrolled")) {
    throw new EnrollmentContractError("outcome-unknown");
  }
  return Object.freeze({ uid, requestId, gameAccountId: r.gameAccountId, ownershipRevision: r.ownershipRevision,
    enrollmentId: r.enrollmentId, outcome: r.outcome });
}
