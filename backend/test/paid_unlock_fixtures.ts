import { Timestamp } from "firebase-admin/firestore";
import type { Firestore } from "firebase-admin/firestore";
import { catalogDigest } from "../src/unlock_catalog.js";
import type { UnlockCatalog } from "../src/unlock_catalog.js";
import { spendingFixtureGuard } from "./paid_unlock_test_guard.js";
import { purchaseIdentity } from "../src/purchase_identity.js";
import { fundingFromCredit } from "../src/funding_lots.js";
import type { UnlockRequest } from "../src/spending_contracts.js";

export const request = (n = 1, itemId: UnlockRequest["itemId"] = "drag"): UnlockRequest => ({ requestId: n.toString(16).padStart(64, "0"),
  itemKind: itemId === "drag" || itemId === "halt" ? "character" : "arena", itemId, catalogVersion: 1 });
/** Test fixtures only, never production price defaults. */
export function fixtureCatalog(price = 300): UnlockCatalog {
  return { schemaVersion: 1, version: 1, entries: [
    { itemKind: "character", itemId: "drag", paidCoins: price, enabled: true },
    { itemKind: "character", itemId: "halt", paidCoins: 400, enabled: true },
    { itemKind: "arena", itemId: "ember", paidCoins: 500, enabled: true },
    { itemKind: "arena", itemId: "frost", paidCoins: 700, enabled: true },
  ] };
}
export async function seedCatalog(db: Firestore, catalog = fixtureCatalog()) {
  spendingFixtureGuard();
  await db.doc(`paidUnlockCatalogVersions/${catalog.version}`).create(catalog);
  await db.doc("paidUnlockCatalog/active").set({ schemaVersion: 1, version: catalog.version, digest: catalogDigest(catalog),
    packageName: "com.tugrahek.nospace", environment: "test" });
}
/** Authoritative synthetic source chain, batch-written solely to the guarded localhost demo emulator. */
export async function seedFunding(db: Firestore, count = 1, uid = "owner-a") {
  spendingFixtureGuard(); const now = new Timestamp(1_700_000_000, 123);
  let batch = db.batch(); let writes = 0; const ids: string[] = [];
  for (let n = 0; n < count; n++) {
    const id = purchaseIdentity("com.tugrahek.nospace", `synthetic-${uid}-${n}`); ids.push(id);
    const p = { purchaseId: id, uid, packageName: "com.tugrahek.nospace", sku: "coins_500", quantity: 1, coins: 500,
      catalogVersion: 1, environment: "test", accountBinding: "synthetic-binding", status: "credited", verifiedAt: now };
    const l = { eventId: `purchase_credit_${id}`, uid, cause: { kind: "purchase_credit", purchaseId: id }, delta: 500,
      balanceAfter: (n + 1) * 500, walletVersion: n + 1, createdAt: now };
    batch.create(db.doc(`purchases/${id}`), p);
    batch.create(db.doc(`wallets/${uid}/ledger/purchase_credit_${id}`), l);
    batch.create(db.doc(`wallets/${uid}/fundingLots/${id}`), fundingFromCredit(p, l, uid, id, "test"));
    batch.create(db.doc(`consumptionOutbox/${id}`), { purchaseId: id, uid, state: "pending", attempts: 0,
      nextAttemptAt: now, acknowledgementDeadlineAt: Timestamp.fromMillis(now.toMillis() + 3600000) });
    writes += 4;
    if (writes >= 400) { await batch.commit(); batch = db.batch(); writes = 0; }
  }
  batch.set(db.doc(`wallets/${uid}`), { schemaVersion: 1, uid, paidBalance: count * 500, version: count,
    status: "active", updatedAt: now }); await batch.commit(); return ids;
}
export async function financeSnapshot(db: Firestore) {
  const collections = ["wallets", "purchases", "ledger", "fundingLots", "consumptionOutbox", "spendReceipts", "spendAllocations", "entitlements", "entitlementState"];
  return Promise.all(collections.map(async (name) => (await db.collectionGroup(name).get()).docs
    .map((d) => [d.ref.path, d.data(), d.updateTime]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))));
}
