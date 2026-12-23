import { assertGooglePrincipal } from "../auth.js";
import type { WalletPrincipal } from "../auth.js";
import type { TrustedPurchaseResult } from "../credit.js";
import type { FinancialSession } from "./connection.js";
import { creditCore } from "./credit_core.js";

/** Existing Google-only entry; guest capability is never accepted by this wrapper. */
export async function credit(db: FinancialSession, principal: WalletPrincipal, verified: TrustedPurchaseResult) {
  assertGooglePrincipal(principal); return creditCore(db,principal,verified);
}
