import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import { creditVerifiedPurchase } from "../src/credit.js";
import type { TrustedPurchaseResult } from "../src/credit.js";
import { FundingError, MAX_MIGRATION_RECORDS } from "../src/funding_lots.js";
import { migrateHistoricalFunding } from "../src/funding_migration.js";
import { clearEmulator, deployment, emulatorDatabase, principal } from "./verification-fixtures.js";
const db = emulatorDatabase();
beforeEach(clearEmulator);
after(() => db.terminate());
const wallet = db.doc("wallets/owner-a");
const lot = (id: string) => wallet.collection("fundingLots").doc(id);
const migration = () => principal().then((p) => migrateHistoricalFunding(db, p, deployment));
function input(token = "synthetic-funding-token-a"): TrustedPurchaseResult {
  return { uid: "owner-a", packageName: "com.tugrahek.nospace", purchaseToken: token, sku: "coins_500",
    quantity: 1, environment: "test", accountBinding: "opaque-owner-a", purchaseState: "purchased",
    verifiedAt: Timestamp.now(), acknowledgementDeadlineAt: Timestamp.fromMillis(Date.now() + 3600000) };
}
async function legacy(token?: string) {
  const value = input(token); const result = await creditVerifiedPurchase(db, value);
  await lot(result.purchaseId).delete(); return { value, result };
}
async function immutableFinance() {
  const documents = [...(await db.collection("purchases").get()).docs,
    ...(await db.collectionGroup("ledger").get()).docs, ...(await db.collection("consumptionOutbox").get()).docs];
  const w = await wallet.get();
  return { wallet: w.data(), update: w.updateTime, records: documents.map((d) => [d.ref.path, d.data(), d.updateTime]) };
}
const review = (e: unknown) => e instanceof FundingError && e.code === "funding-review-required";

