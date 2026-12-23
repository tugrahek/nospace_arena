import { metrics, transaction } from "../../relational/connection.js";
import type { QueryResult } from "pg";
import { EnrollmentContractError } from "../lazy_enrollment.js";
import type { EnrollmentBudget } from "../lazy_enrollment.js";
import type { LocalIdentityDatabase } from "./connection.js";
import { remainingIdentityBudget } from "./budget.js";

export type IdentityQuery = (text: string, values: unknown[]) => Promise<QueryResult>;
const DOMAIN_ERRORS = new Set(["invalid-request", "ownership-unverified", "identity-conflict", "enrollment-conflict"]);

/** Reuses the unchanged SERIALIZABLE core, one callback, rollback and COMMIT-UNKNOWN policy. */
export async function localIdentityTransaction<T>(database: LocalIdentityDatabase, budget: EnrollmentBudget,
  body: (query: IdentityQuery) => Promise<T>): Promise<T> {
  const m = metrics(remainingIdentityBudget(budget));
  let domain: EnrollmentContractError | undefined;
  try {
    return await transaction({ connect: x => database.connect(x, budget) }, m, async client => {
      remainingIdentityBudget(budget);
      const query: IdentityQuery = async (text, values) => {
        remainingIdentityBudget(budget);
        try { return await client.query(text, values); }
        catch (error) { domain = domainError(error); throw error; }
      };
      try { const result = await body(query); remainingIdentityBudget(budget); return result; }
      catch (error) { if (error instanceof EnrollmentContractError) domain = error; throw error; }
    });
  } catch {
    if (m.disposition === "aborted" && domain) throw domain;
    throw new EnrollmentContractError("outcome-unknown");
  }
}

function domainError(value: unknown): EnrollmentContractError | undefined {
  if (typeof value === "object" && value !== null && "code" in value && value.code === "P0001" &&
      "message" in value && typeof value.message === "string" && DOMAIN_ERRORS.has(value.message)) {
    return new EnrollmentContractError(value.message as EnrollmentContractError["code"]);
  }
  return undefined;
}
