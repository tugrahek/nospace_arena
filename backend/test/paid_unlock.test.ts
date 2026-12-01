import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import { creditVerifiedPurchase } from "../src/credit.js";
import { PaidUnlockService } from "../src/paid_unlock_service.js";
import { SpendingError, spendIdentity } from "../src/spending_contracts.js";
import { clearEmulator, deployment, emulatorDatabase, principal } from "./verification-fixtures.js";
import { financeSnapshot, fixtureCatalog, request, seedCatalog, seedFunding } from "./paid_unlock_fixtures.js";
const db = emulatorDatabase();
const service = () => new PaidUnlockService(db, deployment);
const buy = async (n = 1, item: ReturnType<typeof request>["itemId"] = "drag") => service().purchase(await principal(), request(n, item));
const wallet = db.doc("wallets/owner-a");
beforeEach(clearEmulator); after(() => db.terminate());
const errorCode = (code: string) => (e: unknown) => e instanceof SpendingError && e.code === code;
async function ready(count = 1, price = 300) { await seedCatalog(db, fixtureCatalog(price)); return seedFunding(db, count); }
async function rejectsWithoutWrites(action: () => Promise<unknown>, code = "spending-review-required") {
  const before = await financeSnapshot(db); await assert.rejects(action(), errorCode(code));
  assert.deepEqual(await financeSnapshot(db), before);
}

