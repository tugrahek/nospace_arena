import { lifecycleProjection } from "./projections.js";
import type { PoolClient } from "pg";
import { validateResultDto } from "../paid_api_contracts.js";
import type { ResultDto, EntitlementDto, HistoryDto } from "../paid_api_contracts.js";
import { check, spendIdentity, unlockRequest } from "../spending_contracts.js";
import { integer, iso } from "./contracts.js";

/** Normalized SQL receipt projector. Never fabricate a <=32-source legacy storage receipt. */
export async function receipt(c: PoolClient, uid: string, id: string): Promise<ResultDto | null> {
  const r = (await c.query("SELECT *,sec::text,nano::text FROM finance.receipts WHERE uid=$1 AND id=$2", [uid, id])).rows[0];
  if (!r) return null;
  const request = unlockRequest(r.request); check(id === spendIdentity(uid, request.requestId));
  const a = (await c.query("SELECT * FROM finance.accounts WHERE uid=$1", [uid])).rows[0]; check(a);
  const g = (await c.query(`SELECT g.*,r.sec::text,r.nano::text FROM finance.grants g JOIN finance.receipts r
    ON (r.uid,r.id)=(g.uid,g.spend_id) WHERE g.uid=$1 AND g.item_id=$2`, [uid, request.itemId])).rows[0];
  if(g&&g.spend_id!==id)await c.query("SELECT finance.validate_replay($1,$2)",[uid,g.spend_id]);
  const latest = (await c.query("SELECT sec::text,nano::text FROM finance.ledger WHERE uid=$1 ORDER BY version DESC LIMIT 1", [uid])).rows[0];
  const wallet = { paidBalance: integer(a.balance, true), version: integer(a.wallet_version), status: a.status,
    updatedAt: latest ? iso(latest.sec, latest.nano) : null };
  const entitlement: EntitlementDto | null = g ? { itemKind: g.item_kind, itemId: g.item_id, status: g.status,
    version: integer(g.version), updatedAt: iso(g.sec, g.nano), usable: a.status === "active" && g.status === "active" } : null;
  const historicalOutcome: HistoryDto = { spendId: id, request, outcome: r.outcome, debit: integer(r.debit),
    price: r.price === null ? null : integer(r.price), evaluatedCatalogVersion: integer(r.catalog_version),
    balanceAfter: integer(r.balance), walletVersion: integer(r.wallet_version), entitlementVersion: integer(r.entitlement_version),
    createdAt: iso(r.sec, r.nano) };
  const result = { historicalOutcome, currentWallet: wallet, currentEntitlement: entitlement,
    currentEntitlementVersion: integer(a.entitlement_version) };
  const lifecycle=r.format_version!==undefined&&(await c.query("SELECT EXISTS(SELECT FROM finance.refund_events WHERE uid=$1) OR EXISTS(SELECT FROM finance.refund_reviews WHERE uid=$1) OR EXISTS(SELECT FROM finance.refund_authorizations WHERE uid=$1) OR EXISTS(SELECT FROM finance.worker_reviews WHERE uid=$1) enabled",[uid])).rows[0].enabled as boolean;
  if(lifecycle)return lifecycleProjection(c,uid,result);
  validateResultDto(result); return result;
}
/** Replay proves original normalized allocations/ledger as well as current projection. */
export async function replay(c: PoolClient, uid: string, id: string, expected?: unknown): Promise<ResultDto | null> {
  if (expected !== undefined) {
    const r = (await c.query("SELECT payload=$3::jsonb same FROM finance.commands WHERE uid=$1 AND kind='spend' AND id=$2", [uid,id,JSON.stringify(expected)])).rows[0];
    if (r && !r.same) throw new (await import("../spending_contracts.js")).SpendingError("request-conflict");
  }
  await c.query("SELECT finance.validate_replay($1,$2)", [uid,id]);
  return receipt(c,uid,id);
}
