import { performance } from "node:perf_hooks";
import { assertPurchaseActor } from "./purchase_authority.js";
import type { PurchaseActor } from "./purchase_authority.js";
import { ANDROID_PACKAGE, requireCoinPack } from "../catalog.js";
import { CreditError } from "../credit.js";
import type { TrustedPurchaseResult, CreditResult } from "../credit.js";
import { timestamp } from "../spending_contracts.js";
import { purchaseIdentity } from "../purchase_identity.js";
import type { FinancialSession } from "./connection.js";
import { metrics, transaction } from "./connection.js";
import { reserve, execute, timedWrite } from "./repository.js";
import { now } from "./contracts.js";

/** Internal verifier output only. No HTTP/provider/production composition is added. */
function snapshot(db: FinancialSession, principal: PurchaseActor, v: TrustedPurchaseResult) {
  assertPurchaseActor(db,principal);
  if (v.uid !== principal.uid || v.packageName !== ANDROID_PACKAGE || v.environment !== "test" || v.purchaseState !== "purchased" ||
      typeof v.purchaseToken !== "string" || !v.purchaseToken.trim() || v.purchaseToken !== v.purchaseToken.trim() ||
      typeof v.accountBinding !== "string" || !v.accountBinding.trim() || v.accountBinding !== v.accountBinding.trim() || /[\u0000-\u001f\u007f]/u.test(v.accountBinding) ||
      !timestamp(v.verifiedAt) || !timestamp(v.acknowledgementDeadlineAt) || v.verifiedAt.toMillis() > Date.now() ||
      v.acknowledgementDeadlineAt.valueOf() <= v.verifiedAt.valueOf()) throw new CreditError("invalid-verified-purchase");
  try { requireCoinPack(v.sku,v.quantity); } catch { throw new CreditError("invalid-verified-purchase"); }
  return Object.freeze({ uid: principal.uid, id: purchaseIdentity(v.packageName,v.purchaseToken),
    identity: Object.freeze({ sku: v.sku, binding: v.accountBinding }),
    verifiedSec: v.verifiedAt.seconds, verifiedNano: v.verifiedAt.nanoseconds,
    deadlineSec: v.acknowledgementDeadlineAt.seconds, deadlineNano: v.acknowledgementDeadlineAt.nanoseconds });
}
/** Validate the original signed balance result before its transaction can commit. */
function checkedResult(value: unknown, id: string): CreditResult {
  const r=value as CreditResult;
  if(!r||Object.keys(r).sort().join(',')!=="balanceAfter,coins,purchaseId,walletVersion"||r.purchaseId!==id||
    ![500,1500,4000].includes(r.coins)||!Number.isSafeInteger(r.balanceAfter)||!Number.isSafeInteger(r.walletVersion)||r.walletVersion<1)
    throw new CreditError("invalid-credit-state");
  return r;
}
/** Credit + source + immutable ledger + outbox + original result commit together. */
export async function creditCore(db: FinancialSession, principal: PurchaseActor, verified: TrustedPurchaseResult) {
  const input = snapshot(db,principal,verified); const m = metrics(); const start = performance.now();
  try {
    const reservation = await reserve(db,m,input.uid,"credit",input.id,input.identity);
    const result: CreditResult = reservation.complete ? await transaction(db,m,async c => {
      const r = await c.query("SELECT finance.credit_replay($1,$2)", [input.uid,input.id]); return checkedResult(r.rows[0].credit_replay,input.id);
    }) : await execute(db,m,reservation.command,async c => {
      const time = now();
      const r = await timedWrite(m, () => c.query("SELECT finance.apply_credit($1,$2,$3,$4)",
        [input.uid,input.id,reservation.command.token,JSON.stringify({ ...input,sec:time.seconds,nano:time.nanoseconds })]));
      return checkedResult(r.rows[0].apply_credit,input.id);
    });
    return { result, metrics:m };
  } finally { m.totalMs=performance.now()-start; }
}