test("atomic success commits debit, FIFO lots, ledger, entitlement/version and immutable receipt/evidence", async () => {
  const ids = await ready(2); const result = await buy(); const receipt = result.historicalOutcome;
  assert.equal(receipt.outcome, "purchased"); assert.equal(receipt.debit, 300); assert.equal(receipt.walletVersion, 3);
  assert.equal(result.currentWallet.paidBalance, 700); assert.equal(receipt.entitlementVersion, 1);
  const first = [...ids].sort()[0]!;
  assert.deepEqual(receipt.funding, [{ purchaseId: first, coins: 300 }]);
  assert.deepEqual((await wallet.collection("spendAllocations").doc(receipt.spendId).get()).data(), receipt);
  assert.deepEqual((await wallet.collection("spendReceipts").doc(receipt.spendId).get()).data(), receipt);
  const lot = await wallet.collection("fundingLots").doc(first).get();
  assert.equal(lot.get("allocatedCoins"), 300); assert.equal(lot.get("availableCoins"), 200);
  assert.equal((await wallet.collection("ledger").doc(`unlock_debit_${receipt.spendId}`).get()).get("delta"), -300);
  assert.equal((await wallet.collection("entitlements").doc("character_drag").get()).get("spendId"), receipt.spendId);
  assert.equal((await wallet.collection("entitlementState").doc("current").get()).get("version"), 1);
  assert.equal((await wallet.collection("spendAllocations").where("purchaseIds", "array-contains", first).get()).size, 1);
});
test("duplicate request returns historical receipt byte-identically without further financial writes", async () => {
  await ready(2); const first = await buy(); const before = await financeSnapshot(db);
  assert.deepEqual((await buy()).historicalOutcome, first.historicalOutcome); assert.deepEqual(await financeSnapshot(db), before);
});
test("same request changed item or catalog payload is rejected without writes", async () => {
  await ready(); await buy(); await rejectsWithoutWrites(() => buy(1, "halt"), "request-conflict");
  await rejectsWithoutWrites(async () => service().purchase(await principal(), { ...request(), catalogVersion: 2 }), "request-conflict");
});
test("parallel identical requests create exactly one allocation and debit", async () => {
  await ready(); const results = await Promise.all(Array.from({ length: 4 }, () => buy()));
  assert.ok(results.every((r) => r.historicalOutcome.spendId === results[0]!.historicalOutcome.spendId));
  assert.equal((await wallet.get()).get("paidBalance"), 200); assert.equal((await wallet.collection("spendAllocations").get()).size, 1);
});
test("concurrent same-item requests debit once and preserve zero-debit already-owned outcomes", async () => {
  await ready(2); const results = await Promise.all([buy(1), buy(2), buy(3)]);
  assert.deepEqual(results.map((r) => r.historicalOutcome.outcome).sort(), ["already-owned", "already-owned", "purchased"]);
  assert.equal(results.reduce((n, r) => n + r.historicalOutcome.debit, 0), 300);
  assert.equal((await wallet.get()).get("paidBalance"), 700);
});
test("concurrent different-item spends cannot overspend", async () => {
  await ready(); const results = await Promise.all([buy(1), buy(2, "halt")]);
  assert.deepEqual(results.map((r) => r.historicalOutcome.outcome).sort(), ["insufficient-balance", "purchased"]);
  const debit = results.reduce((n, r) => n + r.historicalOutcome.debit, 0);
  assert.equal((await wallet.get()).get("paidBalance"), 500 - debit);
  assert.equal((await wallet.collection("spendAllocations").get()).size, 1);
});
test("different-item success increments account entitlement version without rewriting older receipts", async () => {
  await ready(3); const first = await buy(); const second = await buy(2, "halt");
  assert.equal(second.historicalOutcome.entitlementVersion, 2); assert.equal(second.currentWallet.paidBalance, 800);
  const retry = await buy(); assert.deepEqual(retry.historicalOutcome, first.historicalOutcome);
  assert.equal(retry.currentEntitlementVersion, 2); assert.equal(retry.currentWallet.paidBalance, 800); assert.equal(retry.currentEntitlement!.itemId, "drag");
});
test("concurrent new credit and spending preserve current funding conservation", async () => {
  await ready(); await Promise.all([buy(), creditVerifiedPurchase(db, { uid: "owner-a", packageName: "com.tugrahek.nospace",
    purchaseToken: "synthetic-concurrent-credit", sku: "coins_500", quantity: 1, environment: "test", accountBinding: "synthetic-binding",
    purchaseState: "purchased", verifiedAt: Timestamp.now(), acknowledgementDeadlineAt: Timestamp.fromMillis(Date.now() + 3600000) })]);
  assert.equal((await wallet.get()).get("paidBalance"), 700); assert.equal((await wallet.get()).get("version"), 3);
  const next = await buy(2, "halt"); assert.equal(next.currentWallet.paidBalance, 300);
});
test("real emulator commit rejection rolls back all financial and receipt writes", async () => {
  await ready(); const sentinel = db.doc("failureInjection/existing"); await sentinel.create({ unchanged: true });
  const original = db.runTransaction.bind(db);
  db.runTransaction = (callback, options) => original(async (tx) => { const result = await callback(tx); tx.create(sentinel, {}); return result; }, options);
  try { await rejectsWithoutWrites(() => buy(), "spending-unavailable"); } finally { db.runTransaction = original; }
  assert.equal((await wallet.collection("spendReceipts").get()).size, 0);
});
test("insufficient balance is immutable historical business outcome, even after later credits", async () => {
  await ready(); const original = await buy(1, "frost"); assert.equal(original.historicalOutcome.outcome, "insufficient-balance");
  assert.equal(original.historicalOutcome.debit, 0); assert.deepEqual(original.historicalOutcome.funding, []);
  await creditVerifiedPurchase(db, { uid: "owner-a", packageName: "com.tugrahek.nospace", purchaseToken: "synthetic-later-credit",
    sku: "coins_500", quantity: 1, environment: "test", accountBinding: "synthetic-binding", purchaseState: "purchased",
    verifiedAt: Timestamp.now(), acknowledgementDeadlineAt: Timestamp.fromMillis(Date.now() + 3600000) });
  assert.deepEqual((await buy(1, "frost")).historicalOutcome, original.historicalOutcome);
  assert.equal((await buy(2, "frost")).historicalOutcome.outcome, "purchased");
});
test("missing wallet yields zero-only insufficient outcome, never creates wallet or funding", async () => {
  await seedCatalog(db); const r = await buy(); assert.equal(r.historicalOutcome.outcome, "insufficient-balance");
  assert.equal((await wallet.get()).exists, false); assert.equal(r.currentWallet.version, 0);
});
test("catalog-changed and disabled items preserve zero-debit receipts", async () => {
  await ready(); const p = await principal(); const r = await service().purchase(p, { ...request(), catalogVersion: 2 });
  assert.equal(r.historicalOutcome.outcome, "catalog-changed"); assert.equal(r.historicalOutcome.price, null); assert.equal(r.historicalOutcome.debit, 0);
  const c = fixtureCatalog(); const disabled = { ...c, version: 2, entries: c.entries.map((e) => ({ ...e, enabled: false })) };
  await seedCatalog(db, disabled); assert.deepEqual((await service().purchase(p, { ...request(), catalogVersion: 2 })).historicalOutcome, r.historicalOutcome);
  assert.equal((await service().purchase(p, { ...request(2), catalogVersion: 2 })).historicalOutcome.outcome, "catalog-changed");
  assert.equal((await wallet.get()).get("paidBalance"), 500);
});
test("missing or malformed active catalog fails closed without receipts", async () => {
  await seedFunding(db); await rejectsWithoutWrites(() => buy(), "catalog-unavailable");
  await db.doc("paidUnlockCatalog/active").set({ version: 1 }); await rejectsWithoutWrites(() => buy(), "catalog-unavailable");
});
for (const status of ["review_required", "closed"]) {
  test(`wallet ${status} blocks all spending`, async () => { await ready(); await wallet.update({ status }); await rejectsWithoutWrites(() => buy()); });
}
for (const field of ["negative-balance", "unsafe-balance", "unsafe-version", "missing-lot", "orphan-lot", "lot-owner", "lot-amount", "lot-identity", "lot-sum", "lot-extra", "unexplained-balance", "missing-source", "missing-ledger", "source-owner", "source-package", "source-environment", "source-amount", "missing-outbox", "refunded", "review-source", "tombstone", "refund-marker", "outbox-review", "forged-migration-audit"]) {
  test(`financial corruption ${field} fails without any writes`, async () => {
    const [id] = await ready(); const l = wallet.collection("fundingLots").doc(id!); const p = db.doc(`purchases/${id}`);
    if (field === "negative-balance") await wallet.update({ paidBalance: -1 });
    if (field === "unsafe-balance") await wallet.update({ paidBalance: Number.MAX_SAFE_INTEGER + 1 });
    if (field === "unsafe-version") await wallet.update({ version: Number.MAX_SAFE_INTEGER + 1 });
    if (field === "missing-lot") await l.delete();
    if (field === "orphan-lot") await wallet.collection("fundingLots").doc("0".repeat(64)).create((await l.get()).data()!);
    if (field === "lot-owner") await l.update({ uid: "owner-b" });
    if (field === "lot-amount") await l.update({ originalCoins: 1500, availableCoins: 1500 });
    if (field === "lot-identity") await l.update({ purchaseId: "0".repeat(64) });
    if (field === "lot-sum") await l.update({ availableCoins: 499 });
    if (field === "lot-extra") await l.update({ unauthorized: true });
    if (field === "unexplained-balance" || field === "forged-migration-audit") await wallet.update({ paidBalance: 501 });
    if (field === "forged-migration-audit") await wallet.collection("fundingMigration").doc("current").set({ walletVersion: 1, availableCoins: 501 });
    if (field === "missing-source") await p.delete();
    if (field === "missing-ledger") await wallet.collection("ledger").doc(`purchase_credit_${id}`).delete();
    if (field === "source-owner") await p.update({ uid: "owner-b" });
    if (field === "source-package") await p.update({ packageName: "foreign.app" });
    if (field === "source-environment") await p.update({ environment: "production" });
    if (field === "source-amount") await p.update({ coins: 1500 });
    if (field === "missing-outbox") await db.doc(`consumptionOutbox/${id}`).delete();
    if (field === "refunded") await p.update({ status: "refunded" });
    if (field === "review-source") await p.update({ status: "review_required" });
    if (field === "tombstone") await db.doc(`tokenTombstones/${id}`).create({ blocked: true });
    if (field === "refund-marker") await db.doc("refunds/synthetic").create({ purchaseId: id });
    if (field === "outbox-review") await db.doc(`consumptionOutbox/${id}`).update({ state: "review_required" });
    await rejectsWithoutWrites(() => buy());
  });
}
for (const status of ["revoked", "review_required"]) {
  test(`paid entitlement ${status} blocks new repurchase but historical outcome remains distinct`, async () => {
    await ready(2); const first = await buy(); await wallet.collection("entitlements").doc("character_drag").update({ status });
    await rejectsWithoutWrites(() => buy(2)); const retry = await buy();
    assert.deepEqual(retry.historicalOutcome, first.historicalOutcome); assert.equal(retry.currentEntitlement!.status, status);
  });
}
for (const kind of ["missing-allocation", "changed-allocation", "missing-receipt", "changed-receipt", "missing-debit", "lot-allocation", "wrong-entitlement", "state-version", "old-catalog-changed"]) {
  test(`immutable history corruption ${kind} blocks subsequent spend`, async () => {
    const [id] = await ready(2); const r = (await buy()).historicalOutcome; const a = wallet.collection("spendAllocations").doc(r.spendId);
    if (kind === "missing-allocation") await a.delete();
    if (kind === "changed-allocation") await a.update({ debit: 301 });
    if (kind === "missing-receipt") await wallet.collection("spendReceipts").doc(r.spendId).delete();
    if (kind === "changed-receipt") await wallet.collection("spendReceipts").doc(r.spendId).update({ outcome: "already-owned" });
    if (kind === "missing-debit") await wallet.collection("ledger").doc(`unlock_debit_${r.spendId}`).delete();
    if (kind === "lot-allocation") await wallet.collection("fundingLots").doc(id!).update({ allocatedCoins: 1, availableCoins: 499 });
    if (kind === "wrong-entitlement") await wallet.collection("entitlements").doc("character_drag").update({ spendId: "0".repeat(64) });
    if (kind === "state-version") await wallet.collection("entitlementState").doc("current").update({ version: 0 });
    if (kind === "old-catalog-changed") {
      await seedCatalog(db, { ...fixtureCatalog(), version: 2 });
      await db.doc("paidUnlockCatalogVersions/1").update({ version: 2 });
    }
    await rejectsWithoutWrites(() => buy(2, "halt"));
  });
}
test("exact 32-lot allocation commits and 33-lot allocation rejects entirely", async () => {
  await ready(33, 16000); const r = await buy(); assert.equal(r.historicalOutcome.funding.length, 32);
  await clearEmulator(); await ready(33, 16001); await rejectsWithoutWrites(() => buy(), "allocation-limit-exceeded");
});
test("full 128-funding audit succeeds; 129 sources or lots fail without truncation", async () => {
  await ready(128); assert.equal((await buy()).historicalOutcome.outcome, "purchased");
  await clearEmulator(); await ready(129); await rejectsWithoutWrites(() => buy(), "audit-limit-exceeded");
});
for (const count of [128, 129]) {
  test(`allocation audit detects ${count} records with no silent truncation`, async () => {
    await ready(); const batch = db.batch();
    for (let n = 0; n < count; n++) batch.create(wallet.collection("spendAllocations").doc(n.toString(16).padStart(64, "0")), { unknown: true });
    await batch.commit(); await rejectsWithoutWrites(() => buy(), count === 129 ? "audit-limit-exceeded" : "spending-review-required");
  });
}
test("cross-account request identities and funds remain isolated", async () => {
  await ready(); await seedFunding(db, 1, "owner-b"); const a = await buy();
  const b = await service().purchase(await principal("good-b"), request());
  assert.notEqual(a.historicalOutcome.spendId, b.historicalOutcome.spendId);
  assert.equal(b.currentWallet.uid, "owner-b"); assert.equal(b.currentWallet.paidBalance, 200);
  assert.ok(b.historicalOutcome.funding.every((f) => !a.historicalOutcome.purchaseIds.includes(f.purchaseId)));
});
test("unverified principals, client UIDs and deployment mismatch confer no spending authority", async () => {
  await ready(); const before = await financeSnapshot(db);
  await assert.rejects(service().purchase({ uid: "owner-a", provider: "google.com" }, request()));
  await assert.rejects(service().purchase(await principal(), { ...request(), uid: "owner-b" }));
  assert.throws(() => new PaidUnlockService(db, { ...deployment, environment: "production" }));
  assert.deepEqual(await financeSnapshot(db), before);
});
test("infrastructure errors are sanitized, transient and do not leave business receipts", async () => {
  const original = db.runTransaction.bind(db); db.runTransaction = async () => { throw new Error("synthetic-token-url-secret"); };
  try { await assert.rejects(buy(), (e: unknown) => {
    assert.ok(e instanceof SpendingError); assert.equal(e.code, "spending-unavailable"); assert.equal(e.cause, undefined);
    assert.equal(String(e).includes("synthetic-token"), false); return true;
  }); } finally { db.runTransaction = original; }
  assert.equal((await wallet.collection("spendReceipts").get()).size, 0);
});
test("input and deployment snapshot cannot mutate across async transaction barrier", async () => {
  await ready(); const input = request(); const config: { environment: "test"; projectId: string; otherEnvironmentProjectId: string } = { ...deployment }; const instance = new PaidUnlockService(db, config);
  let release!: () => void; let entered!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; }); const started = new Promise<void>((resolve) => { entered = resolve; });
  const original = db.runTransaction.bind(db); db.runTransaction = (callback, options) => original(async (tx) => { entered(); await barrier; return callback(tx); }, options);
  try {
    const pending = instance.purchase(await principal(), input); await started;
    (input as {itemId: string}).itemId = "halt"; config.projectId = "untrusted-project"; release();
    const r = await pending; assert.equal(r.historicalOutcome.request.itemId, "drag"); assert.equal(r.historicalOutcome.environment, "test");
  } finally { release(); db.runTransaction = original; }
});
test("corrupt same-request successful receipt cannot authorize replay as a new grant", async () => {
  await ready(); const r = await buy(); const id = spendIdentity("owner-a", request().requestId);
  assert.equal(id, r.historicalOutcome.spendId); await wallet.collection("spendReceipts").doc(id).update({ debit: 0 });
  await rejectsWithoutWrites(() => buy());
});