test("new credit commits source-bound lot atomically and retry never adds funds", async () => {
  const value = input(); const first = await creditVerifiedPurchase(db, value);
  const saved = await lot(first.purchaseId).get();
  const original = await wallet.collection("ledger").doc(`purchase_credit_${first.purchaseId}`).get();
  assert.equal(saved.get("originalCoins"), 500); assert.equal(saved.get("availableCoins"), 500);
  assert.equal(saved.get("allocatedCoins"), 0); assert.equal(saved.get("purchaseId"), first.purchaseId);
  assert.ok(saved.get("creditedAt").isEqual(original.get("createdAt")));
  assert.deepEqual(await creditVerifiedPurchase(db, value), first);
  assert.ok(saved.updateTime!.isEqual((await lot(first.purchaseId).get()).updateTime!));
});
test("parallel same-token and distinct credits conserve one lot per global identity", async () => {
  const value = input(); await Promise.all(Array.from({ length: 4 }, () => creditVerifiedPurchase(db, value)));
  await Promise.all([creditVerifiedPurchase(db, input("synthetic-b")), creditVerifiedPurchase(db, input("synthetic-c"))]);
  const audit = await migration(); assert.equal(audit.lotCount, 3); assert.equal(audit.availableCoins, 1500);
  assert.equal((await wallet.get()).get("paidBalance"), 1500);
});
test("explicit historical migration preserves all financial records and repeats without writes", async () => {
  await legacy(); const before = await immutableFinance();
  assert.equal((await migration()).createdLots, 1);
  const marker = await wallet.collection("fundingMigration").doc("current").get();
  const saved = (await wallet.collection("fundingLots").get()).docs[0]!;
  assert.deepEqual(await immutableFinance(), before);
  assert.equal((await migration()).createdLots, 0);
  assert.ok(marker.updateTime!.isEqual((await marker.ref.get()).updateTime!));
  assert.ok(saved.updateTime!.isEqual((await saved.ref.get()).updateTime!));
});
test("parallel migrations create a legacy lot once with no credit or wallet mutation", async () => {
  await legacy(); const before = await immutableFinance(); const results = await Promise.all([migration(), migration(), migration()]);
  assert.equal(results.reduce((n, r) => n + r.createdLots, 0), 1);
  assert.deepEqual(await immutableFinance(), before);
});
test("migration races new credit safely and re-audits the final wallet version", async () => {
  await legacy(); await Promise.all([migration(), creditVerifiedPurchase(db, input("synthetic-new"))]);
  const result = await migration(); assert.equal(result.availableCoins, 1000); assert.equal(result.lotCount, 2);
  assert.equal(result.walletVersion, 2); assert.equal((await db.collectionGroup("ledger").get()).size, 2);
});
test("legacy duplicate credit does not implicitly run migration", async () => {
  const { value, result } = await legacy(); const before = await immutableFinance();
  assert.deepEqual(await creditVerifiedPurchase(db, value), result);
  assert.equal((await lot(result.purchaseId).get()).exists, false); assert.deepEqual(await immutableFinance(), before);
});
test("duplicate credit preserves existing allocation snapshot and migration refuses to reset it", async () => {
  const value = input(); const result = await creditVerifiedPurchase(db, value);
  await lot(result.purchaseId).update({ availableCoins: 300, allocatedCoins: 200 });
  await wallet.update({ paidBalance: 300, version: 2 });
  const before = await lot(result.purchaseId).get();
  assert.deepEqual(await creditVerifiedPurchase(db, value), result);
  await assert.rejects(migration(), review);
  assert.deepEqual((await before.ref.get()).data(), before.data());
  assert.ok(before.updateTime!.isEqual((await before.ref.get()).updateTime!));
});
test("existing audit plus missing lot is evidence loss, never fresh allocation state", async () => {
  const { result } = await legacy(); await migration(); await lot(result.purchaseId).delete();
  await assert.rejects(migration(), review); assert.equal((await lot(result.purchaseId).get()).exists, false);
});
for (const [field, value] of [["uid", "owner-b"], ["coins", 1500], ["purchaseId", "b".repeat(64)],
  ["environment", "production"], ["quantity", "1"], ["catalogVersion", 9], ["verifiedAt", "clock"]] as const) {
  test(`migration rejects conflicting purchase ${field} without partial writes`, async () => {
    const { result } = await legacy(); await db.doc(`purchases/${result.purchaseId}`).update({ [field]: value });
    const before = await immutableFinance(); await assert.rejects(migration(), FundingError);
    assert.equal((await wallet.collection("fundingLots").get()).empty, true); assert.deepEqual(await immutableFinance(), before);
  });
}
for (const source of ["purchase", "ledger", "outbox"]) {
  test(`missing authoritative ${source} cannot be recreated from wallet balance`, async () => {
    const { result } = await legacy();
    const ref = source === "purchase" ? db.doc(`purchases/${result.purchaseId}`) : source === "ledger" ?
      wallet.collection("ledger").doc(`purchase_credit_${result.purchaseId}`) : db.doc(`consumptionOutbox/${result.purchaseId}`);
    await ref.delete(); const before = await immutableFinance();
    await assert.rejects(migration(), FundingError); assert.equal((await wallet.collection("fundingLots").get()).empty, true);
    assert.deepEqual(await immutableFinance(), before);
  });
}
for (const state of ["refunded", "review_required", "tombstone", "refund-record", "outbox-review"]) {
  test(`refund/tombstone ambiguity ${state} requires review`, async () => {
    const { result } = await legacy();
    if (state === "tombstone") await db.doc(`tokenTombstones/${result.purchaseId}`).set({ retained: true });
    else if (state === "refund-record") await db.doc("refunds/synthetic").set({ purchaseId: result.purchaseId });
    else if (state === "outbox-review") await db.doc(`consumptionOutbox/${result.purchaseId}`).update({ state: "review_required" });
    else await db.doc(`purchases/${result.purchaseId}`).update({ status: state });
    const before = await immutableFinance(); await assert.rejects(migration(), FundingError);
    assert.deepEqual(await immutableFinance(), before); assert.equal((await wallet.collection("fundingLots").get()).empty, true);
  });
}
test("one invalid source rolls back migration of every otherwise-valid source", async () => {
  await legacy(); const { result } = await legacy("synthetic-second");
  await wallet.collection("ledger").doc(`purchase_credit_${result.purchaseId}`).update({ delta: 999 });
  await assert.rejects(migration(), FundingError); assert.equal((await wallet.collection("fundingLots").get()).empty, true);
});
test("corrupt/orphan lot and conflicting owner are preserved and require review", async () => {
  const { result } = await legacy(); await migration(); const saved = await lot(result.purchaseId).get();
  for (const patch of [{ uid: "other" }, { originalCoins: 999 }, { availableCoins: 501 }, { allocatedCoins: "0" }]) {
    await saved.ref.set({ ...saved.data(), ...patch }); const before = (await saved.ref.get()).data();
    await assert.rejects(migration(), FundingError); assert.deepEqual((await saved.ref.get()).data(), before);
  }
  await saved.ref.set(saved.data()!); await lot("f".repeat(64)).set({ ...saved.data(), purchaseId: "f".repeat(64) });
  await assert.rejects(migration(), FundingError); assert.equal((await wallet.collection("fundingLots").get()).size, 2);
});
for (const patch of [{ paidBalance: 501 }, { paidBalance: -1 }, { paidBalance: 0.5 },
  { paidBalance: Number.MAX_SAFE_INTEGER + 1 }, { version: Number.MAX_SAFE_INTEGER + 1 }, { status: "review_required" }]) {
  test(`unsafe/unexplained wallet ${JSON.stringify(patch)} is not a funding source`, async () => {
    await legacy(); await wallet.update(patch); const before = await immutableFinance();
    await assert.rejects(migration(), FundingError); assert.deepEqual(await immutableFinance(), before);
    assert.equal((await wallet.collection("fundingLots").get()).empty, true);
  });
}
test("bounded migration refuses 129 source records without any writes", async () => {
  const batch = db.batch();
  for (let n = 0; n <= MAX_MIGRATION_RECORDS; n++) batch.create(db.doc(`purchases/${n.toString(16).padStart(64, "0")}`), { uid: "owner-a" });
  await batch.commit(); await assert.rejects(migration(), (e: unknown) => e instanceof FundingError && e.code === "migration-limit-exceeded");
  assert.equal((await wallet.collection("fundingLots").get()).empty, true); assert.equal((await wallet.get()).exists, false);
});
test("no-wallet empty history stays read-only zero", async () => {
  assert.equal((await migration()).lotCount, 0); assert.equal((await wallet.get()).exists, false);
});
test("consumed credit remains migratable", async () => {
  const { result } = await legacy(); await db.doc(`consumptionOutbox/${result.purchaseId}`).update({ state: "consumed", attempts: 1 });
  assert.equal((await migration()).createdLots, 1);
});
test("migration failure at commit produces no partial lots or audit and no financial changes", async () => {
  await legacy(); const before = await immutableFinance(); const sentinel = db.doc("failureInjection/existing"); await sentinel.create({ unchanged: true });
  const original = db.runTransaction.bind(db);
  let businessReached = 0;
  db.runTransaction = (callback, options) => original(async (tx) => {
    const result = await callback(tx);
    if (!(options && "readOnly" in options && options.readOnly)) { businessReached++; tx.create(sentinel, {}); }
    return result;
  }, options);
  try { await assert.rejects(migration(), FundingError); }
  finally { db.runTransaction = original; }
  assert.ok(businessReached > 0, "commit fault must reach the business write transaction");
  assert.equal((await wallet.collection("fundingLots").get()).empty, true);
  assert.equal((await wallet.collection("fundingMigration").get()).empty, true); assert.deepEqual(await immutableFinance(), before);
});
test("unverified principal and deployment mismatch cannot invoke migration", async () => {
  await assert.rejects(migrateHistoricalFunding(db, { uid: "owner-a", provider: "google.com" }, deployment));
  await assert.rejects(migrateHistoricalFunding(db, await principal(), { ...deployment, environment: "production" }));
  assert.equal((await db.collectionGroup("fundingLots").get()).empty, true);
});

