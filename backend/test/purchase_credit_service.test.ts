import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import { PurchaseCreditService } from "../src/purchase_credit_service.js";
import type { PurchaseClaim } from "../src/purchase_credit_service.js";
import { readExistingCredit } from "../src/credit.js";
import { PlayClient } from "../src/play_client.js";
import { resolveConsumptionToken } from "../src/token_store.js";
import { auth, clearEmulator, deployment, emulatorDatabase, fakePlay, newIntent,
  playResponse, principal, syntheticToken, testKeys, tokenContext } from "./verification-fixtures.js";

const db = emulatorDatabase();
beforeEach(clearEmulator);
after(() => db.terminate());
const claim = (intentId: string): PurchaseClaim => ({ authorization: "Bearer good-a", sku: "coins_500", intentId, purchaseToken: syntheticToken });

async function financialCount(count: number, balance?: number): Promise<void> {
  for (const path of ["purchases", "consumptionOutbox"]) assert.equal((await db.collection(path).get()).size, count);
  assert.equal((await db.collectionGroup("ledger").get()).size, count);
  if (balance !== undefined) assert.equal((await db.doc("wallets/owner-a").get()).data()?.paidBalance, balance);
}

test("valid V2 verification persists protected token before one catalog credit and stable retry", async () => {
  const intent = await newIntent(db); const keys = testKeys(); const response = playResponse(intent);
  const service = new PurchaseCreditService(db, auth, fakePlay(response), keys, deployment);
  const first = await service.verifyAndCredit(claim(intent.intentId));
  assert.equal(first.outcome, "credited");
  const ref = db.doc(`purchases/${tokenContext().purchaseId}`); const before = await ref.get();
  const retry = await service.verifyAndCredit(claim(intent.intentId));
  assert.ok(first.outcome === "credited" && retry.outcome === "already_credited");
  assert.deepEqual(retry.credit, first.credit);
  assert.ok(before.updateTime?.isEqual((await ref.get()).updateTime!));
  await financialCount(1, 500);
  assert.equal((await db.collection("purchaseTokens").get()).size, 1);
  assert.equal(JSON.stringify((await db.doc(`purchaseTokens/${tokenContext().purchaseId}`).get()).data()).includes(syntheticToken), false);
});

test("pending -> purchased retry grants only after successful payment", async () => {
  const intent = await newIntent(db); let raw: unknown = { purchaseStateContext: { purchaseState: "PENDING" } };
  const service = new PurchaseCreditService(db, auth, new PlayClient({ async request() { return raw; } }), testKeys(), deployment);
  assert.deepEqual(await service.verifyAndCredit(claim(intent.intentId)), { outcome: "pending" });
  await financialCount(0);
  assert.equal((await db.collection("purchaseTokens").get()).empty, true);
  raw = playResponse(intent);
  assert.equal((await service.verifyAndCredit(claim(intent.intentId))).outcome, "credited");
  await financialCount(1, 500);
});

test("cancelled/refunded historical fulfillment is not reported as currently valid", async () => {
  const intent = await newIntent(db); const keys = testKeys(); const raw = playResponse(intent);
  const service = new PurchaseCreditService(db, auth, new PlayClient({ async request() { return raw; } }), keys, deployment);
  await service.verifyAndCredit(claim(intent.intentId));
  raw.purchaseStateContext = { purchaseState: "CANCELLED" };
  assert.deepEqual(await service.verifyAndCredit(claim(intent.intentId)), { outcome: "cancelled" });
  raw.purchaseStateContext = { purchaseState: "PURCHASED" };
  await db.doc(`purchases/${tokenContext().purchaseId}`).update({ status: "refunded" });
  assert.deepEqual(await service.verifyAndCredit(claim(intent.intentId)), { outcome: "review" });
  await financialCount(1, 500);
});

