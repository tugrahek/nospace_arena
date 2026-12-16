import type { PoolClient } from "pg";
import { metrics,transaction } from "./connection.js";
import { timedWrite } from "./repository.js";
import type { FinancialDatabase } from "./connection.js";
import { identity,opaque } from "./lifecycle_contracts.js";
import type { RefundProof } from "./lifecycle_contracts.js";
import { now } from "./contracts.js";
import { VerificationError } from "../verification_contracts.js";
import { exact } from "../spending_contracts.js";
import { requireCoinPack,ANDROID_PACKAGE } from "../catalog.js";
import { decryptToken } from "./token_store.js";
import type { Envelope } from "./token_store.js";
import type { KeyWrapper,TokenContext } from "../token_store.js";
import { WORKER_LIMITS } from "./lifecycle_contracts.js";
import { performance } from "node:perf_hooks";
import type { QueryResult } from "pg";
type IssuerQuery=(text:string,values?:unknown[])=>Promise<QueryResult>;
/** Caller supplies an idle, exclusively borrowed issuer. Uncertain transport ends that connection. */
async function issuerTransaction<T>(issuer:PoolClient,body:(query:IssuerQuery)=>Promise<T>):Promise<T>{
  const end=performance.now()+30000;let commitStarted=false;
  const query:IssuerQuery=async(text,values)=>{
    const remaining=Math.ceil(end-performance.now());if(remaining<=0)throw new VerificationError('review-required');
    const config={text,...(values?{values}:{}),query_timeout:remaining};return issuer.query(config);
  };
  try{
    await query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    await query("SET LOCAL transaction_timeout='25s'; SET LOCAL statement_timeout='25s'; SET LOCAL lock_timeout='5s'");
    const result=await body(query);commitStarted=true;await query('COMMIT');return result;
  }catch(error){
    const code=(error as {code?:string}).code;
    if(commitStarted&&code!=='40001'&&code!=='40P01'||performance.now()>=end)await issuer.end().catch(()=>undefined);
    else try{await query('ROLLBACK');}catch{await issuer.end().catch(()=>undefined);}
    throw new VerificationError('review-required');
  }
}

/** Trusted diagnostic issuer only. SQL requires p1_enroller; no endpoint or provider issuer is enabled. */
export async function authorizeRefund(issuer: PoolClient, proof: RefundProof): Promise<string> {
  opaque(proof.purchaseId);opaque(proof.proofDigest);
  if(typeof proof.uid!=="string"||!proof.uid)throw new VerificationError("invalid-request");
  const id=identity("refund",proof.purchaseId);
  return issuerTransaction(issuer,async query=>{await query("SELECT finance.authorize_refund($1,$2,$3,$4)",[proof.uid,id,proof.purchaseId,proof.proofDigest]);return id;});
}
export interface RefundRequery {
  /** Server-owned read-only provider port; live Google/Voided Purchases composition remains disabled. */
  requery(token:string,signal:AbortSignal):Promise<unknown>;
}
interface RefundInput{uid:string;id:string;sku:string;binding:string;status:string;intent_id:string|null;envelope:Envelope|null}
interface ProviderProof{state:string;purchaseId:string;sku:string;packageName:string;environment:string;accountBinding:string;intentId:string;
  quantity:number;refundedQuantity:number;checkedAt:string}