test("corrupt prior audit cannot be silently replaced or grant reset authority", async () => {
  await legacy(); await migration();
  const ref = wallet.collection("fundingMigration").doc("current");
  await ref.update({ sourceDigest: "0".repeat(64) }); const before = await immutableFinance();
  await assert.rejects(migration(), review); assert.equal((await ref.get()).get("sourceDigest"), "0".repeat(64));
  assert.deepEqual(await immutableFinance(), before);
});
test("orphan lot blocks first credit and corrupt lot blocks duplicate without resetting data", async () => {
  const value = input(); const result = await creditVerifiedPurchase(db, value);
  await lot(result.purchaseId).update({ uid: "other" }); const before = (await lot(result.purchaseId).get()).data();
  await assert.rejects(creditVerifiedPurchase(db, value)); assert.deepEqual((await lot(result.purchaseId).get()).data(), before);
  await db.doc(`purchases/${result.purchaseId}`).delete();
  await wallet.collection("ledger").doc(`purchase_credit_${result.purchaseId}`).delete();
  await db.doc(`consumptionOutbox/${result.purchaseId}`).delete();
  const snapshot = await wallet.get(); await assert.rejects(creditVerifiedPurchase(db, value));
  assert.deepEqual((await wallet.get()).data(), snapshot.data());
});
test("migration infrastructure errors are sanitized and never persist a review or financial mutation", async () => {
  const original = db.runTransaction.bind(db);
  db.runTransaction = async () => { throw new Error("synthetic-sensitive-token-url-credential"); };
  try {
    await assert.rejects(migration(), (e: unknown) => {
      assert.ok(e instanceof FundingError); assert.equal(e.code, "funding-unavailable");
      assert.equal(String(e).includes("synthetic-sensitive"), false); assert.equal(e.cause, undefined); return true;
    });
  } finally { db.runTransaction = original; }
  assert.equal((await wallet.get()).exists, false);
});

test("migration snapshots the validated deployment before any asynchronous transaction callback", async () => {
  const config = { ...deployment, environment: "test" as "test" | "production" };
  let release!: () => void; let entered!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const original = db.runTransaction.bind(db);
  db.runTransaction = (callback, options) => original(async (tx) => { entered(); await barrier; return callback(tx); }, options);
  try {
    const pending = migrateHistoricalFunding(db, await principal(), config);
    await started; config.environment = "production"; release(); await pending;
    assert.equal((await wallet.collection("fundingMigration").doc("current").get()).get("environment"), "test");
  } finally { release(); db.runTransaction = original; }
});