for (const kind of ["missing-state", "unsafe-state", "extra-entitlement", "orphan-ledger", "allocation-order"]) {
  test(`complete audit rejects ${kind} evidence without mutation`, async () => {
    await ready(2, 600); const result = await buy(); const receipt = result.historicalOutcome;
    if (kind === "missing-state") await wallet.collection("entitlementState").doc("current").delete();
    if (kind === "unsafe-state") await wallet.collection("entitlementState").doc("current").update({ version: Number.MAX_SAFE_INTEGER + 1 });
    if (kind === "extra-entitlement") await wallet.collection("entitlements").doc("arena_ember").create({ unknown: true });
    if (kind === "orphan-ledger") await wallet.collection("ledger").doc("orphan").create({ walletVersion: 4, delta: 1 });
    if (kind === "allocation-order") {
      const funding = [...receipt.funding].reverse(); const purchaseIds = funding.map((f) => f.purchaseId);
      await wallet.collection("spendReceipts").doc(receipt.spendId).update({ funding, purchaseIds });
      await wallet.collection("spendAllocations").doc(receipt.spendId).update({ funding, purchaseIds });
      await wallet.collection("entitlements").doc("character_drag").update({ funding });
    }
    await rejectsWithoutWrites(() => buy(2, "halt"));
  });
}
test("successful sequential spends retain every original credit and consumption record", async () => {
  await ready(3);
  const snapshot = async () => Promise.all(["purchases", "consumptionOutbox"].map(async (c) => (await db.collection(c).get()).docs.map((d) => [d.id, d.data(), d.updateTime])));
  const before = await snapshot(); const credits = (await wallet.collection("ledger").get()).docs.map((d) => [d.id, d.data(), d.updateTime]);
  await buy(); await buy(2, "halt"); await buy(3, "ember");
  assert.deepEqual(await snapshot(), before);
  for (const [id, data, time] of credits) { const d = await wallet.collection("ledger").doc(id as string).get(); assert.deepEqual([d.id, d.data(), d.updateTime], [id, data, time]); }
  assert.equal((await wallet.get()).get("paidBalance"), 300);
});