async function assertIssuer(db:FinancialDatabase,issuer:PoolClient):Promise<void>{
  try{
    const config={text:"SELECT current_database() db,current_user role,host(inet_server_addr()) host,inet_server_port() port,pg_has_role(current_user,'p1_enroller','MEMBER') authorized",query_timeout:5000};
    const r=(await issuer.query(config)).rows[0];
    if(r.db!==db.deployment.database||r.host!==db.deployment.host||r.port!==db.deployment.port||r.role!=='p1_admin'||r.authorized!==true)throw new Error();
  }catch{throw new VerificationError('review-required');}
}
async function readInput(db:FinancialDatabase,id:string):Promise<RefundInput>{
  opaque(id);return transaction(db,metrics(),async c=>{
    const r=(await c.query(`SELECT p.uid,p.id,p.sku,p.binding,p.status,e.intent_id,e.envelope FROM finance.purchases p
      LEFT JOIN finance.protected_tokens e ON(e.uid,e.id)=(p.uid,p.id) WHERE p.id=$1`,[id])).rows[0];
    if(!r)throw new VerificationError("ownership-conflict");return r as RefundInput;
  },true);
}
async function providerProof(input:RefundInput,keys:KeyWrapper,provider:RefundRequery):Promise<ProviderProof>{
  if(!input.intent_id||!input.envelope)throw new VerificationError("token-unavailable");
  const context:TokenContext={uid:input.uid,purchaseId:input.id,packageName:ANDROID_PACKAGE,sku:requireCoinPack(input.sku,1).sku,environment:"test"};
  const token=await decryptToken(input.envelope,context,input.intent_id,keys);const start=Date.now();const abort=new AbortController();
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{
    const timeout=new Promise<never>((_,reject)=>{timer=setTimeout(()=>{abort.abort();reject(new VerificationError("play-timeout"));},WORKER_LIMITS.callMs);});
    const raw=await Promise.race([provider.requery(token,abort.signal),timeout]);
    exact(raw,['state','purchaseId','sku','packageName','environment','accountBinding','intentId','quantity','refundedQuantity','checkedAt']);
    if(raw.purchaseId!==input.id||raw.sku!==input.sku||raw.packageName!==ANDROID_PACKAGE||raw.environment!=='test'||
      raw.accountBinding!==input.binding||raw.intentId!==input.intent_id||raw.quantity!==1||typeof raw.checkedAt!=='string'||
      new Date(raw.checkedAt).toISOString()!==raw.checkedAt||Date.parse(raw.checkedAt)<start||Date.parse(raw.checkedAt)>Date.now())throw new VerificationError('review-required');
    return raw as unknown as ProviderProof;
  }finally{if(timer)clearTimeout(timer);}
}
/** Review is a durable eligibility decrease, never financial repair or automatic support resolution. */
async function quarantine(issuer:PoolClient,input:RefundInput):Promise<void>{
  const digest=identity('refund-review',input.id);const id=identity('refund-review-event',input.uid,input.id);const t=now();
  await issuerTransaction(issuer,async query=>{await query('SELECT finance.flag_refund_review($1,$2,$3,$4,$5,$6)',[input.uid,id,input.id,digest,t.seconds,t.nanoseconds]);});
}
/** Re-query before a new full-unit debit. Ambiguous/partial/missing evidence quarantines; never prorate. */
export async function reconcileRefund(db:FinancialDatabase,issuer:PoolClient,purchaseId:string,keys:KeyWrapper,provider:RefundRequery){
  await assertIssuer(db,issuer);
  const input=await readInput(db,purchaseId);
  if(input.status==='refunded')return {outcome:'refunded',refund:await refund(db,input.uid,identity('refund',input.id))};
  let proof:ProviderProof;
  try{proof=await providerProof(input,keys,provider);}catch{await quarantine(issuer,input);return {outcome:'review_required'};}
  if(proof.state==='not-refunded'&&proof.refundedQuantity===0)return {outcome:'not-refunded'};
  if(proof.state!=='full-unit-refund'||proof.refundedQuantity!==1){await quarantine(issuer,input);return {outcome:'review_required'};}
  const digest=identity('full-unit-proof',input.id,input.uid,input.sku,input.binding,input.intent_id!);
  const id=await authorizeRefund(issuer,{uid:input.uid,purchaseId:input.id,proofDigest:digest});
  return {outcome:'refunded',refund:await refund(db,input.uid,id)};
}
/** One exact purchase and its original grants; no retry and no inferred provider proof. */
export async function refund(db: FinancialDatabase, uid: string, authorizationId: string) {
  opaque(authorizationId);const m=metrics();const start=performance.now();
  try {
    const result=await transaction(db,m,async c=>{
      const t=now();const r=await timedWrite(m,()=>c.query("SELECT finance.apply_refund($1,$2,$3,$4) result",[uid,authorizationId,t.seconds,t.nanoseconds]));
      return r.rows[0].result as {refundId:string;purchaseId:string;walletVersion:number;balanceAfter:number};
    });
    return {result,metrics:m};
  } finally { m.totalMs=performance.now()-start; }
}
