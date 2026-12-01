import { Timestamp } from "firebase-admin/firestore";
import { ANDROID_PACKAGE, requireCoinPack } from "./catalog.js";
import type { FundingLot } from "./models.js";
import { isOpaqueId, isRecord } from "./verification_contracts.js";

export const MAX_SPEND_FUNDING_LOTS = 32;
export const MAX_MIGRATION_RECORDS = 128;
const IMMUTABLE = ["schemaVersion", "uid", "purchaseId", "packageName", "environment", "sku",
  "catalogVersion", "originalCoins", "creditWalletVersion"] as const;
const KEYS = [...IMMUTABLE, "creditedAt", "availableCoins", "allocatedCoins"];

/** Only fixed codes cross this boundary; no cause/source/token/path is attached. */
export class FundingError extends Error {
  constructor(readonly code: "invalid-funding-state" | "funding-review-required" |
    "funding-unavailable" | "migration-limit-exceeded") { super(code); this.name = "FundingError"; }
}

function requireState(ok: boolean): asserts ok {
  if (!ok) throw new FundingError("invalid-funding-state");
}
function nonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function owner(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && value.trim() === value &&
    !/[\u0000-\u001f\u007f/]/u.test(value) && value !== "." && value !== ".." && !/^__.*__$/u.test(value);
}

/** Full schema and per-lot conservation, without coercion. Allocation remains server-only. */
export function validateFundingLot(value: unknown, expected?: FundingLot): asserts value is FundingLot {
  requireState(isRecord(value));
  requireState(Object.keys(value).length === KEYS.length && KEYS.every((key) => Object.hasOwn(value, key)));
  requireState(value.schemaVersion === 1 && owner(value.uid) && isOpaqueId(value.purchaseId) &&
    value.packageName === ANDROID_PACKAGE && ["test", "production"].includes(value.environment as string));
  const pack = safePack(value.sku, 1);
  requireState(value.catalogVersion === pack.catalogVersion && value.originalCoins === pack.coins &&
    value.creditedAt instanceof Timestamp && nonnegative(value.creditWalletVersion) && value.creditWalletVersion > 0);
  requireState(nonnegative(value.availableCoins) && nonnegative(value.allocatedCoins) &&
    value.allocatedCoins <= pack.coins && value.availableCoins === pack.coins - value.allocatedCoins);
  if (expected) {
    requireState(IMMUTABLE.every((key) => value[key] === expected[key]) &&
      (value.creditedAt as Timestamp).isEqual(expected.creditedAt));
  }
}

function safePack(sku: unknown, quantity: unknown) {
  try { return requireCoinPack(sku, quantity); }
  catch { throw new FundingError("invalid-funding-state"); }
}

/** Authority comes from the original purchase AND ledger, never a wallet aggregate. */
export function fundingFromCredit(purchase: unknown, ledger: unknown, uid: string,
  purchaseId: string, environment: "test" | "production"): FundingLot {
  requireState(isRecord(purchase) && isRecord(ledger));
  const pack = safePack(purchase.sku, purchase.quantity);
  requireState(owner(uid) && isOpaqueId(purchaseId) && purchase.purchaseId === purchaseId && purchase.uid === uid &&
    purchase.packageName === ANDROID_PACKAGE && purchase.environment === environment &&
    purchase.coins === pack.coins && purchase.catalogVersion === pack.catalogVersion &&
    typeof purchase.accountBinding === "string" && purchase.accountBinding.length > 0 &&
    purchase.accountBinding.trim() === purchase.accountBinding && !/[\u0000-\u001f\u007f]/u.test(purchase.accountBinding) &&
    ["credited", "refunded", "review_required"].includes(purchase.status as string) && purchase.verifiedAt instanceof Timestamp);
  requireState(ledger.eventId === `purchase_credit_${purchaseId}` && ledger.uid === uid &&
    isRecord(ledger.cause) && ledger.cause.kind === "purchase_credit" && ledger.cause.purchaseId === purchaseId &&
    ledger.delta === pack.coins && typeof ledger.balanceAfter === "number" && Number.isSafeInteger(ledger.balanceAfter) &&
    nonnegative(ledger.walletVersion) && ledger.walletVersion > 0 && ledger.createdAt instanceof Timestamp);
  requireState((ledger.createdAt as Timestamp).valueOf() >= (purchase.verifiedAt as Timestamp).valueOf());
  const lot: FundingLot = { schemaVersion: 1, uid, purchaseId, packageName: ANDROID_PACKAGE, environment,
    sku: pack.sku, catalogVersion: pack.catalogVersion, originalCoins: pack.coins,
    creditedAt: ledger.createdAt as Timestamp, creditWalletVersion: ledger.walletVersion as number,
    availableCoins: pack.coins, allocatedCoins: 0 };
  validateFundingLot(lot);
  return Object.freeze(lot);
}

/** FIFO uses full timestamp precision, then canonical purchase ID, never locale/device time. */
export function compareFundingLots(a: FundingLot, b: FundingLot): number {
  validateFundingLot(a); validateFundingLot(b);
  requireState(a.uid === b.uid && a.environment === b.environment);
  return a.creditedAt.seconds - b.creditedAt.seconds || a.creditedAt.nanoseconds - b.creditedAt.nanoseconds ||
    (a.purchaseId < b.purchaseId ? -1 : a.purchaseId > b.purchaseId ? 1 : 0);
}

/** A whole-wallet audit must fail on debt/unexplained funds, not manufacture matching lots. */
export function fundingTotals(lots: readonly FundingLot[], paidBalance: number) {
  let availableCoins = 0; let allocatedCoins = 0; let originalCoins = 0;
  const identities = new Set<string>();
  const first = lots[0];
  for (const lot of lots) {
    validateFundingLot(lot);
    requireState(!identities.has(lot.purchaseId) && lot.uid === first?.uid && lot.environment === first?.environment);
    identities.add(lot.purchaseId);
    availableCoins += lot.availableCoins; allocatedCoins += lot.allocatedCoins; originalCoins += lot.originalCoins;
    requireState(Number.isSafeInteger(availableCoins) && Number.isSafeInteger(allocatedCoins) && Number.isSafeInteger(originalCoins));
  }
  if (!nonnegative(paidBalance) || availableCoins !== paidBalance) throw new FundingError("funding-review-required");
  return Object.freeze({ availableCoins, allocatedCoins, originalCoins });
}
