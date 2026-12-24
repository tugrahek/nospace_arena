import { randomBytes } from "node:crypto";
import { ANDROID_PACKAGE } from "../catalog.js";
import { purchaseIdentity } from "../purchase_identity.js";
import type { KeyWrapper } from "../token_store.js";
import { isRecord } from "../verification_contracts.js";
import { LocalRemoveAdsSession } from "./session.js";
import { verifyRemoveAds } from "./verifier.js";
import { protect } from "./token.js";
import { opaque, tokenValue, RemoveAdsError } from "./contracts.js";
import type { AdsIntent, AdsSource, Entitlement } from "./contracts.js";
import type { RemoveAdsPlay } from "./play.js";

/** No production route. Only an already enrolled, positive-owner local session may enter. */
export class LocalRemoveAdsService {
  constructor(readonly session: LocalRemoveAdsSession, private readonly play: Pick<RemoveAdsPlay,"getPurchase">,
    private readonly keys: KeyWrapper) {}
  /** Explicit user checkout only. Does not enroll on startup/sign-in/gameplay. */
  async checkout(): Promise<AdsIntent> {
    return this.session.call("issue",{ id: randomBytes(32).toString("hex"), binding: randomBytes(32).toString("hex") });
  }
  async snapshot(): Promise<Entitlement> { return this.session.call("snapshot"); }
  /** Provider evidence and envelope complete before atomic durable grant + acknowledge work. */
  async verify(intentId: string, token: string): Promise<Entitlement | { status: "pending" | "cancelled" }> {
    opaque(intentId); tokenValue(token);
    const intent = await this.session.call<AdsIntent | null>("intent",{ id: intentId });
    if (!intent) throw new RemoveAdsError("review-required");
    const raw = await this.play.getPurchase(token); this.session.assertCurrent();
    return this.deliver(intent,token,raw);
  }
  /** Owned query is only discovery. Recover exact original provider intent and original owner. */
  async restore(token: string): Promise<Entitlement | { status: "pending" | "cancelled" }> {
    tokenValue(token); this.session.assertCurrent();
    const id = purchaseIdentity(ANDROID_PACKAGE,token);
    const source = await this.session.call<AdsSource | null>("source",{ id });
    const raw = await this.play.getPurchase(token); this.session.assertCurrent();
    const intentId = source?.intent ?? (isRecord(raw) ? raw.obfuscatedExternalProfileId : undefined);
    opaque(intentId);
    const intent = await this.session.call<AdsIntent | null>("intent",{ id: intentId });
    if (!intent) throw new RemoveAdsError("review-required");
    return this.deliver(intent,token,raw);
  }
  private async deliver(intent: AdsIntent, token: string, raw: unknown) {
    const id = purchaseIdentity(ANDROID_PACKAGE,token), decision = verifyRemoveAds(raw,intent,Date.now());
    if (intent.purchase !== null && intent.purchase !== id) throw new RemoveAdsError("review-required");
    const old = await this.session.call<AdsSource | null>("source",{ id });
    if (decision.state === "cancelled" && old) return this.session.call<Entitlement>("revoke",{ id });
    if (decision.state !== "purchased") return { status: decision.state };
    if (old) {
      if (old.intent !== intent.id || old.uid !== this.session.uid) throw new RemoveAdsError("review-required");
      return this.snapshot(); // Never re-grant a revoked historical source.
    }
    if (!decision.acknowledged && decision.deadline <= Date.now()) throw new RemoveAdsError("review-required");
    const envelope = await protect(token,{ uid: this.session.uid,id,intent: intent.id },this.keys);
    return this.session.call<Entitlement>("grant",{ id,intent: intent.id,envelope,completed: decision.completed,
      deadline: decision.deadline,acknowledged: decision.acknowledged });
  }
}