for (const target of ["debit-ledger", "receipt-copy", "replay-allocation-copy"]) {
  for (const shape of ["tagged-array", "plain-object", "different-nanoseconds"]) {
    test(`P2 ${target} ${shape} rejects without any financial writes`, async () => {
      await ready(2); const receipt = (await buy()).historicalOutcome; const time = receipt.createdAt;
      const malformed = shape === "tagged-array" ? ["timestamp", time.seconds, time.nanoseconds] :
        shape === "plain-object" ? { seconds: time.seconds, nanoseconds: time.nanoseconds } :
          // Firestore persists microseconds; a 1ns write would be truncated back to the original.
          new Timestamp(time.seconds, time.nanoseconds + 1000);
      const ref = target === "debit-ledger" ? wallet.collection("ledger").doc(`unlock_debit_${receipt.spendId}`) :
        target === "receipt-copy" ? wallet.collection("spendReceipts").doc(receipt.spendId) :
          wallet.collection("spendAllocations").doc(receipt.spendId);
      await ref.update({ createdAt: malformed });
      if (shape === "different-nanoseconds") {
        const stored: unknown = (await ref.get()).get("createdAt");
        assert.ok(stored instanceof Timestamp && !stored.isEqual(time), "fault must survive Firestore timestamp precision");
      }
      await rejectsWithoutWrites(() => target === "replay-allocation-copy" ? buy() : buy(2, "halt"));
      assert.equal((await wallet.collection("spendReceipts").get()).size, 1);
    });
  }
}
