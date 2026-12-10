import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import type { Firestore } from "firebase-admin/firestore";
import { createWalletDatabase } from "../src/verification_contracts.js";
import { configureLegacyWriters, deployment } from "./verification-fixtures.js";
import { ANDROID_PACKAGE } from "../src/catalog.js";
import { CreditError, creditVerifiedPurchase } from "../src/credit.js";
import type { TrustedPurchaseResult } from "../src/credit.js";

const projectId = "demo-nospace-wallet";
let db: Firestore;

before(async () => {
  assert.equal(process.env.GCLOUD_PROJECT, projectId);
  assert.equal(process.env.FIRESTORE_EMULATOR_HOST, "127.0.0.1:8080");
  db = createWalletDatabase(deployment); await configureLegacyWriters(db);
});

beforeEach(async () => {
  const response = await fetch(
    `http://127.0.0.1:8080/emulator/v1/projects/${projectId}/databases/(default)/documents`,
    { method: "DELETE" },
  );
  assert.equal(response.ok, true);
});

after(async () => { if (db) await db.terminate(); });

function input(overrides: Partial<TrustedPurchaseResult> = {}): TrustedPurchaseResult {
  return {
    uid: "owner-a", packageName: ANDROID_PACKAGE, purchaseToken: "synthetic-emulator-token-a",
    sku: "coins_500", quantity: 1, environment: "test", accountBinding: "opaque-owner-a",
    purchaseState: "purchased", verifiedAt: Timestamp.now(),
    acknowledgementDeadlineAt: Timestamp.fromMillis(Date.now() + 60_000), ...overrides,
  };
}

function id(value: TrustedPurchaseResult): string {
  return createHash("sha256").update(JSON.stringify([value.packageName, value.purchaseToken])).digest("hex");
}

async function seedWallet(paidBalance = 0, version = 0, status = "active"): Promise<void> {
  await db.doc("wallets/owner-a").set({ schemaVersion: 1, uid: "owner-a", paidBalance,
    version, status, updatedAt: Timestamp.now() });
}

function code(expected: CreditError["code"]): (error: unknown) => boolean {
  return (error) => error instanceof CreditError && error.code === expected;
}

/** Reads the real emulator after commit, including exact persisted field sets. */
async function assertConsistent(balance: number, version: number, count: number): Promise<void> {
  const wallet = (await db.doc("wallets/owner-a").get()).data();
  assert.equal(wallet?.paidBalance, balance);
  assert.equal(wallet?.version, version);
  const purchases = await db.collection("purchases").get();
  const ledger = await db.collection("wallets/owner-a/ledger").get();
  const outbox = await db.collection("consumptionOutbox").get();
  assert.equal(purchases.size, count);
  assert.equal(ledger.size, count);
  assert.equal(outbox.size, count);
  assert.equal((await db.collection("wallets/owner-a/fundingLots").get()).size, count);
  for (const purchase of purchases.docs) {
    const data = purchase.data();
    assert.deepEqual(Object.keys(data).sort(), ["purchaseId", "uid", "packageName", "sku",
      "quantity", "coins", "catalogVersion", "environment", "accountBinding", "status", "verifiedAt"].sort());
    const entry = ledger.docs.find((doc) => doc.id === `purchase_credit_${purchase.id}`)?.data();
    const work = outbox.docs.find((doc) => doc.id === purchase.id)?.data();
    assert.equal(entry?.delta, data.coins);
    assert.deepEqual(entry?.cause, { kind: "purchase_credit", purchaseId: purchase.id });
    assert.equal(entry?.uid, data.uid);
    assert.equal(work?.uid, data.uid);
    assert.equal(work?.purchaseId, purchase.id);
    assert.equal(work?.state, "pending");
    assert.equal(work?.attempts, 0);
    assert.ok(entry?.createdAt instanceof Timestamp);
    assert.ok(work?.acknowledgementDeadlineAt instanceof Timestamp);
  }
}

test("first verified purchase creates one paid credit, ledger and outbox without raw token", async () => {
  const value = input();
  const result = await creditVerifiedPurchase(db, value);
  assert.deepEqual(result, { purchaseId: id(value), coins: 500, balanceAfter: 500, walletVersion: 1 });
  await assertConsistent(500, 1, 1);
  const serialized = JSON.stringify((await db.collection("purchases").get()).docs.map((doc) => doc.data()));
  assert.equal(serialized.includes(value.purchaseToken), false);
});

test("exact retry returns original result even after later wallet credits", async () => {
  const value = input();
  const result = await creditVerifiedPurchase(db, value);
  await creditVerifiedPurchase(db, input({ purchaseToken: "synthetic-b", sku: "coins_1500" }));
  assert.deepEqual(await creditVerifiedPurchase(db, value), result);
  await assertConsistent(2000, 2, 2);
});

