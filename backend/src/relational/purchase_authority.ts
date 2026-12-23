import { assertGooglePrincipal } from "../auth.js";
import type { WalletPrincipal } from "../auth.js";
import { assertLocalPurchaseActor, LocalFinancialSession } from "../identity/local/financial_session.js";
import type { LocalPurchaseActor } from "../identity/local/financial_session.js";
import type { FinancialSession } from "./connection.js";

export type PurchaseActor = WalletPrincipal | LocalPurchaseActor;

/** Internal shared core only. Local capabilities are issued for exactly one guarded session. */
export function assertPurchaseActor(db: FinancialSession, actor: PurchaseActor): void {
  if (db instanceof LocalFinancialSession) assertLocalPurchaseActor(db,actor as LocalPurchaseActor);
  else assertGooglePrincipal(actor as WalletPrincipal);
}