test("consumed without ledger is review, with valid existing credit is read-only recovery", async () => {
  const intent = await newIntent(db); const keys = testKeys(); const raw = playResponse(intent);
  const line = (raw.productLineItem as { productOfferDetails: Record<string, unknown> }[])[0]!;
  line.productOfferDetails.consumptionState = "CONSUMPTION_STATE_CONSUMED";
  const service = new PurchaseCreditService(db, auth, new PlayClient({ async request() { return raw; } }), keys, deployment);
  assert.deepEqual(await service.verifyAndCredit(claim(intent.intentId)), { outcome: "review" });
  await financialCount(0);
  line.productOfferDetails.consumptionState = "CONSUMPTION_STATE_YET_TO_BE_CONSUMED";
  await service.verifyAndCredit(claim(intent.intentId));
  line.productOfferDetails.consumptionState = "CONSUMPTION_STATE_CONSUMED";
  assert.equal((await service.verifyAndCredit(claim(intent.intentId))).outcome, "already_credited");
  await financialCount(1, 500);
});

test("overdue new claim routes to review without pretending purchase was cancelled", async () => {
  const intent = await newIntent(db); const raw = playResponse(intent);
  raw.purchaseCompletionTime = new Date(Date.now() - 180_000).toISOString();
  const service = new PurchaseCreditService(db, auth, fakePlay(raw), testKeys(), deployment);
  assert.deepEqual(await service.verifyAndCredit(claim(intent.intentId)), { outcome: "review" });
  await financialCount(0);
  assert.equal((await db.collection("purchaseTokens").get()).empty, true);
});

test("UID/intent/environment/binding mismatches and legacy flow markers yield no credit", async () => {
  const intent = await newIntent(db); const keys = testKeys();
  for (const change of [{ obfuscatedExternalAccountId: "legacy-flow-marker" },
    { obfuscatedExternalProfileId: undefined }, { obfuscatedExternalProfileId: "c".repeat(64) },
    { testPurchaseContext: undefined }]) {
    const service = new PurchaseCreditService(db, auth, fakePlay({ ...playResponse(intent), ...change }), keys, deployment);
    assert.deepEqual(await service.verifyAndCredit(claim(intent.intentId)), { outcome: "review" });
  }
  const service = new PurchaseCreditService(db, auth, fakePlay(playResponse(intent)), keys, deployment);
  assert.deepEqual(await service.verifyAndCredit({ ...claim(intent.intentId), authorization: "Bearer good-b" }), { outcome: "review" });
  await assert.rejects(service.verifyAndCredit({ ...claim(intent.intentId), uid: "owner-a" } as PurchaseClaim), /invalid-request/u);
  await assert.rejects(service.verifyAndCredit({ ...claim(intent.intentId), authorization: "Bearer forged" }), /unauthenticated/u);
  await assert.rejects(service.verifyAndCredit({ ...claim(intent.intentId), sku: "unknown-sku" }), /invalid-request/u);
  await financialCount(0);
});

test("crash boundary after durable token persistence retries without lost or repeated funds", async () => {
  const intent = await newIntent(db); const keys = testKeys(); const raw = playResponse(intent);
  const broken = { wrap: keys.wrap, async unwrap(): Promise<Uint8Array> { throw new Error("simulated-crash-private"); } };
  const failed = new PurchaseCreditService(db, auth, fakePlay(raw), broken, deployment);
  await assert.rejects(failed.verifyAndCredit(claim(intent.intentId)), /token-unavailable/u);
  assert.equal((await db.collection("purchaseTokens").get()).size, 1);
  assert.equal((await db.doc(`checkoutIntents/${intent.intentId}`).get()).data()?.status, "claimed");
  await financialCount(0);
  const before = await db.doc(`purchaseTokens/${tokenContext().purchaseId}`).get();
  const recovered = new PurchaseCreditService(db, auth, fakePlay(raw), keys, deployment);
  assert.equal((await recovered.verifyAndCredit(claim(intent.intentId))).outcome, "credited");
  assert.ok(before.updateTime?.isEqual((await db.doc(`purchaseTokens/${tokenContext().purchaseId}`).get()).updateTime!));
  await financialCount(1, 500);
});

