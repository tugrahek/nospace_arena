import type { Firestore } from "firebase-admin/firestore";
import { assertGooglePrincipal } from "./auth.js";
import type { WalletPrincipal } from "./auth.js";
import { assertDeployment } from "./verification_contracts.js";
import type { WalletDeployment } from "./verification_contracts.js";
import { activeCatalog } from "./unlock_catalog.js";
import { CreditError } from "./credit.js";
import { currentWallet } from "./spending_audit.js";
import { check, itemKey, safe, SpendingError, validateEntitlement, validateEntitlementState } from "./spending_contracts.js";
import type { UnlockEntitlement } from "./spending_contracts.js";
/** Only stored active catalog/version/digest are authority; no production defaults or activation. */
export async function getPaidCatalog(db: Firestore, principal: WalletPrincipal, deployment: WalletDeployment) {
  assertGooglePrincipal(principal); assertDeployment(db, deployment); const environment = deployment.environment;
  return db.runTransaction(async (tx) => {
    const pointer = await tx.get(db.doc("paidUnlockCatalog/active")); const version: unknown = pointer.get("version");
    if (!safe(version) || version < 1) throw new SpendingError("catalog-unavailable");
    const catalog = await tx.get(db.doc(`paidUnlockCatalogVersions/${version}`));
    return activeCatalog(pointer.data(), catalog.data(), environment);
  }, { readOnly: true });
}
/** Complete bounded owner projection in ONE read-only snapshot, never cached/client ownership. */
export async function getPaidEntitlements(db: Firestore, principal: WalletPrincipal, deployment: WalletDeployment) {
  assertGooglePrincipal(principal); assertDeployment(db, deployment);
  const uid = principal.uid; const environment = deployment.environment;
  return db.runTransaction(async (tx) => {
    const ref = db.doc(`wallets/${uid}`);
    const [wallet, rights, state] = await Promise.all([
      tx.get(ref), tx.get(ref.collection("entitlements").limit(5)), tx.get(ref.collection("entitlementState").doc("current")),
    ]);
    check(rights.size <= 4); const w = currentWallet(wallet.data(), uid);
    const data: unknown = state.data(); if (data !== undefined) validateEntitlementState(data, uid, environment);
    const version = data?.version ?? 0; check(version === rights.size);
    const versions = new Set<number>(); const items: UnlockEntitlement[] = [];
    for (const doc of rights.docs) {
      const value: unknown = doc.data(); validateEntitlement(value, uid, environment);
      check(doc.id === itemKey(value) && value.version <= version && !versions.has(value.version));
      versions.add(value.version); items.push(value);
    }
    for (let n = 1; n <= version; n++) check(versions.has(n));
    check(wallet.exists || version === 0);
    items.sort((a, b) => itemKey(a) < itemKey(b) ? -1 : itemKey(a) > itemKey(b) ? 1 : 0);
    return { currentWallet: w, currentWalletExists: wallet.exists, currentEntitlementVersion: version, items };
  }, { readOnly: true }).catch((error: unknown) => {
    if (error instanceof CreditError) throw new SpendingError("spending-review-required");
    throw error;
  });
}
