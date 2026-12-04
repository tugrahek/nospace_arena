import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import { auditFinancialHistory } from "../src/financial_audit.js";
import { verifyShadowCheckpoint, ShadowAuditError } from "../src/financial_audit_contracts.js";
import { auditSpending } from "../src/spending_audit.js";
import { PaidUnlockService } from "../src/paid_unlock_service.js";
import { spendIdentity, SpendingError } from "../src/spending_contracts.js";
import { clearEmulator, deployment, emulatorDatabase, principal } from "./verification-fixtures.js";
import { financeSnapshot, fixtureCatalog, request, seedCatalog, seedFunding } from "./paid_unlock_fixtures.js";
import { spendingFixtureGuard } from "./paid_unlock_test_guard.js";

const db = emulatorDatabase(); const wallet = db.doc("wallets/owner-a");
beforeEach(clearEmulator); after(() => db.terminate());
const run = async (pageSize = 64) => auditFinancialHistory(db, await principal(), deployment, { pageSize });
const v1 = () => db.runTransaction((tx) => auditSpending(tx, db, "owner-a", "test"), { readOnly: true });
const buy = async (n = 1) => new PaidUnlockService(db, deployment).purchase(await principal(), request(n));
const integrity = (e: unknown) => e instanceof ShadowAuditError && e.code === "shadow-integrity-failed";

for (const n of [0, 1, 32, 128]) test(`shadow emulator agrees with V1 for ${n} valid sources without writes`, async () => {
  await seedFunding(db, n); const before = await financeSnapshot(db); const expected = await v1(); const report = await run(17);
  assert.equal(report.checkpoint.paidBalance, expected.wallet.paidBalance);
  assert.equal(report.checkpoint.walletVersion, expected.wallet.version); assert.equal(report.checkpoint.counts.fundingLots, expected.lots.length);
  assert.deepEqual(await financeSnapshot(db), before); assert.equal(report.checkpoint.authority, "none");
});
test("shadow emulator validates actual spend, V1 FIFO, replay and exact refund reverse references", async () => {
  await seedCatalog(db); const ids = await seedFunding(db, 33); const result = await buy(); await buy();
  const before = await financeSnapshot(db); const a = await run(1); const b = await run(64); const expected = await v1();
  verifyShadowCheckpoint(a.checkpoint, b.checkpoint); assert.equal(a.checkpoint.allocatedCoins, result.historicalOutcome.debit);
  assert.equal(a.checkpoint.paidBalance, expected.wallet.paidBalance); assert.equal(a.checkpoint.counts.spendAllocations, 1);
  const links = await wallet.collection("spendAllocations").where("purchaseIds", "array-contains", [...ids].sort()[0]!).get();
  assert.equal(links.size, 1); assert.equal(links.docs[0]!.id, result.historicalOutcome.spendId);
  assert.deepEqual(await financeSnapshot(db), before);
});
for (const count of [129, 257]) test(`shadow emulator independent oracle accepts ${count} valid credits beyond V1 bounds`, async (t) => {
  await seedFunding(db, count); const before = await financeSnapshot(db); const report = await run(31);
  assert.equal(report.checkpoint.originalCoins, Number(BigInt(count) * 500n)); assert.equal(report.checkpoint.availableCoins, count * 500);
  assert.equal(report.checkpoint.allocatedCoins, 0); assert.equal(report.checkpoint.walletVersion, count);
  assert.equal(report.checkpoint.counts.spendAllocations, 0); assert.equal(report.checkpoint.counts.ledger, count);
  await assert.rejects(v1(), (e: unknown) => e instanceof SpendingError && e.code === "audit-limit-exceeded");
  assert.deepEqual(await financeSnapshot(db), before); t.diagnostic(JSON.stringify({ scenario: `${count}-emulator-credit-lots`, ...report.costs }));
});
test("shadow emulator handles 129+ legitimate business receipts without fabricated grants", async () => {
  await seedCatalog(db); await seedFunding(db); await buy(); const second = await buy(2); const receipt = second.historicalOutcome;
  assert.equal(receipt.outcome, "already-owned"); spendingFixtureGuard(); const batch = db.batch();
  for (let n = 3; n <= 131; n++) {
    const req = request(n); const spendId = spendIdentity("owner-a", req.requestId);
    batch.create(wallet.collection("spendReceipts").doc(spendId), { ...receipt, request: req, spendId });
  }
  await batch.commit(); const before = await financeSnapshot(db); const report = await run(13);
  assert.equal(report.checkpoint.counts.spendReceipts, 131); assert.equal(report.checkpoint.counts.spendAllocations, 1);
  assert.equal(report.checkpoint.entitlementVersion, 1); assert.deepEqual(await financeSnapshot(db), before);
});
const faults = ["missing source", "missing receipt", "changed historical catalog", "refund source", "tombstoned source", "review outbox", "corrupt ledger", "nanosecond conflict"];
for (const fault of faults) test(`shadow emulator detects ${fault} and agrees with V1 fail-closed`, async () => {
  await seedCatalog(db); const ids = await seedFunding(db, 2); const outcome = await buy(); const source = ids[0]!;
  if (fault === "missing source") await db.doc(`purchases/${source}`).delete();
  if (fault === "missing receipt") await wallet.collection("spendReceipts").doc(outcome.historicalOutcome.spendId).delete();
  if (fault === "changed historical catalog") await db.doc("paidUnlockCatalogVersions/1").set(fixtureCatalog(301));
  if (fault === "refund source") await db.doc("refunds/synthetic").create({ purchaseId: source });
  if (fault === "tombstoned source") await db.doc(`tokenTombstones/${source}`).create({});
  if (fault === "review outbox") await db.doc(`consumptionOutbox/${source}`).update({ state: "review_required" });
  if (fault === "corrupt ledger") await wallet.collection("ledger").doc(`unlock_debit_${outcome.historicalOutcome.spendId}`).update({ balanceAfter: 999 });
  if (fault === "nanosecond conflict") {
    const ref = wallet.collection("spendAllocations").doc(outcome.historicalOutcome.spendId); const before = await ref.get();
    const time = before.get("createdAt") as Timestamp; const changed = new Timestamp(time.seconds + Math.floor((time.nanoseconds + 1000) / 1000000000), (time.nanoseconds + 1000) % 1000000000);
    await ref.update({ createdAt: changed }); assert.notEqual((await ref.get()).get("createdAt").nanoseconds, time.nanoseconds);
  }
  const before = await financeSnapshot(db); await assert.rejects(run(), integrity); await assert.rejects(v1());
  assert.deepEqual(await financeSnapshot(db), before);
});
test("shadow emulator rejects malformed allocation boundary+1 without claiming 129 legitimate rights", async () => {
  await seedFunding(db); spendingFixtureGuard(); const batch = db.batch();
  for (let n = 1; n <= 129; n++) batch.create(wallet.collection("spendAllocations").doc(n.toString(16).padStart(64, "0")), { invalid: true });
  await batch.commit(); const before = await financeSnapshot(db); await assert.rejects(run(), integrity);
  assert.deepEqual(await financeSnapshot(db), before);
});
test("shadow adapter is authenticated/deployment-pinned and performs no mutation or live provider call", async () => {
  await seedFunding(db); const before = await financeSnapshot(db);
  await assert.rejects(auditFinancialHistory(db, {} as Awaited<ReturnType<typeof principal>>, deployment));
  await assert.rejects(auditFinancialHistory(db, await principal(), { ...deployment, projectId: "wrong-project" }));
  const report = await run(); assert.equal(report.checkpoint.trustedRoot, false); assert.deepEqual(await financeSnapshot(db), before);
});
