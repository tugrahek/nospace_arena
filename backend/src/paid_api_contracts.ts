import { ApiError } from "./api_contracts.js";
import { validateWallet } from "./credit.js";
import { check, exact, item, safe, spendIdentity, timestamp, unlockRequest, validateEntitlement, validateReceipt } from "./spending_contracts.js";
import type { ItemId, ItemKind, UnlockOutcome, UnlockRequest } from "./spending_contracts.js";
import { validateUnlockCatalog } from "./unlock_catalog.js";
import { isOpaqueId } from "./verification_contracts.js";

export interface WalletDto { readonly paidBalance: number; readonly version: number; readonly status: "active" | "review_required" | "closed"; readonly updatedAt: string | null }
export interface EntitlementDto { readonly itemKind: ItemKind; readonly itemId: ItemId; readonly status: "active" | "revoked" | "review_required"; readonly version: number; readonly updatedAt: string; readonly usable: boolean }
export interface HistoryDto {
  readonly spendId: string; readonly request: UnlockRequest; readonly outcome: UnlockOutcome;
  readonly debit: number; readonly price: number | null; readonly evaluatedCatalogVersion: number;
  readonly balanceAfter: number; readonly walletVersion: number; readonly entitlementVersion: number; readonly createdAt: string;
}
export interface ResultDto { readonly historicalOutcome: HistoryDto; readonly currentWallet: WalletDto; readonly currentEntitlement: EntitlementDto | null; readonly currentEntitlementVersion: number }
export interface EntitlementsDto { readonly currentWallet: WalletDto; readonly currentEntitlementVersion: number; readonly items: readonly EntitlementDto[] }
export interface CatalogDto { readonly catalogVersion: number; readonly entries: readonly { readonly itemKind: ItemKind; readonly itemId: ItemId; readonly paidCoins: number; readonly enabled: boolean }[] }

