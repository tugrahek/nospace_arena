import { ANDROID_PACKAGE } from "../catalog.js";
import { purchaseIdentity } from "../purchase_identity.js";
import type { KeyWrapper } from "../token_store.js";
import { REMOVE_ADS_LIMITS, opaque, RemoveAdsError, tokenValue } from "./contracts.js";
import type { AdsSource, AdsIntent, Entitlement } from "./contracts.js";
import type { LocalRemoveAdsSession } from "./session.js";
import type { RemoveAdsPlay } from "./play.js";
import { unprotect } from "./token.js";
import { verifyRemoveAds } from "./verifier.js";

/** Explicit original-owner worker. Importing this module registers no scheduler or cloud handler. */
export class LocalRemoveAdsWorker {
  constructor(private readonly session: LocalRemoveAdsSession, private readonly play: RemoveAdsPlay,
    private readonly keys: KeyWrapper) {}
  /** One bounded attempt; unknown POST is reconciled by provider GET on the next durable claim. */
  async acknowledge(id: string): Promise<"idle" | "done" | "retry" | "revoked"> {
    opaque(id); const source = await this.session.call<AdsSource | null>("claim",{ id });
    if (!source) return "idle";
    try {
      const token = await unprotect(source.envelope,{ uid: source.uid,id,intent: source.intent },this.keys);
      const decision = await this.decision(source,token);
      if (decision.state === "cancelled") { await this.session.call("revoke",{ id }); return "revoked"; }
      if (decision.state !== "purchased") throw new RemoveAdsError("unavailable");
      const live = await this.session.call<AdsSource | null>("dispatch",{ id,epoch: source.epoch });
      if (!live) return "idle";
      if (!decision.acknowledged) await this.play.acknowledge(token);
      this.session.assertCurrent();
      const done = await this.session.call<AdsSource | null>("ack",{ id,epoch: source.epoch });
      return done ? "done" : "idle";
    } catch {
      // No fallback POST, regrant or new command after a lost reply / uncertain commit.
      await this.session.call("retry",{ id,epoch: source.epoch }); return "retry";
    }
  }
  /** RTDN token is just a trigger: fetch provider state against the stored original intent. */
  async reconcile(token: string): Promise<Entitlement> {
    tokenValue(token); const id = purchaseIdentity(ANDROID_PACKAGE,token);
    const source = await this.session.call<AdsSource | null>("source",{ id });
    if (!source) throw new RemoveAdsError("review-required");
    const decision = await this.decision(source,token);
    if (decision.state === "cancelled") return this.session.call("revoke",{ id });
    return this.session.call("snapshot");
  }
  private async decision(source: AdsSource, token: string) {
    const intent = await this.session.call<AdsIntent | null>("intent",{ id: source.intent });
    if (!intent) throw new RemoveAdsError("review-required");
    const raw = await this.play.getPurchase(token); this.session.assertCurrent();
    return verifyRemoveAds(raw,intent,Date.now());
  }
  /** Authenticated provider pull, bounded pages. Progress advances only after the complete window. */
  async catchUp(): Promise<Entitlement> {
    const previous = await this.session.call<number>("checkpoint"), end = Date.now();
    const sources = await this.session.call<AdsSource[]>("sources");
    // A bounded provider history window cannot certify an older unobserved gap.
    if ((previous > 0 && end - previous > REMOVE_ADS_LIMITS.reconciliationLookbackMs) ||
        (previous === 0 && sources.some(s => s.deadline < end - REMOVE_ADS_LIMITS.reconciliationLookbackMs)))
      throw new RemoveAdsError("review-required");
    const start = Math.max(0,previous - REMOVE_ADS_LIMITS.reconciliationLookbackMs,
      end - REMOVE_ADS_LIMITS.reconciliationLookbackMs);
    let cursor = ""; const seen = new Set<string>();
    for (let n = 0; n < REMOVE_ADS_LIMITS.maxPages; n++) {
      const page = await this.play.voided(start,end,cursor); this.session.assertCurrent();
      const ids = page.tokens.map(token => purchaseIdentity(ANDROID_PACKAGE,token));
      const result = await this.session.call<Entitlement>("catchup",{ ids,end: page.next ? previous : end });
      if (!page.next) return result;
      if (seen.has(page.next)) throw new RemoveAdsError("unavailable");
      seen.add(page.next); cursor = page.next;
    }
    throw new RemoveAdsError("unavailable"); // No checkpoint advancement on incomplete traversal.
  }
}
