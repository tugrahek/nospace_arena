import { assertGooglePrincipal } from "../auth.js";
import type { WalletPrincipal } from "../auth.js";
import type { FinancialSession } from "./connection.js";
import type { PlayClient } from "../play_client.js";
import type { KeyWrapper } from "../token_store.js";
import { PurchaseCore } from "./purchase_core.js";

/** Existing Google-only public entry. No caller-supplied authorization policy. */
export class RelationalPurchases {
  private readonly core: PurchaseCore;
  constructor(db: FinancialSession, play: Pick<PlayClient,"getPurchase">, keys: KeyWrapper) {
    this.core = new PurchaseCore(db,play,keys);
  }
  /** Retains original Google-only binding authorization. */
  async binding(principal: WalletPrincipal) {
    assertGooglePrincipal(principal); return this.core.binding(principal);
  }
  /** Retains original Google-only checkout authorization. */
  async intent(principal: WalletPrincipal, sku: string) {
    assertGooglePrincipal(principal); return this.core.intent(principal,sku);
  }
  /** Retains original Google-only verification/credit authorization. */
  async verifyAndCredit(principal: WalletPrincipal, intentId: string, token: string) {
    assertGooglePrincipal(principal); return this.core.verifyAndCredit(principal,intentId,token);
  }
}
