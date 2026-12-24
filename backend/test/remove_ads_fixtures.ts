import { readFileSync } from "node:fs";
import type { TestContext } from "node:test";
import { randomBytes } from "node:crypto";
import { localIdentityFixture, register } from "./local_identity_fixtures.js";
import { principal, request } from "./identity_contract_fixtures.js";
import { prepareLocalRemoveAds } from "../src/remove_ads/preparation.js";
import { LocalRemoveAdsSession } from "../src/remove_ads/session.js";
import { LocalRemoveAdsService } from "../src/remove_ads/service.js";
import { LocalRemoveAdsWorker } from "../src/remove_ads/worker.js";
import { RemoveAdsPlay } from "../src/remove_ads/play.js";
import type { KeyWrapper } from "../src/token_store.js";
import type { AdsIntent } from "../src/remove_ads/contracts.js";

/** Fresh owned cluster only; never opens a provider endpoint or existing diagnostic target. */
export async function adsFixture(t: TestContext) {
  const f = await localIdentityFixture(t);
  await f.admin.query(readFileSync("sql/012_local_remove_ads.sql","utf8"));
  const journal = f.makeDatabase("journal"), enroller = f.makeDatabase("enroller");
  let counter = 100;
  const open = async (uid: string, provider = "anonymous") => {
    counter += 10; const owner = await register(f,uid,counter), p = await principal(provider,uid);
    const session = await prepareLocalRemoveAds(p,request(counter),journal,enroller); t.after(() => session.close());
    return { session,owner,principal: p };
  };
  return { ...f,journal,enroller,open };
}

/** Synthetic reusable key port only; durable DB envelopes contain no plaintext token. */
export function syntheticKeys(): KeyWrapper {
  return { async wrap(key) { return { wrappedKey: Buffer.from(key),keyVersion: "synthetic-only" }; },
    async unwrap(key,version) { if (version !== "synthetic-only") throw new Error("key"); return Buffer.from(key); } };
}
export function adsProvider(session: LocalRemoveAdsSession, keys = syntheticKeys()) {
  const state = { raw: {} as Record<string,unknown>, posts: 0, gets: 0, acknowledged: false,
    loseReply: false, transient: false, voided: [] as string[], page: "", beforeGet: async () => {} };
  const play = new RemoveAdsPlay({ async request(r) {
    if (!r.url.startsWith("https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.tugrahek.nospace/")) throw new Error("package");
    if (r.method === "POST") {
      if (!r.url.endsWith(":acknowledge")) throw new Error("must never consume");
      state.posts++; state.acknowledged = true;
      if (state.loseReply) throw new Error("lost reply");
      return { status: 204,data: "" };
    }
    state.gets++; await state.beforeGet();
    if (state.transient) throw new Error("network");
    if (r.url.includes("voidedpurchases?")) return { voidedPurchases: state.voided.map(purchaseToken => ({ purchaseToken })),tokenPagination: { nextPageToken: state.page } };
    const raw = structuredClone(state.raw);
    raw.acknowledgementState = state.acknowledged ? "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED" : "ACKNOWLEDGEMENT_STATE_PENDING";
    return raw;
  } });
  const service = new LocalRemoveAdsService(session,play,keys), worker = new LocalRemoveAdsWorker(session,play,keys);
  const offer = async () => {
    const intent = await service.checkout(); state.raw = response(intent); return intent;
  };
  return { state,play,service,worker,offer,keys };
}
export function response(intent: AdsIntent): Record<string,unknown> {
  return { purchaseStateContext: { purchaseState: "PURCHASED" },testPurchaseContext: { fopType: "TEST" },
    obfuscatedExternalAccountId: intent.binding,obfuscatedExternalProfileId: intent.id,
    acknowledgementState: "ACKNOWLEDGEMENT_STATE_PENDING",purchaseCompletionTime: new Date().toISOString(),
    productLineItem: [{ productId: "remove_ads",productOfferDetails: { quantity: 1,refundableQuantity: 1,
      consumptionState: "CONSUMPTION_STATE_YET_TO_BE_CONSUMED" } }] };
}
export const token = () => "synthetic-ads-"+randomBytes(16).toString("hex");
