import type { PoolClient } from "pg";
import { integer,iso } from "./contracts.js";
import { LIFECYCLE_FORMAT,validateLifecycleResult,validateLifecycleProjection } from "./lifecycle_contracts.js";
import type { LifecycleResult } from "./lifecycle_contracts.js";
import type { ResultDto } from "../paid_api_contracts.js";
import { VerificationError } from "../verification_contracts.js";
import {assertGooglePrincipal} from "../auth.js";
import type {WalletPrincipal} from "../auth.js";
import {metrics,transaction} from "./connection.js";
import type {FinancialDatabase} from "./connection.js";
async function currentAccount(c:PoolClient,uid:string){
  const r=(await c.query(`SELECT a.*,CASE WHEN a.status='active' AND (
   EXISTS(SELECT FROM finance.refund_authorizations auth WHERE auth.uid=$1 AND NOT EXISTS(SELECT FROM finance.refund_events f WHERE f.id=auth.id)) OR
   EXISTS(SELECT FROM finance.purchases p JOIN finance.outboxes o ON(o.uid,o.id)=(p.uid,p.id) WHERE p.uid=$1 AND p.status='credited' AND o.state='review_required'))
   THEN 'review_required' ELSE a.status END effective_status FROM finance.accounts a WHERE a.uid=$1`,[uid])).rows[0];
  if(!r)throw new VerificationError('review-required');return r;
}

/** Current grant timestamp follows its last event, never its original acquisition alone. */
export async function lifecycleProjection(c:PoolClient,uid:string,result:ResultDto):Promise<LifecycleResult>{
  const e=result.currentEntitlement;
  if(e){
    const row=(await c.query(`SELECT l.sec::text,l.nano::text FROM finance.grant_events g
      JOIN finance.ledger l ON(l.uid,l.version)=(g.uid,g.wallet_version) WHERE g.uid=$1 AND g.version=$2`,[uid,e.version])).rows[0];
    if(!row)throw new VerificationError("review-required");
    result={...result,currentEntitlement:{...e,updatedAt:iso(row.sec,row.nano)}};
  }
  const a=await currentAccount(c,uid);
  result={...result,currentWallet:{...result.currentWallet,status:a.effective_status}};
  if(result.currentWallet.status==='review_required'&&result.currentEntitlement?.status==='active')
    result={...result,currentEntitlement:{...result.currentEntitlement,status:'review_required',usable:false}};
  const versioned={format:LIFECYCLE_FORMAT,...result,currentEligibilityVersion:integer(a.revision)};validateLifecycleResult(versioned);return versioned;
}
/** Full current snapshot is read-only; account version is an event sequence, not item count. */
export async function entitlements(c:PoolClient,uid:string){
  const a=await currentAccount(c,uid);
  await c.query("SELECT finance.audit_projection($1)",[uid]);
  const rows=(await c.query(`SELECT g.*,l.sec::text,l.nano::text FROM finance.grants g
    JOIN finance.grant_events e ON(e.uid,e.version)=(g.uid,g.version)
    JOIN finance.ledger l ON(l.uid,l.version)=(e.uid,e.wallet_version) WHERE g.uid=$1 ORDER BY g.item_id`,[uid])).rows;
  const latest=(await c.query("SELECT sec::text,nano::text FROM finance.ledger WHERE uid=$1 ORDER BY version DESC LIMIT 1",[uid])).rows[0];
  const result={format:LIFECYCLE_FORMAT,currentEligibilityVersion:integer(a.revision),currentWallet:{paidBalance:integer(a.balance,true),version:integer(a.wallet_version),status:a.effective_status,
    updatedAt:latest?iso(latest.sec,latest.nano):null},currentEntitlementVersion:integer(a.entitlement_version),
    items:rows.map(g=>({itemKind:g.item_kind,itemId:g.item_id,status:a.effective_status==='review_required'&&g.status==='active'?'review_required':g.status,version:integer(g.version),
      updatedAt:iso(g.sec,g.nano),usable:a.effective_status==="active"&&g.status==="active"}))};
  validateLifecycleProjection(result);return result;
}
/** Public diagnostic reader derives owner from a verified principal; reads never repair state. */
export async function queryEntitlements(db:FinancialDatabase,principal:WalletPrincipal){
  assertGooglePrincipal(principal);return transaction(db,metrics(),c=>entitlements(c,principal.uid),true);
}