test("concurrent verified retries create exactly one financial fulfillment", async () => {
  const intent = await newIntent(db); const keys = testKeys();
  const service = new PurchaseCreditService(db, auth, fakePlay(playResponse(intent)), keys, deployment);
  const results = await Promise.all(Array.from({ length: 3 }, () => service.verifyAndCredit(claim(intent.intentId))));
  for (const result of results) assert.ok(result.outcome === "credited" || result.outcome === "already_credited");
  await financialCount(1, 500);
  assert.equal((await db.collection("purchaseTokens").get()).size, 1);
});

test("cross-account token replay and forged result-reader principal fail closed", async () => {
  const first = await newIntent(db); const other = await newIntent(db, "good-b"); const keys = testKeys();
  const service = new PurchaseCreditService(db, auth, fakePlay(playResponse(first)), keys, deployment);
  await service.verifyAndCredit(claim(first.intentId));
  assert.deepEqual(await service.verifyAndCredit({ ...claim(other.intentId), authorization: "Bearer good-b" }), { outcome: "review" });
  await assert.rejects(readExistingCredit(db, { ...await principal() }, deployment, tokenContext(), first.accountBinding), /unauthenticated/u);
  await financialCount(1, 500);
  assert.equal((await db.doc("wallets/owner-b").get()).exists, false);
});

test("missing protected token on an existing credit is not silently recreated", async () => {
  const intent = await newIntent(db); const keys = testKeys();
  const service = new PurchaseCreditService(db, auth, fakePlay(playResponse(intent)), keys, deployment);
  await service.verifyAndCredit(claim(intent.intentId));
  await db.doc(`purchaseTokens/${tokenContext().purchaseId}`).delete();
  await assert.rejects(service.verifyAndCredit(claim(intent.intentId)), /token-unavailable/u);
  assert.equal((await db.collection("purchaseTokens").get()).empty, true);
  await financialCount(1, 500);
});

test("transient Google failure then successful retry creates no early financial effects", async () => {
  const intent = await newIntent(db); let attempts = 0; const raw = playResponse(intent);
  const service = new PurchaseCreditService(db, auth, new PlayClient({ async request() {
    if (++attempts === 1) throw { response: { status: 503 }, message: syntheticToken };
    return raw;
  } }), testKeys(), deployment);
  await assert.rejects(service.verifyAndCredit(claim(intent.intentId)), /play-transient/u);
  await financialCount(0);
  assert.equal((await service.verifyAndCredit(claim(intent.intentId))).outcome, "credited");
  await financialCount(1, 500);
});

test("financial rejection leaves only a recoverable encrypted orphan, not partial financial writes", async () => {
  const intent = await newIntent(db);
  await db.doc("wallets/owner-a").create({ schemaVersion: 1, uid: "owner-a", status: "closed",
    paidBalance: 100, version: 1, updatedAt: Timestamp.now() });
  const service = new PurchaseCreditService(db, auth, fakePlay(playResponse(intent)), testKeys(), deployment);
  assert.deepEqual(await service.verifyAndCredit(claim(intent.intentId)), { outcome: "review" });
  await financialCount(0, 100);
  assert.equal((await db.collection("purchaseTokens").get()).size, 1);
});

test("mutating the request while Google is in flight cannot credit an unverified token", async () => {
  const intent = await newIntent(db); const raw = playResponse(intent);
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const service = new PurchaseCreditService(db, auth, new PlayClient({ async request() {
    entered(); await wait; return raw;
  } }), testKeys(), deployment);
  const mutable = { ...claim(intent.intentId) };
  const result = service.verifyAndCredit(mutable);
  await started;
  mutable.purchaseToken = "UNVERIFIED-REPLACEMENT";
  mutable.sku = "coins_4000";
  mutable.intentId = "d".repeat(64);
  release();
  assert.equal((await result).outcome, "credited");
  const purchases = await db.collection("purchases").get();
  assert.equal(purchases.docs[0]?.id, tokenContext(syntheticToken).purchaseId);
  await financialCount(1, 500);
});

