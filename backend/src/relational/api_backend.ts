import type { FinancialSession } from "./connection.js";
import type { PoolClient } from "pg";
import type { WalletPrincipal } from "../auth.js";
import type { FinancialBackend,FinancialCall } from "../financial_backend.js";
import type { PlayClient } from "../play_client.js";
import type { KeyWrapper } from "../token_store.js";
import { transaction,metrics } from "./connection.js";
import { RelationalPurchases } from "./binding.js";
import { spend,lookup } from "./spend.js";
import { entitlements } from "./projections.js";
import { iso,integer } from "./contracts.js";
import { ApiError } from "../api_contracts.js";
import { VerificationError } from "../verification_contracts.js";
import { CreditError } from "../credit.js";
import { resultV1,entitlementsV1,catalogV1,walletV1 } from "./api_projection.js";
/** Guard inside EVERY runtime transaction, after BEGIN and before reservation/body work.
 * A write guard locks the same account as refund/recovery, preventing TOCTOU conversion failures. */
export function compatibleDatabase(db:FinancialSession,uid:string):FinancialSession{
 return new Proxy(db,{get(target,key){
  if(key!=="connect"){const v=Reflect.get(target,key);return typeof v==="function"?v.bind(target):v;}
  return async(m:ReturnType<typeof metrics>)=>{
   const client=await target.connect(m);
   return new Proxy(client,{get(c,k){
    if(k!=="query"){const v=Reflect.get(c,k);return typeof v==="function"?v.bind(c):v;}
    return async(...args:Parameters<PoolClient["query"]>)=>{
     const result=await c.query(...args);
     if(typeof args[0]==="string"&&args[0].startsWith("SET LOCAL statement_timeout")){
      const guard={text:"SELECT finance.api_guard($1)",values:[uid],query_timeout:25000};await c.query(guard);
     }
     return result;
    };
   }});
  };
 }});
}
async function wallet(c:PoolClient,uid:string){
 await c.query("SELECT finance.audit_projection($1)",[uid]);
 const a=(await c.query("SELECT *,balance::text,wallet_version::text FROM finance.accounts WHERE uid=$1",[uid])).rows[0];
 const last=(await c.query("SELECT sec::text,nano::text FROM finance.ledger WHERE uid=$1 ORDER BY version DESC LIMIT 1",[uid])).rows[0];
 return walletV1({paidBalance:integer(a.balance,true),version:integer(a.wallet_version),status:a.status,updatedAt:last?iso(last.sec,last.nano):null});
}
async function status(db:FinancialSession,p:WalletPrincipal,id:string){
 const result=await transaction(db,metrics(),async c=>{
  const i=(await c.query("SELECT * FROM finance.intents WHERE uid=$1 AND id=$2",[p.uid,id])).rows[0];
  if(!i)return null;
  const w=await wallet(c,p.uid),base={intentId:id,intentStatus:i.purchase_id?"claimed":"open",expiresAt:iso(String(i.expires_sec),String(i.expires_nano)),wallet:w};
  if(!i.purchase_id)return {...base,historicalCredit:null,purchaseStatus:null,consumptionStatus:null};
  const r=(await c.query("SELECT p.status,o.state FROM finance.purchases p JOIN finance.outboxes o USING(uid,id) WHERE p.uid=$1 AND p.id=$2",[p.uid,i.purchase_id])).rows[0];
  if(!r)return {...base,historicalCredit:null,purchaseStatus:null,consumptionStatus:null};
  const credit=(await c.query("SELECT finance.credit_replay($1,$2) result",[p.uid,i.purchase_id])).rows[0].result;
  return {...base,historicalCredit:credit,purchaseStatus:r.status,consumptionStatus:r.state};
 },true);
 if(!result)throw new ApiError(404,"not-found");return result;
}
async function dispatch(db:FinancialSession,p:WalletPrincipal,call:FinancialCall,play:Pick<PlayClient,"getPurchase">,keys:KeyWrapper):Promise<unknown>{
 const purchases=new RelationalPurchases(db,play,keys);
 switch(call.operation){
  case "binding":return {accountBinding:await purchases.binding(p)};
  case "intent":{
   const i=await purchases.intent(p,call.body.sku as string);
   return {intentId:i.id,sku:i.sku,obfuscatedAccountId:i.binding,obfuscatedProfileId:i.id,expiresAt:iso(String(i.expires_sec),String(i.expires_nano))};
  }
  case "verify":{
   const id=call.body.intentId as string;
   const owned=await transaction(db,metrics(),async c=>(await c.query("SELECT sku FROM finance.intents WHERE uid=$1 AND id=$2",[p.uid,id])).rows[0],true);
   if(!owned)throw new ApiError(404,"not-found");if(owned.sku!==call.body.sku)throw new ApiError(400,"invalid-request");
   try{
    const r=await purchases.verifyAndCredit(p,id,call.body.purchaseToken as string);
    if("credit" in r&&r.credit)return {outcome:r.outcome,credit:r.credit.result};
    return r;
   }catch(e){
    if(e instanceof CreditError||e instanceof VerificationError&&["review-required","ownership-conflict"].includes(e.code))return {outcome:"review"};
    throw e;
   }
  }
  case "wallet":return transaction(db,metrics(),c=>wallet(c,p.uid),true);
  case "intent-status":return status(db,p,call.id!);
  case "paid-catalog":return transaction(db,metrics(),async c=>{
   const r=(await c.query("SELECT data FROM finance.catalogs WHERE version=(SELECT version FROM finance.catalog_head)")).rows[0];
   if(!r)throw new ApiError(503,"catalog-unavailable",5);
   return catalogV1({catalogVersion:r.data.version,entries:r.data.entries.toSorted((a:{itemId:string},b:{itemId:string})=>a.itemId.localeCompare(b.itemId))});
  },true);
  case "paid-unlock":return resultV1((await spend(db,p,call.body)).result);
  case "paid-receipt":{
   const r=await lookup(db,p,call.id!);if(!r.result)throw new ApiError(r.status==="uncertain"?503:404,r.status==="uncertain"?"spending-unavailable":"not-found");
   return resultV1(r.result);
  }
  case "paid-entitlements":return transaction(db,metrics(),async c=>{
   const r=await entitlements(c,p.uid);
   return entitlementsV1({currentWallet:r.currentWallet,currentEntitlementVersion:r.currentEntitlementVersion,items:r.items});
  },true);
 }
}
/** Only composition supplies this port; no scheduler, endpoint activation, retry or second backend. */
export function relationalBackend(db:FinancialSession,play:Pick<PlayClient,"getPurchase">,keys:KeyWrapper):FinancialBackend{
 return {execute:(p,c)=>dispatch(compatibleDatabase(db,p.uid),p,c,play,keys)};
}