test("concurrent same purchase grants exactly once", async () => {
  const value = input();
  const results = await Promise.all(Array.from({ length: 6 }, () => creditVerifiedPurchase(db, value)));
  for (const result of results) assert.deepEqual(result, results[0]);
  await assertConsistent(500, 1, 1);
});

test("concurrent different purchases preserve every credit and wallet version", async () => {
  await seedWallet();
  const results = await Promise.all(["coins_500", "coins_1500", "coins_4000"].map((sku) =>
    creditVerifiedPurchase(db, input({ sku, purchaseToken: `synthetic-${sku}` }))));
  assert.deepEqual(results.map((result) => result.walletVersion).sort(), [1, 2, 3]);
  await assertConsistent(6000, 3, 3);
});

test("cross-account replay fails closed without creating another wallet", async () => {
  const value = input();
  await creditVerifiedPurchase(db, value);
  await assert.rejects(creditVerifiedPurchase(db, { ...value, uid: "owner-b" }), code("purchase-conflict"));
  assert.equal((await db.doc("wallets/owner-b").get()).exists, false);
  await assertConsistent(500, 1, 1);
});

test("concurrent cross-account claims bind one immutable owner only", async () => {
  const value = input();
  const claims = [value, { ...value, uid: "owner-b", accountBinding: "opaque-owner-b" }];
  const results = await Promise.allSettled(claims.map((claim) => creditVerifiedPurchase(db, claim)));
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  const rejected = results.find((result) => result.status === "rejected");
  assert.ok(rejected?.status === "rejected" && code("purchase-conflict")(rejected.reason));
  assert.equal((await db.collection("wallets").get()).size, 1);
  assert.equal((await db.collection("purchases").get()).size, 1);
  assert.equal((await db.collectionGroup("ledger").get()).size, 1);
  assert.equal((await db.collection("consumptionOutbox").get()).size, 1);
});

test("SKU, environment and attribution mismatch cannot rebind an existing purchase", async () => {
  const value = input();
  await creditVerifiedPurchase(db, value);
  for (const change of [{ sku: "coins_1500" }, { environment: "production" as const },
    { accountBinding: "other-binding" }]) {
    await assert.rejects(creditVerifiedPurchase(db, { ...value, ...change }), code("purchase-conflict"));
  }
  await assertConsistent(500, 1, 1);
});

test("invalid or missing verified fields reject without writes or sensitive errors", async () => {
  const valid = input();
  const invalid: unknown[] = [null, {}, ...Object.keys(valid).map((key) => {
    const missing = { ...valid } as Record<string, unknown>;
    delete missing[key];
    return missing;
  }), ...[
    { uid: "../bad" }, { uid: "__reserved__" }, { uid: " " }, { uid: "x".repeat(129) },
    { packageName: "wrong.package" }, { sku: "coins_999" }, { quantity: 2 },
    { environment: "sandbox" }, { purchaseState: "pending" }, { purchaseState: "cancelled" },
    { purchaseToken: "" }, { accountBinding: "" }, { verifiedAt: new Date() },
    { verifiedAt: Timestamp.fromMillis(Date.now() + 86_400_000) },
    { acknowledgementDeadlineAt: Timestamp.fromMillis(1) },
  ].map((change) => ({ ...valid, ...change }))];
  for (const value of invalid) {
    await assert.rejects(creditVerifiedPurchase(db, value as TrustedPurchaseResult),
      (error: unknown) => error instanceof CreditError && error.message === "invalid-verified-purchase");
  }
  assert.equal((await db.listCollections()).length, 0);
});

test("caller-provided coin amounts cannot change catalog grant", async () => {
  const value = { ...input(), coins: Number.MAX_SAFE_INTEGER };
  await creditVerifiedPurchase(db, value);
  await assertConsistent(500, 1, 1);
});

test("balance and version overflow reject without partial records", async () => {
  for (const [balance, version] of [[Number.MAX_SAFE_INTEGER, 0], [0, Number.MAX_SAFE_INTEGER]]) {
    await seedWallet(balance, version);
    await assert.rejects(creditVerifiedPurchase(db, input()), code("numeric-overflow"));
    await assertConsistent(balance!, version!, 0);
  }
});