test("future consumption resolver uses server records without requiring an online player", async () => {
  const intent = await newIntent(db); const keys = testKeys(); const context = tokenContext();
  const service = new PurchaseCreditService(db, auth, fakePlay(playResponse(intent)), keys, deployment);
  await assert.rejects(resolveConsumptionToken(db, deployment, context.purchaseId, keys), /review-required/u);
  await service.verifyAndCredit(claim(intent.intentId));
  assert.equal(await resolveConsumptionToken(db, deployment, context.purchaseId, keys), syntheticToken);
  await db.doc(`consumptionOutbox/${context.purchaseId}`).update({ uid: "owner-b" });
  await assert.rejects(resolveConsumptionToken(db, deployment, context.purchaseId, keys), /review-required/u);
  await financialCount(1, 500);
});

test("malformed V2 enum responses produce zero financial, token or reservation writes", async () => {
  const intent = await newIntent(db); const keys = testKeys();
  for (const [field, validValue] of [["purchaseState", "PURCHASED"],
    ["consumptionState", "CONSUMPTION_STATE_CONSUMED"],
    ["acknowledgementState", "ACKNOWLEDGEMENT_STATE_PENDING"], ["fopType", "TEST"]] as const) {
    for (const malformed of [[validValue], { value: validValue }, 0, true, null]) {
      const raw = playResponse(intent);
      if (field === "purchaseState") raw.purchaseStateContext = { purchaseState: malformed };
      else if (field === "fopType") raw.testPurchaseContext = { fopType: malformed };
      else if (field === "consumptionState") {
        (raw.productLineItem as { productOfferDetails: Record<string, unknown> }[])[0]!.productOfferDetails[field] = malformed;
      } else raw[field] = malformed;
      const service = new PurchaseCreditService(db, auth, fakePlay(raw), keys, deployment);
      await assert.rejects(service.verifyAndCredit(claim(intent.intentId)), /invalid-response/u);
      await financialCount(0);
      assert.equal((await db.collection("wallets").get()).empty, true);
      assert.equal((await db.collection("purchaseTokens").get()).empty, true);
      assert.equal((await db.doc(`checkoutIntents/${intent.intentId}`).get()).data()?.status, "open");
    }
  }
});

test("advanced clock preserves historical credit after intent expiry and acknowledgement deadline", async (t) => {
  const intent = await newIntent(db); const keys = testKeys(); const raw = playResponse(intent);
  const service = new PurchaseCreditService(db, auth, fakePlay(raw), keys, deployment);
  const first = await service.verifyAndCredit(claim(intent.intentId));
  assert.ok(first.outcome === "credited");
  // Simulate legitimate completed consumption, not an overdue unacknowledged charge.
  (raw.productLineItem as { productOfferDetails: Record<string, unknown> }[])[0]!
    .productOfferDetails.consumptionState = "CONSUMPTION_STATE_CONSUMED";
  raw.acknowledgementState = "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED";
  const purchaseId = tokenContext().purchaseId;
  await db.doc(`consumptionOutbox/${purchaseId}`).update({ state: "consumed", attempts: 1 });
  const refs = [`purchases/${purchaseId}`, "wallets/owner-a", `consumptionOutbox/${purchaseId}`,
    `wallets/owner-a/ledger/purchase_credit_${purchaseId}`, `purchaseTokens/${purchaseId}`,
    `checkoutIntents/${intent.intentId}`].map((path) => db.doc(path));
  const before = await Promise.all(refs.map((ref) => ref.get()));
  const storedDeadline = before[2]!.data()!.acknowledgementDeadlineAt as Timestamp;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 24 * 60 * 60_000 });
  try {
    assert.ok(Date.now() > intent.expiresAt.toMillis());
    assert.ok(Date.now() > storedDeadline.toMillis());
    const retry = await new PurchaseCreditService(db, auth, fakePlay(raw), keys, deployment)
      .verifyAndCredit(claim(intent.intentId));
    assert.ok(retry.outcome === "already_credited");
    assert.deepEqual(retry.credit, first.credit);
    const afterDocs = await Promise.all(refs.map((ref) => ref.get()));
    before.forEach((snapshot, index) => assert.ok(snapshot.updateTime?.isEqual(afterDocs[index]!.updateTime!)));
    await financialCount(1, 500);
  } finally { t.mock.timers.reset(); }
});