function iso(value: unknown): string { check(timestamp(value)); return value.toDate().toISOString(); }
function validIso(value: unknown): boolean { return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value) && new Date(value).toISOString() === value; }
function signed(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value); }
/** Projection errors can happen AFTER commit: sanitize as ambiguous 503, never business failure. */
function project<T>(operation: () => T): T {
  try { const result = operation(); JSON.stringify(result); return result; }
  catch { throw new ApiError(503, "temporarily-unavailable", 5); }
}
export function validateWalletDto(value: unknown): asserts value is WalletDto {
  exact(value, ["paidBalance", "version", "status", "updatedAt"]);
  check(signed(value.paidBalance) && safe(value.version) && ["active", "review_required", "closed"].includes(value.status as string));
  check(value.updatedAt === null ? value.paidBalance === 0 && value.version === 0 && value.status === "active" : validIso(value.updatedAt));
}
function walletDto(value: unknown, exists: unknown, uid: string): WalletDto {
  exact(value, ["schemaVersion", "uid", "paidBalance", "version", "status", "updatedAt"]);
  validateWallet(value, uid); check(timestamp(value.updatedAt) && typeof exists === "boolean");
  check(exists || (value.paidBalance === 0 && value.version === 0 && value.status === "active"));
  const result = { paidBalance: value.paidBalance, version: value.version, status: value.status, updatedAt: exists ? iso(value.updatedAt) : null };
  validateWalletDto(result); return result;
}
export function validateEntitlementDto(value: unknown, wallet: WalletDto, version: number): asserts value is EntitlementDto {
  exact(value, ["itemKind", "itemId", "status", "version", "updatedAt", "usable"]);
  check(item(value.itemKind, value.itemId) && ["active", "revoked", "review_required"].includes(value.status as string) &&
    safe(value.version) && value.version > 0 && value.version <= version && validIso(value.updatedAt) &&
    typeof value.usable === "boolean" && value.usable === (wallet.status === "active" && value.status === "active"));
}
function entitlementDto(value: unknown, uid: string, environment: string, wallet: WalletDto, version: number): EntitlementDto {
  validateEntitlement(value, uid, environment);
  const result = { itemKind: value.itemKind, itemId: value.itemId, status: value.status, version: value.version,
    updatedAt: iso(value.updatedAt), usable: wallet.status === "active" && value.status === "active" };
  validateEntitlementDto(result, wallet, version); return result;
}
export function validateHistoryDto(value: unknown): asserts value is HistoryDto {
  exact(value, ["spendId", "request", "outcome", "debit", "price", "evaluatedCatalogVersion", "balanceAfter", "walletVersion", "entitlementVersion", "createdAt"]);
  const request = unlockRequest(value.request);
  check(isOpaqueId(value.spendId) && ["purchased", "already-owned", "insufficient-balance", "catalog-changed"].includes(value.outcome as string) && validIso(value.createdAt));
  for (const n of [value.debit, value.balanceAfter, value.walletVersion, value.entitlementVersion]) check(safe(n));
  check(safe(value.evaluatedCatalogVersion) && value.evaluatedCatalogVersion > 0);
  if (value.outcome === "catalog-changed") check(value.price === null);
  else check(safe(value.price) && value.price > 0 && value.evaluatedCatalogVersion === request.catalogVersion);
  if (value.outcome === "purchased") check(value.debit === value.price && (value.debit as number) > 0 && (value.walletVersion as number) > 0 && (value.entitlementVersion as number) > 0);
  else check(value.debit === 0);
  if (value.outcome === "insufficient-balance") check((value.balanceAfter as number) < (value.price as number));
  if (value.outcome === "already-owned") check((value.entitlementVersion as number) > 0);
}
export function validateResultDto(value: unknown): asserts value is ResultDto {
  exact(value, ["historicalOutcome", "currentWallet", "currentEntitlement", "currentEntitlementVersion"]);
  validateHistoryDto(value.historicalOutcome); validateWalletDto(value.currentWallet);
  const h = value.historicalOutcome; const w = value.currentWallet;
  check(safe(value.currentEntitlementVersion) && value.currentEntitlementVersion >= h.entitlementVersion && w.version >= h.walletVersion);
  check(w.version !== h.walletVersion || w.paidBalance === h.balanceAfter);
  if (value.currentEntitlement !== null) {
    validateEntitlementDto(value.currentEntitlement, w, value.currentEntitlementVersion);
    check(value.currentEntitlement.itemKind === h.request.itemKind && value.currentEntitlement.itemId === h.request.itemId);
  }
  if (h.outcome === "purchased" || h.outcome === "already-owned") check(value.currentEntitlement !== null);
}
/** Explicit whitelist: UID/environment, token IDs, funding and SDK records never cross HTTP. */
export function projectResult(value: unknown, uid: string, environment: string): ResultDto {
  return project(() => {
    exact(value, ["historicalOutcome", "currentWallet", "currentWalletExists", "currentEntitlement", "currentEntitlementVersion"]);
    const raw = value.historicalOutcome;
    exact(raw, ["schemaVersion", "uid", "environment", "spendId", "request", "outcome", "debit", "price", "catalogDigest", "evaluatedCatalogVersion", "balanceAfter", "walletVersion", "entitlementVersion", "funding", "purchaseIds", "createdAt"]);
    check(isOpaqueId(raw.spendId)); validateReceipt(raw, uid, environment, raw.spendId);
    check(raw.spendId === spendIdentity(uid, raw.request.requestId));
    const w = walletDto(value.currentWallet, value.currentWalletExists, uid);
    check(safe(value.currentEntitlementVersion));
    const e = value.currentEntitlement === null ? null : entitlementDto(value.currentEntitlement, uid, environment, w, value.currentEntitlementVersion);
    if (value.currentWalletExists === false) check(e === null && value.currentEntitlementVersion === 0);
    const h: HistoryDto = { spendId: raw.spendId, request: unlockRequest(raw.request), outcome: raw.outcome, debit: raw.debit, price: raw.price,
      evaluatedCatalogVersion: raw.evaluatedCatalogVersion, balanceAfter: raw.balanceAfter, walletVersion: raw.walletVersion,
      entitlementVersion: raw.entitlementVersion, createdAt: iso(raw.createdAt) };
    const result = { historicalOutcome: h, currentWallet: w, currentEntitlement: e, currentEntitlementVersion: value.currentEntitlementVersion };
    validateResultDto(result); return result;
  });
}
export function validateCatalogDto(value: unknown): asserts value is CatalogDto {
  exact(value, ["catalogVersion", "entries"]);
  validateUnlockCatalog({ schemaVersion: 1, version: value.catalogVersion, entries: value.entries });
}
export function projectCatalog(value: unknown): CatalogDto {
  return project(() => {
    validateUnlockCatalog(value);
    const result = { catalogVersion: value.version, entries: value.entries.map((e) => ({ ...e })).sort((a, b) => a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0) };
    validateCatalogDto(result); return result;
  });
}
export function validateEntitlementsDto(value: unknown): asserts value is EntitlementsDto {
  exact(value, ["currentWallet", "currentEntitlementVersion", "items"]); validateWalletDto(value.currentWallet);
  check(safe(value.currentEntitlementVersion) && Array.isArray(value.items) && value.items.length <= 4 && value.currentEntitlementVersion === value.items.length);
  const ids = new Set<string>(); const versions = new Set<number>();
  for (const e of value.items) {
    validateEntitlementDto(e, value.currentWallet, value.currentEntitlementVersion);
    check(!ids.has(e.itemId) && !versions.has(e.version)); ids.add(e.itemId); versions.add(e.version);
  }
  for (let n = 1; n <= value.currentEntitlementVersion; n++) check(versions.has(n));
}
export function projectEntitlements(value: unknown, uid: string, environment: string): EntitlementsDto {
  return project(() => {
    exact(value, ["currentWallet", "currentWalletExists", "currentEntitlementVersion", "items"]);
    const w = walletDto(value.currentWallet, value.currentWalletExists, uid); check(safe(value.currentEntitlementVersion) && Array.isArray(value.items) && value.items.length <= 4);
    if (value.currentWalletExists === false) check(value.currentEntitlementVersion === 0 && value.items.length === 0);
    const result = { currentWallet: w, currentEntitlementVersion: value.currentEntitlementVersion,
      items: value.items.map((e) => entitlementDto(e, uid, environment, w, value.currentEntitlementVersion as number)) };
    validateEntitlementsDto(result); return result;
  });
}
