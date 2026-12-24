import assert from "node:assert/strict";
import test from "node:test";
import { verifyRemoveAds } from "../src/remove_ads/verifier.js";
import { RemoveAdsPlay } from "../src/remove_ads/play.js";
import { protect,unprotect } from "../src/remove_ads/token.js";
import { ANDROID_PACKAGE } from "../src/catalog.js";
import { purchaseIdentity } from "../src/purchase_identity.js";
import { response,syntheticKeys } from "./remove_ads_fixtures.js";
const now = Date.now(), intent = { uid: "fixture",id: "a".repeat(64),binding: "b".repeat(64),
  created: now-1000,expires: now+900000,purchase: null };
test("only exact TEST non-consumable owner/intent evidence is accepted",() => {
  const raw = response(intent); assert.equal(verifyRemoveAds(raw,intent,Date.now()).state,"purchased");
  for (const change of [
    (r: any) => { r.testPurchaseContext = undefined; },
    (r: any) => { r.obfuscatedExternalAccountId = "other"; },
    (r: any) => { r.obfuscatedExternalProfileId = "other"; },
    (r: any) => { r.productLineItem[0].productId = "coins_500"; },
    (r: any) => { r.productLineItem[0].productOfferDetails.quantity = 2; },
    (r: any) => { r.productLineItem[0].productOfferDetails.refundableQuantity = 0; },
    (r: any) => { r.productLineItem[0].productOfferDetails.consumptionState = "CONSUMPTION_STATE_CONSUMED"; },
    (r: any) => { r.productLineItem[0].productOfferDetails.rentOfferDetails = {}; },
    (r: any) => { r.acknowledgementState = "invented"; },
    (r: any) => { r.purchaseCompletionTime = "2026-02-30T12:00:00Z"; },
  ]) { const value = structuredClone(raw); change(value); assert.throws(() => verifyRemoveAds(value,intent,Date.now())); }
});
test("envelope persists original context and has no plaintext fallback",async () => {
  const token = "synthetic-test-token",keys = syntheticKeys(),context = { uid: "fixture",id: purchaseIdentity(ANDROID_PACKAGE,token),intent: intent.id };
  const envelope = await protect(token,context,keys);
  assert.equal(await unprotect(envelope,context,keys),token);
  await assert.rejects(unprotect(envelope,{ ...context,uid: "other" },keys));
  await assert.rejects(unprotect({ token },context,keys));
});
test("provider uses fixed acknowledge endpoint with no retries/redirects or consume",async () => {
  let posts = 0;
  const play = new RemoveAdsPlay({ async request(r) {
    posts++; assert.ok(r.url.endsWith("/purchases/products/remove_ads/tokens/token:acknowledge"));
    assert.equal(r.method,"POST"); assert.equal(r.retry,false); assert.equal(r.maxRedirects,0);
    return { status: 204,data: "" };
  } });
  await play.acknowledge("token"); assert.equal(posts,1);
  await assert.rejects(play.acknowledge(" token")); assert.equal(posts,1);
});
test("provider errors and malformed acknowledgements cannot claim success",async () => {
  for (const reply of [{ status: 503,data: "" },{ status: 200,data: { untrusted: true } },undefined]) {
    const play = new RemoveAdsPlay({ async request() { return reply; } }); await assert.rejects(play.acknowledge("token"));
  }
});
