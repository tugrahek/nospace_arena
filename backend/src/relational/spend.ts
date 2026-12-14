import { performance } from "node:perf_hooks";
import { assertGooglePrincipal } from "../auth.js";
import type { WalletPrincipal } from "../auth.js";
import { spendIdentity, unlockRequest } from "../spending_contracts.js";
import { isOpaqueId } from "../verification_contracts.js";
import { check } from "../spending_contracts.js";
import type { FinancialDatabase } from "./connection.js";
import { metrics, transaction } from "./connection.js";
import { reserve, execute, timedWrite } from "./repository.js";
import { audit } from "./audit.js";
import { now } from "./contracts.js";
import { replay } from "./receipts.js";

/** New outcomes always audit synchronously; replay never re-executes the financial command. */
export async function spend(db: FinancialDatabase, principal: WalletPrincipal, input: unknown) {
  assertGooglePrincipal(principal); const request = unlockRequest(input); const uid = principal.uid;
  const id = spendIdentity(uid, request.requestId); const m = metrics(); const start = performance.now();
  try {
    const reservation = await reserve(db, m, uid, "spend", id, request);
    const result = reservation.complete ? await transaction(db, m, (c) => replay(c, uid, id, request)) :
      await execute(db, m, reservation.command, async (c) => {
        await audit(c, reservation.command, m); const time = now();
        await timedWrite(m, () => c.query("SELECT finance.apply_spend($1,$2,$3,$4,$5)", [uid,id,reservation.command.token,time.seconds,time.nanoseconds]));
        return replay(c,uid,id,request);
      });
    check(result); return { result, metrics: m };
  } finally { m.totalMs = performance.now() - start; }
}
/** Read-only reconciliation. A missing receipt never releases a durable reservation. */
export async function lookup(db: FinancialDatabase, principal: WalletPrincipal, requestId: string) {
  assertGooglePrincipal(principal); check(isOpaqueId(requestId)); const uid = principal.uid;
  const m = metrics();
  return transaction(db,m,async (c) => {
    const id = spendIdentity(uid,requestId);
    const state = (await c.query("SELECT state FROM finance.commands WHERE uid=$1 AND kind='spend' AND id=$2",[uid,id])).rows[0];
    const result = await replay(c,uid,id);
    check(!state || state.state !== "complete" || result !== null);
    return { status: result ? "committed" : state?.state === "reserved" ? "uncertain" : "absent", result };
  },true);
}
