import { pinWriter, writerOptions, inspectWriter, prepareWriterMutation, applyWriterMutation } from "./financial_writer_fence.js";
import type { WriterPin } from "./financial_writer_fence.js";
import { FenceError } from "./financial_fence_contracts.js";
import type { Transaction } from "firebase-admin/firestore";
import { Timestamp } from "firebase-admin/firestore";
import type { Firestore } from "firebase-admin/firestore";
import { ANDROID_PACKAGE, requireCoinPack } from "./catalog.js";
import type { ConsumptionOutbox, LedgerEntry, VerifiedPurchase, Wallet } from "./models.js";
import { assertGooglePrincipal } from "./auth.js";
import type { WalletPrincipal } from "./auth.js";
import { fundingFromCredit, validateFundingLot } from "./funding_lots.js";
import { purchaseIdentity } from "./purchase_identity.js";
import { assertDeployment, isOpaqueId, VerificationError } from "./verification_contracts.js";
import type { WalletDeployment } from "./verification_contracts.js";
import type { TokenContext } from "./token_store.js";

/** Internal verifier output, NOT a client DTO or proof of Google verification.
 * A future trusted verifier must establish owner/intent attribution, purchased
 * state and the actual Play acknowledgement deadline before calling credit.
 * Raw token is used only transiently to derive the approved global identity.
 */
export interface TrustedPurchaseResult {
  readonly uid: string;
  readonly packageName: typeof ANDROID_PACKAGE;
  readonly purchaseToken: string;
  readonly sku: string;
  readonly quantity: 1;
  readonly environment: "test" | "production";
  readonly accountBinding: string;
  readonly purchaseState: "purchased";
  readonly verifiedAt: Timestamp;
  readonly acknowledgementDeadlineAt: Timestamp;
}

/** Stable original fulfillment result, not the current wallet snapshot. */
export interface CreditResult {
  readonly purchaseId: string;
  readonly coins: number;
  readonly balanceAfter: number;
  readonly walletVersion: number;
}

