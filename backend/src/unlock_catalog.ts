import { createHash } from "node:crypto";
import { ANDROID_PACKAGE } from "./catalog.js";
import { check, exact, item, safe, SpendingError } from "./spending_contracts.js";
import type { ItemId, ItemKind } from "./spending_contracts.js";
import { isOpaqueId } from "./verification_contracts.js";
export interface UnlockCatalog {
  readonly schemaVersion: 1; readonly version: number;
  readonly entries: readonly { readonly itemKind: ItemKind; readonly itemId: ItemId; readonly paidCoins: number; readonly enabled: boolean }[];
}
/** No default prices and no publishing/activation method. Only trusted server documents are read. */
export function validateUnlockCatalog(value: unknown): asserts value is UnlockCatalog {
  exact(value, ["schemaVersion", "version", "entries"]);
  check(value.schemaVersion === 1 && safe(value.version) && value.version > 0 && Array.isArray(value.entries) && value.entries.length > 0 && value.entries.length <= 4);
  const ids = new Set<string>();
  for (const e of value.entries) {
    exact(e, ["itemKind", "itemId", "paidCoins", "enabled"]);
    check(item(e.itemKind, e.itemId) && safe(e.paidCoins) && e.paidCoins > 0 && typeof e.enabled === "boolean" && !ids.has(e.itemId as string));
    ids.add(e.itemId as string);
  }
}
export function catalogDigest(value: UnlockCatalog): string {
  validateUnlockCatalog(value);
  const entries = [...value.entries].sort((a, b) => a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0);
  return createHash("sha256").update(JSON.stringify(["nospace:unlock-catalog:v1", value.version,
    entries.map((e) => [e.itemKind, e.itemId, e.paidCoins, e.enabled])])).digest("hex");
}
export function activeCatalog(value: unknown, catalog: unknown, environment: string): UnlockCatalog {
  try {
    exact(value, ["schemaVersion", "version", "digest", "packageName", "environment"]);
    check(value.schemaVersion === 1 && value.packageName === ANDROID_PACKAGE && value.environment === environment && isOpaqueId(value.digest));
    validateUnlockCatalog(catalog); check(value.version === catalog.version && value.digest === catalogDigest(catalog));
    return catalog;
  } catch { throw new SpendingError("catalog-unavailable"); }
}
