import { EnrollmentContractError } from "../lazy_enrollment.js";
import type { EnrollmentBudget } from "../lazy_enrollment.js";
import { LOCAL_IDENTITY_LIMITS } from "./config.js";

/** Wall deadline is paired with the existing transaction core's monotonic total budget. */
export function remainingIdentityBudget(budget: EnrollmentBudget): number {
  const left = budget.deadlineMs - Date.now();
  if (budget.maxAttempts !== 1 || !Number.isInteger(left) || left < 1 ||
      left > LOCAL_IDENTITY_LIMITS.maxBudgetMs || budget.signal.aborted) throw new EnrollmentContractError("outcome-unknown");
  return left;
}

/** One explicit attempt. Timeout/abort cannot prove rollback; exact-ID reconciliation is required. */
export async function boundedIdentityOperation<T>(ms: number, body: (budget: EnrollmentBudget) => Promise<T>): Promise<T> {
  if (!Number.isInteger(ms) || ms < 1 || ms > LOCAL_IDENTITY_LIMITS.maxBudgetMs) throw new EnrollmentContractError("invalid-request");
  const controller = new AbortController();
  const budget = Object.freeze({ deadlineMs: Date.now() + ms, maxAttempts: 1 as const, signal: controller.signal });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([Promise.resolve().then(() => body(budget)), new Promise<never>((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new EnrollmentContractError("outcome-unknown")); }, ms);
    })]);
    remainingIdentityBudget(budget); return result;
  } catch (error) {
    if (error instanceof EnrollmentContractError) throw error;
    throw new EnrollmentContractError("outcome-unknown");
  } finally { controller.abort(); clearTimeout(timer); }
}