test("malformed and unavailable wallets fail closed; valid refund debt is offset", async () => {
  for (const data of [{ paidBalance: 0.5 }, { version: -1 }, { paidBalance: NaN },
    { uid: "owner-b" }, { updatedAt: "client-clock" }, { schemaVersion: 2 }, { status: ["active"] }]) {
    await seedWallet();
    await db.doc("wallets/owner-a").update(data);
    await assert.rejects(creditVerifiedPurchase(db, input()), code("invalid-credit-state"));
  }
  for (const status of ["review_required", "closed"]) {
    await seedWallet(0, 0, status);
    await assert.rejects(creditVerifiedPurchase(db, input()), code("wallet-unavailable"));
  }
  await seedWallet(-800, 2);
  await creditVerifiedPurchase(db, input());
  await assertConsistent(-300, 3, 1);
});

test("any retained tombstone blocks credit, even without a wallet or purchase", async () => {
  const value = input();
  await db.doc(`tokenTombstones/${id(value)}`).set({ retained: true });
  await assert.rejects(creditVerifiedPurchase(db, value), code("purchase-blocked"));
  assert.equal((await db.doc("wallets/owner-a").get()).exists, false);
  assert.equal((await db.collection("purchases").get()).empty, true);
});

test("orphan ledger or outbox never permits repair by silently granting again", async () => {
  const value = input();
  for (const path of [`wallets/owner-a/ledger/purchase_credit_${id(value)}`,
    `consumptionOutbox/${id(value)}`]) {
    const ref = db.doc(path);
    await ref.set({ orphan: true });
    await assert.rejects(creditVerifiedPurchase(db, value), code("invalid-credit-state"));
    assert.equal((await db.collection("purchases").get()).empty, true);
    assert.equal((await db.doc("wallets/owner-a").get()).exists, false);
    await ref.delete();
  }
});

test("refunded purchase retry returns original result without reversing the refund", async () => {
  const value = input();
  const result = await creditVerifiedPurchase(db, value);
  await db.doc(`purchases/${result.purchaseId}`).update({ status: "refunded" });
  await db.doc("wallets/owner-a").update({ paidBalance: 0, version: 2 });
  await db.doc(`consumptionOutbox/${result.purchaseId}`).update({ state: "consumed", attempts: 1 });
  assert.deepEqual(await creditVerifiedPurchase(db, value), result);
  assert.equal((await db.doc("wallets/owner-a").get()).data()?.paidBalance, 0);
});

test("inconsistent retry records fail closed rather than claiming successful delivery", async () => {
  const value = input();
  const result = await creditVerifiedPurchase(db, value);
  await db.doc(`wallets/owner-a/ledger/purchase_credit_${result.purchaseId}`).update({ delta: 999 });
  await assert.rejects(creditVerifiedPurchase(db, value), code("invalid-credit-state"));
  assert.equal((await db.doc("wallets/owner-a").get()).data()?.paidBalance, 500);
});

test("coerced purchase/outbox states cannot masquerade as consistent retry records", async () => {
  const value = input();
  const result = await creditVerifiedPurchase(db, value);
  for (const [path, field, validState] of [
    [`purchases/${result.purchaseId}`, "status", "credited"],
    [`consumptionOutbox/${result.purchaseId}`, "state", "pending"],
  ] as const) {
    const ref = db.doc(path);
    for (const malformed of [[validState], { value: validState }, 0, false, null]) {
      await ref.update({ [field]: malformed });
      await assert.rejects(creditVerifiedPurchase(db, value), code("invalid-credit-state"));
    }
    await ref.update({ [field]: validState });
  }
  await assertConsistent(500, 1, 1);
});

test("real emulator commit failure leaves no partial wallet, purchase, ledger or outbox", async () => {
  // Fail the real commit's create precondition after all credit writes are queued.
  // Only failure injection is wrapped; the real SDK transaction and emulator commit run.
  const sentinel = db.doc("failureInjection/existing");
  await sentinel.create({ unchanged: true });
  const original = db.runTransaction.bind(db);
  db.runTransaction = (callback, options) => original(async (tx) => {
    const result = await callback(tx);
    tx.create(sentinel, { unchanged: false });
    return result;
  }, options);
  try {
    await assert.rejects(creditVerifiedPurchase(db, input()));
    assert.equal((await db.doc("wallets/owner-a").get()).exists, false);
    await seedWallet(1200, 7);
    const before = (await db.doc("wallets/owner-a").get()).data();
    await assert.rejects(creditVerifiedPurchase(db, input()));
    assert.deepEqual((await db.doc("wallets/owner-a").get()).data(), before);
  }
  finally { db.runTransaction = original; }
  assert.equal((await db.collectionGroup("ledger").get()).empty, true);
  assert.equal((await db.collection("purchases").get()).empty, true);
  assert.equal((await db.collection("consumptionOutbox").get()).empty, true);
  assert.equal((await db.collectionGroup("fundingLots").get()).empty, true);
  assert.deepEqual((await sentinel.get()).data(), { unchanged: true });
});
