import { Timestamp } from "firebase-admin/firestore";
import type { Firestore } from "firebase-admin/firestore";
import { requireGooglePrincipal } from "./auth.js";
import type { TokenVerifier } from "./auth.js";
import { getCheckoutIntent, claimCheckoutIntent } from "./account_binding.js";
import { ANDROID_PACKAGE, COIN_PACKS, requireCoinPack } from "./catalog.js";
import { CreditError, creditVerifiedPurchase, readExistingCredit } from "./credit.js";
import type { CreditResult } from "./credit.js";
import { PlayClient } from "./play_client.js";
import { verifyPlayResponse } from "./play_verifier.js";
import { purchaseIdentity } from "./purchase_identity.js";
import { persistPurchaseToken, resolvePurchaseToken } from "./token_store.js";
import type { KeyWrapper, TokenContext } from "./token_store.js";
import { assertDeployment, isOpaqueId, isRecord, VerificationError } from "./verification_contracts.js";
import type { WalletDeployment } from "./verification_contracts.js";

export interface PurchaseClaim {
  readonly authorization: unknown;
  readonly intentId: string;
  readonly sku: string;
  readonly purchaseToken: string;
}
export type FulfillmentResult = { readonly outcome: "pending" | "cancelled" | "review" } |
  { readonly outcome: "credited" | "already_credited"; readonly credit: CreditResult };

/** Internal coordinator. Dependencies and environment are server-owned, never request data. */
export class PurchaseCreditService {
  private readonly deployment: WalletDeployment;
  constructor(private readonly db: Firestore, private readonly auth: TokenVerifier,
    private readonly play: PlayClient, private readonly keys: KeyWrapper, deployment: WalletDeployment) {
    assertDeployment(db, deployment);
    this.deployment = Object.freeze({ ...deployment });
  }

  /** Sanitizes operational errors; authentication errors contain no token details. */
  async verifyAndCredit(claim: PurchaseClaim): Promise<FulfillmentResult> {
    if (!isRecord(claim) || Object.keys(claim).some((key) =>
      !["authorization", "intentId", "sku", "purchaseToken"].includes(key)) || !isOpaqueId(claim.intentId) ||
      typeof claim.sku !== "string" || !Object.hasOwn(COIN_PACKS, claim.sku)) {
      throw new VerificationError("invalid-request");
    }
    // Snapshot request strings before the first await: verification and credit
    // must never refer to different tokens after caller-side object mutation.
    claim = Object.freeze({ authorization: claim.authorization, intentId: claim.intentId,
      sku: claim.sku, purchaseToken: claim.purchaseToken });
    const principal = await requireGooglePrincipal(claim.authorization, this.auth);
    try {
      const pack = requireCoinPack(claim.sku, 1);
      const intent = await getCheckoutIntent(this.db, principal, claim.intentId, pack.sku, this.deployment);
      const decision = verifyPlayResponse(await this.play.getPurchase(claim.purchaseToken), {
        sku: pack.sku, environment: this.deployment.environment,
        accountBinding: intent.accountBinding, intentBinding: intent.intentId,
      }, Timestamp.now());
      if (decision.state !== "purchased") return { outcome: decision.state };
      const context: TokenContext = { purchaseId: purchaseIdentity(ANDROID_PACKAGE, claim.purchaseToken),
        uid: principal.uid, packageName: ANDROID_PACKAGE, sku: pack.sku, environment: this.deployment.environment };
      if (intent.purchaseId !== undefined && intent.purchaseId !== context.purchaseId) return { outcome: "review" };
      const existing = await readExistingCredit(this.db, principal, this.deployment, context, intent.accountBinding);
      if (existing) {
        if (existing.status !== "credited" || existing.walletStatus !== "active") return { outcome: "review" };
        if (await resolvePurchaseToken(this.db, principal, this.deployment, context, this.keys) !== claim.purchaseToken) {
          throw new VerificationError("token-unavailable");
        }
        return { outcome: "already_credited", credit: existing.credit };
      }
      if (decision.consumed || decision.deadlineAt.toMillis() <= Date.now()) return { outcome: "review" };
      await claimCheckoutIntent(this.db, principal, intent.intentId, pack.sku, this.deployment,
        context.purchaseId, decision.completedAt);
      await persistPurchaseToken(this.db, principal, this.deployment, context, claim.purchaseToken, this.keys);
      if (decision.deadlineAt.toMillis() <= Date.now()) return { outcome: "review" };
      const credit = await creditVerifiedPurchase(this.db, { ...context, purchaseToken: claim.purchaseToken,
        quantity: 1, accountBinding: intent.accountBinding, purchaseState: "purchased", verifiedAt: Timestamp.now(),
        acknowledgementDeadlineAt: decision.deadlineAt });
      return { outcome: "credited", credit };
    } catch (error) {
      if (error instanceof VerificationError) {
        if (error.code === "review-required" || error.code === "ownership-conflict") return { outcome: "review" };
        throw error;
      }
      if (error instanceof CreditError) return { outcome: "review" };
      throw new VerificationError("play-unavailable");
    }
  }
}