/** Safe error codes never include a token, UID, document or verifier response. */
export class CreditError extends Error {
  constructor(readonly code: "invalid-verified-purchase" | "purchase-conflict" |
    "purchase-blocked" | "invalid-credit-state" | "wallet-unavailable" | "numeric-overflow") {
    super(code);
    this.name = "CreditError";
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value;
}

function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

/** Snapshot the input before any await; never spread caller fields into storage. */
function validateInput(value: TrustedPurchaseResult): TrustedPurchaseResult {
  if (!record(value) || !text(value.uid) || value.uid.length > 128 ||
      /[\u0000-\u001f/]/u.test(value.uid) || value.uid === "." || value.uid === ".." ||
      /^__.*__$/u.test(value.uid) || value.packageName !== ANDROID_PACKAGE ||
      !text(value.purchaseToken) || value.purchaseState !== "purchased" ||
      !text(value.accountBinding) ||
      (value.environment !== "test" && value.environment !== "production") ||
      !(value.verifiedAt instanceof Timestamp) ||
      !(value.acknowledgementDeadlineAt instanceof Timestamp) ||
      value.verifiedAt.toMillis() > Date.now() ||
      value.acknowledgementDeadlineAt.toMillis() <= value.verifiedAt.toMillis()) {
    throw new CreditError("invalid-verified-purchase");
  }
  try { requireCoinPack(value.sku, value.quantity); }
  catch { throw new CreditError("invalid-verified-purchase"); }
  return Object.freeze({
    uid: value.uid, packageName: value.packageName, purchaseToken: value.purchaseToken,
    sku: value.sku, quantity: value.quantity, environment: value.environment,
    accountBinding: value.accountBinding, purchaseState: value.purchaseState,
    verifiedAt: new Timestamp(value.verifiedAt.seconds, value.verifiedAt.nanoseconds),
    acknowledgementDeadlineAt: new Timestamp(value.acknowledgementDeadlineAt.seconds, value.acknowledgementDeadlineAt.nanoseconds),
  });
}

export function validateWallet(value: unknown, uid: string): asserts value is Wallet {
  if (!record(value) || value.schemaVersion !== 1 || value.uid !== uid ||
      !integer(value.paidBalance) || !integer(value.version) || value.version < 0 ||
      typeof value.status !== "string" || !["active", "review_required", "closed"].includes(value.status) ||
      !(value.updatedAt instanceof Timestamp)) {
    throw new CreditError("invalid-credit-state");
  }
}

/** Validate immutable purchase binding before returning any previous result. */
export function validatePurchase(value: unknown, expected: VerifiedPurchase): asserts value is VerifiedPurchase {
  if (!record(value)) throw new CreditError("invalid-credit-state");
  for (const key of ["purchaseId", "uid", "packageName", "sku", "quantity", "coins",
    "catalogVersion", "environment", "accountBinding"] as const) {
    if (value[key] !== expected[key]) throw new CreditError("purchase-conflict");
  }
  if (typeof value.status !== "string" || !["credited", "refunded", "review_required"].includes(value.status) ||
      !(value.verifiedAt instanceof Timestamp)) throw new CreditError("invalid-credit-state");
}

export function originalResult(purchase: VerifiedPurchase, ledger: unknown, outbox: unknown): CreditResult {
  if (!record(ledger) || ledger.eventId !== `purchase_credit_${purchase.purchaseId}` ||
      ledger.uid !== purchase.uid || !record(ledger.cause) ||
      ledger.cause.kind !== "purchase_credit" || ledger.cause.purchaseId !== purchase.purchaseId ||
      ledger.delta !== purchase.coins || !integer(ledger.balanceAfter) ||
      !integer(ledger.walletVersion) || ledger.walletVersion < 1 ||
      !(ledger.createdAt instanceof Timestamp) || !record(outbox) ||
      outbox.purchaseId !== purchase.purchaseId || outbox.uid !== purchase.uid ||
      typeof outbox.state !== "string" || !["pending", "consumed", "review_required"].includes(outbox.state) ||
      !integer(outbox.attempts) || outbox.attempts < 0 ||
      !(outbox.nextAttemptAt instanceof Timestamp) ||
      !(outbox.acknowledgementDeadlineAt instanceof Timestamp)) {
    throw new CreditError("invalid-credit-state");
  }
  return Object.freeze({ purchaseId: purchase.purchaseId, coins: purchase.coins,
    balanceAfter: ledger.balanceAfter, walletVersion: ledger.walletVersion });
}

/** Internal persistence only. Caller MUST authenticate and verify with Play first.
 * No handler exports this function; TS types do not authenticate a caller.
 * Firestore may retry this callback: it contains no external effects/Play calls.
 */
export async function creditVerifiedPurchase(db: Firestore, verified: TrustedPurchaseResult,
  suppliedPin?: Readonly<WriterPin>): Promise<CreditResult> {
  const input = validateInput(verified); const scope = creditScope(db, input);
  try {
    const pin = await pinWriter(db, input.uid, input.environment, suppliedPin);
    return await db.runTransaction((tx) => executeCredit(tx, input, scope, pin), writerOptions(pin));
  } catch (error) {
    if (error instanceof FenceError && error.code === "invalid") throw new CreditError("purchase-conflict");
    if (error instanceof FenceError && error.code !== "unavailable") throw new CreditError("invalid-credit-state");
    throw error;
  }
}
function creditScope(db: Firestore, input: TrustedPurchaseResult) {
  const pack = requireCoinPack(input.sku, input.quantity);
  const purchaseId = purchaseIdentity(input.packageName, input.purchaseToken);
  const eventId = `purchase_credit_${purchaseId}`;
  const purchaseRef = db.doc(`purchases/${purchaseId}`);
  const walletRef = db.doc(`wallets/${input.uid}`);
  const ledgerRef = walletRef.collection("ledger").doc(eventId);
  const lotRef = walletRef.collection("fundingLots").doc(purchaseId);
  const outboxRef = db.doc(`consumptionOutbox/${purchaseId}`);
  const tombstoneRef = db.doc(`tokenTombstones/${purchaseId}`);
  const purchase: VerifiedPurchase = {
    purchaseId, uid: input.uid, packageName: input.packageName, sku: pack.sku,
    quantity: pack.quantity, coins: pack.coins, catalogVersion: pack.catalogVersion,
    environment: input.environment, accountBinding: input.accountBinding,
    status: "credited", verifiedAt: input.verifiedAt,
  };
  return { purchaseId, purchaseRef, walletRef, ledgerRef, lotRef, outboxRef, tombstoneRef, purchase };
}
type CreditScope = ReturnType<typeof creditScope>;
function replayCredit(input: TrustedPurchaseResult, scope: CreditScope, wallet: Wallet,
  ledger: unknown, outbox: unknown, lot: unknown, saved: unknown): CreditResult {
  validatePurchase(saved, scope.purchase);
  const result = originalResult(scope.purchase, ledger, outbox);
  if (result.walletVersion > wallet.version || (result.walletVersion === wallet.version && result.balanceAfter !== wallet.paidBalance)) {
    throw new CreditError("invalid-credit-state");
  }
  if (lot !== undefined) {
    try { validateFundingLot(lot, fundingFromCredit(saved, ledger, input.uid, scope.purchaseId, input.environment)); }
    catch { throw new CreditError("invalid-credit-state"); }
  }
  return result;
}
async function executeCredit(tx: Transaction, input: TrustedPurchaseResult, scope: CreditScope, pin: Readonly<WriterPin>): Promise<CreditResult> {
  const { purchaseRef, tombstoneRef, walletRef, ledgerRef, outboxRef, lotRef, purchaseId } = scope;
  const [existing, tombstone, walletDoc, ledgerDoc, outboxDoc, lotDoc] = await Promise.all([
    tx.get(purchaseRef), tx.get(tombstoneRef), tx.get(walletRef), tx.get(ledgerRef), tx.get(outboxRef), tx.get(lotRef),
  ]);
  if (tombstone.exists) throw new CreditError("purchase-blocked");
  const wallet: unknown = walletDoc.exists ? walletDoc.data() : {
    schemaVersion: 1, uid: input.uid, paidBalance: 0, version: 0, status: "active", updatedAt: Timestamp.now(),
  };
  validateWallet(wallet, input.uid);
  if (existing.exists) {
    validatePurchase(existing.data(), scope.purchase);
    if (!walletDoc.exists) throw new CreditError("invalid-credit-state");
    const result = replayCredit(input, scope, wallet, ledgerDoc.data(), outboxDoc.data(), lotDoc.data(), existing.data());
    await inspectWriter(tx, pin); return result;
  }
  if (ledgerDoc.exists || outboxDoc.exists || lotDoc.exists) throw new CreditError("invalid-credit-state");
  if (wallet.status !== "active") throw new CreditError("wallet-unavailable");
  const balanceAfter = wallet.paidBalance + scope.purchase.coins; const version = wallet.version + 1;
  if (!Number.isSafeInteger(balanceAfter) || !Number.isSafeInteger(version)) throw new CreditError("numeric-overflow");
  const now = Timestamp.now();
  const ledger: LedgerEntry = { eventId: `purchase_credit_${purchaseId}`, uid: input.uid, cause: { kind: "purchase_credit", purchaseId },
    delta: scope.purchase.coins, balanceAfter, walletVersion: version, createdAt: now };
  const outbox: ConsumptionOutbox = { purchaseId, uid: input.uid, state: "pending", attempts: 0, nextAttemptAt: now,
    acknowledgementDeadlineAt: input.acknowledgementDeadlineAt };
  const mutation = await prepareWriterMutation(tx, pin, "credit", purchaseId);
  tx.create(purchaseRef, scope.purchase);
  if (walletDoc.exists) tx.update(walletRef, { paidBalance: balanceAfter, version, updatedAt: now });
  else tx.create(walletRef, { ...wallet, paidBalance: balanceAfter, version, updatedAt: now });
  tx.create(ledgerRef, ledger); tx.create(outboxRef, outbox);
  tx.create(lotRef, fundingFromCredit(scope.purchase, ledger, input.uid, purchaseId, input.environment));
  applyWriterMutation(tx, mutation);
  return Object.freeze({ purchaseId, coins: scope.purchase.coins, balanceAfter, walletVersion: version });
}

/** Authorized historical result only, never a claim that an entitlement is valid.
 * A read-only snapshot shares the original financial invariant validators.
 */
export async function readExistingCredit(db: Firestore, principal: WalletPrincipal,
  deployment: WalletDeployment, context: TokenContext, accountBinding: string): Promise<{
    readonly credit: CreditResult; readonly status: VerifiedPurchase["status"]; readonly walletStatus: Wallet["status"];
  } | null> {
  assertGooglePrincipal(principal);
  assertDeployment(db, deployment);
  if (context.uid !== principal.uid || context.environment !== deployment.environment ||
      context.packageName !== ANDROID_PACKAGE || !isOpaqueId(context.purchaseId) || !isOpaqueId(accountBinding)) {
    throw new VerificationError("ownership-conflict");
  }
  const pack = requireCoinPack(context.sku, 1);
  const pin = await pinWriter(db, principal.uid, deployment.environment);
  return db.runTransaction(async (tx) => {
    const [purchaseDoc, tombstone, walletDoc, ledgerDoc, outboxDoc] = await Promise.all([
      tx.get(db.doc(`purchases/${context.purchaseId}`)), tx.get(db.doc(`tokenTombstones/${context.purchaseId}`)),
      tx.get(db.doc(`wallets/${principal.uid}`)),
      tx.get(db.doc(`wallets/${principal.uid}/ledger/purchase_credit_${context.purchaseId}`)),
      tx.get(db.doc(`consumptionOutbox/${context.purchaseId}`)),
    ]);
    await inspectWriter(tx, pin);
    if (tombstone.exists) throw new CreditError("purchase-blocked");
    if (!purchaseDoc.exists) {
      if (ledgerDoc.exists || outboxDoc.exists) throw new CreditError("invalid-credit-state");
      return null;
    }
    const expected: VerifiedPurchase = { ...context, quantity: 1, coins: pack.coins,
      catalogVersion: pack.catalogVersion, accountBinding, status: "credited", verifiedAt: Timestamp.now() };
    const saved: unknown = purchaseDoc.data();
    validatePurchase(saved, expected);
    const wallet: unknown = walletDoc.data();
    validateWallet(wallet, principal.uid);
    const credit = originalResult(expected, ledgerDoc.data(), outboxDoc.data());
    if (credit.walletVersion > wallet.version || (credit.walletVersion === wallet.version &&
        credit.balanceAfter !== wallet.paidBalance)) throw new CreditError("invalid-credit-state");
    return Object.freeze({ credit, status: saved.status, walletStatus: wallet.status });
  }, { readOnly: true });
}
