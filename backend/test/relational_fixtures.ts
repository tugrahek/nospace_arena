import { Pool } from "pg";
import { randomBytes } from "node:crypto";
import { readFileSync, appendFileSync, statfsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { requireGooglePrincipal } from "../src/auth.js";
import type { Auth } from "firebase-admin/auth";
import { Timestamp } from "firebase-admin/firestore";
import { FinancialDatabase } from "../src/relational/connection.js";
import type { DiagnosticDeployment } from "../src/relational/contracts.js";
import { publishDiagnosticCatalog } from "../src/relational/enrollment.js";
import { createServer, connect } from "node:net";
import { PlayClient } from "../src/play_client.js";
import { RelationalPurchases } from "../src/relational/binding.js";
import type { KeyWrapper } from "../src/token_store.js";

const evidence = process.env.P1_EVIDENCE;
if (!evidence) throw new Error("P1_EVIDENCE must identify the isolated diagnostic evidence directory");
export const config: DiagnosticDeployment = JSON.parse(readFileSync(resolve(evidence,"runtime.json"),"utf8"));
if(config.host!=="127.0.0.1" || !/^p1_lifecycle_[a-z0-9_]+$/u.test(config.database) || config.lifecycle!==2) throw new Error("Unsafe test target");
export const admin = new Pool({host:config.host,port:config.port,database:config.database,user:"postgres",application_name:"nospace-p1-lifecycle-fixture",max:2,connectionTimeoutMillis:5000,statement_timeout:120000,query_timeout:125000});
export const enrollment = new Pool({host:config.host,port:config.port,database:config.database,user:"p1_admin",application_name:"nospace-p1-lifecycle-enrollment",max:1,connectionTimeoutMillis:5000,statement_timeout:120000,query_timeout:125000});
export const db = new FinancialDatabase(config);
export const opaque = () => randomBytes(32).toString("hex");
export async function principal(uid: string) {
  const auth = {verifyIdToken:async()=>({uid,firebase:{sign_in_provider:"google.com"}})} as unknown as Auth;
  return requireGooglePrincipal("Bearer diagnostic-only",auth);
}
/** Diagnostic capacity guard. Limits fixtures only; never financial wallet capacity. */
export function diskPreflight(count=0): void {
 const data=process.env.P1_DATA_DIRECTORY;
 if(!data||!Number.isSafeInteger(count)||count<0)throw new Error("Explicit diagnostic data directory and valid fixture count required");
 const bytes=(path:string)=>{const s=statfsSync(path);return s.bavail*s.bsize;};
 const reserve=62*1024**3,estimate=count*8192+2*1024**3;
 if(bytes(data)<reserve+estimate||bytes(evidence!)<3*1024**3)throw new Error("Diagnostic disk reserve breached");
}
diskPreflight();
const diskWatch=setInterval(()=>{try{diskPreflight();}catch(e){
 try{record('disk-stop.jsonl',{at:new Date().toISOString(),reason:String(e)});}finally{process.exit(2);}
}},1000);diskWatch.unref();
/** Both server transaction timeout and monotonic client deadline bound fixture setup. */
function setupQuery(c: import("pg").PoolClient,count:number) {
 diskPreflight(count);const end=performance.now()+600000;
 return async(text:string,values?:unknown[])=>{
  diskPreflight();const remaining=Math.ceil(end-performance.now());
  if(remaining<=0)throw new Error("Fixture setup wall budget exceeded");
  const config={text,...(values===undefined?{}:{values}),query_timeout:Math.min(125000,remaining)};
  return c.query(config);
 };
}
/** Refresh only applicable wallet children and globally indexed purchase/outbox evidence. */
async function analyzeFixture(query:ReturnType<typeof setupQuery>,uid:string) {
 const r=await query(`SELECT child.oid::regclass::text relation FROM pg_inherits i
 JOIN pg_class parent ON parent.oid=i.inhparent JOIN pg_class child ON child.oid=i.inhrelid
 WHERE parent.relnamespace='finance'::regnamespace AND parent.relname IN ('commands','sources','ledger','receipts','allocations','grants','grant_events','reversals','source_movements','recovery_events','command_births','worker_reviews')
 AND child.relname=parent.relname||'_u'||substr(encode(sha256(convert_to($1,'UTF8')),'hex'),1,40)`,[uid]);
 if(r.rowCount!==(config.lifecycle===2?12:6))throw new Error("Incomplete fixture partition readiness");
 await query("ANALYZE finance.purchases; ANALYZE finance.outboxes");
 for(const row of r.rows){const relation=String(row.relation);
  if(!/^finance\.(commands|sources|ledger|receipts|allocations|grants|grant_events|reversals|source_movements|recovery_events|command_births|worker_reviews)_u[0-9a-f]{40}$/u.test(relation))throw new Error("Unexpected fixture partition");
  await query('ANALYZE '+relation);
 }
}
/** Independent valid bulk fixture. No repeated grant or production catalog assumption. */
export async function seed(uid: string, count: number) {
  diskPreflight(count);const c=await admin.connect();let broken=false;
  try {
    const query=setupQuery(c,count);
    const data=(await query("SELECT current_setting('data_directory') path")).rows[0].path as string;
    if(realpathSync(data).toLowerCase()!==realpathSync(process.env.P1_DATA_DIRECTORY!).toLowerCase())throw new Error("Diagnostic data directory mismatch");
    const ec=await enrollment.connect();
    try {await ec.query("SELECT finance.enroll($1,$2)",[uid,opaque()]);}finally{ec.release();}
    await query("BEGIN");
    await query("SET LOCAL transaction_timeout='600s'; SET LOCAL idle_in_transaction_session_timeout='10s'");
    await query(`CREATE TEMP TABLE fixture ON COMMIT DROP AS SELECT n::bigint,
      encode(sha256(convert_to('["com.tugrahek.nospace","fixture-'||$1||'-'||n||'"]','UTF8')),'hex') id,
      1700000000+n/1000 sec,(n%1000)::integer nano FROM generate_series(1,$2::integer) n`,[uid,count]);
    await query(`INSERT INTO finance.purchases SELECT id,$1,'com.tugrahek.nospace','test','coins_500',1,500,1,$1,'credited',sec,0 FROM fixture`,[uid]);
    await query("INSERT INTO finance.sources(uid,id,original,available,allocated,credit_version,sec,nano) SELECT $1,id,500,500,0,n,sec,nano FROM fixture",[uid]);
    await query("INSERT INTO finance.ledger SELECT $1,n,'purchase_credit_'||id,'purchase_credit',id,500,n*500,sec,nano FROM fixture",[uid]);
    await query("INSERT INTO finance.outboxes SELECT $1,id,'pending',0,0,sec,nano,sec+259200,0 FROM fixture",[uid]);
    await query(`INSERT INTO finance.commands(uid,kind,id,payload,token,state,result) SELECT $1,'credit',id,
      jsonb_build_object('sku','coins_500','binding',$1::text),id,'complete',
      jsonb_build_object('purchaseId',id,'coins',500,'balanceAfter',n*500,'walletVersion',n) FROM fixture`,[uid]);
    await query("UPDATE finance.accounts SET balance=$2::bigint*500,wallet_version=$2,revision=$2 WHERE uid=$1",[uid,count]);
    await query("COMMIT");
    if(count>=1000)await analyzeFixture(query,uid);
  } catch(e) {broken=true;throw e;} finally {c.release(broken);}
}
export async function catalog(price=1000) {
  const version=Number((await admin.query("SELECT coalesce(max(version),0)+1 v FROM finance.catalogs")).rows[0].v);
  const entries=[['character','drag'],['character','halt'],['arena','ember'],['arena','frost']].map(([itemKind,itemId])=>({itemKind,itemId,paidCoins:price,enabled:true}));
  const c=await enrollment.connect();
  try {await publishDiagnosticCatalog(c,{schemaVersion:1,version,entries});} finally {c.release();}
  return version;
}
export async function fixture(count=4,price=1000) {
  const uid="sql-"+opaque().slice(0,20);await seed(uid,count);const version=await catalog(price);
  return {uid,principal:await principal(uid),request:{requestId:opaque(),itemKind:"character",itemId:"drag",catalogVersion:version}};
}
export function verified(uid: string, token=opaque()) {
  return {uid,packageName:"com.tugrahek.nospace" as const,purchaseToken:token,sku:"coins_500",quantity:1 as const,
    environment:"test" as const,accountBinding:uid,purchaseState:"purchased" as const,
    verifiedAt:Timestamp.fromMillis(Date.now()-1000),acknowledgementDeadlineAt:Timestamp.fromMillis(Date.now()+259200000)};
}
export function record(name: string,value: unknown): void {
  appendFileSync(resolve(evidence!,name),JSON.stringify(value)+"\n","utf8");
}
export async function close() {clearInterval(diskWatch);await db.close();await admin.end();await enrollment.end();}
/** Drop an actual COMMIT response after PostgreSQL has produced CommandComplete. */
export async function commitProxy(dropCommitNumber: number) {
  let count=0;let armed=false;const sockets=new Set<import("node:net").Socket>();
  const server=createServer(client=>{
    const upstream=connect(config.port,config.host);sockets.add(client);sockets.add(upstream);
    client.on("data",data=>{if(data.includes(Buffer.from("COMMIT\0")) && ++count===dropCommitNumber)armed=true;upstream.write(data);});
    upstream.on("data",data=>{if(armed&&data.includes(Buffer.from("COMMIT\0"))){armed=false;client.destroy();upstream.destroy();}else client.write(data);});
    client.on("error",()=>upstream.destroy());upstream.on("error",()=>client.destroy());
  });
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
  const address=server.address();if(!address||typeof address==='string')throw new Error("proxy bind");
  return {port:address.port,close:async()=>{for(const socket of sockets)socket.destroy();await new Promise<void>(r=>server.close(()=>r()));}};
}
/** Test-only in-memory wrapper: wrapped IDs contain no plaintext key; no production fallback. */
export function lifecycleKeys(): KeyWrapper {
  const keys=new Map<string,Buffer>();
  return {async wrap(key){const id=randomBytes(32);keys.set(id.toString('hex'),Buffer.from(key));return {wrappedKey:id,keyVersion:'diagnostic-test-only'};},
    async unwrap(id,version){const key=keys.get(Buffer.from(id).toString('hex'));if(version!=='diagnostic-test-only'||!key)throw new Error('test-key-unavailable');return Buffer.from(key);}};
}
/** A real relational identity/token/credit path with a bounded injected provider, never network I/O. */
export async function lifecyclePurchase(){
  const f=await fixture(0,500);const keys=lifecycleKeys();const transport={posts:0,gets:0,consumed:false,mode:'ok' as 'ok'|'ambiguous-consumed'|'transient'|'get-transient'};
  let raw:Record<string,unknown>={};
  const play=new PlayClient({async request(r){
    if(r.method==='GET'){
      transport.gets++;if(transport.mode==='get-transient')throw {response:{status:503}};
      const value=structuredClone(raw);const line=(value.productLineItem as {productOfferDetails:Record<string,unknown>}[])[0]!;
      line.productOfferDetails.consumptionState=transport.consumed?'CONSUMPTION_STATE_CONSUMED':'CONSUMPTION_STATE_YET_TO_BE_CONSUMED';return value;
    }
    transport.posts++;if(transport.mode==='ambiguous-consumed'){transport.consumed=true;throw {response:{status:503}};}
    if(transport.mode==='transient')throw {response:{status:503}};
    transport.consumed=true;return {status:204,data:''};
  }});
  const service=new RelationalPurchases(db,play,keys);const intent=await service.intent(f.principal,'coins_500');
  raw={purchaseStateContext:{purchaseState:'PURCHASED'},testPurchaseContext:{fopType:'TEST'},obfuscatedExternalAccountId:intent.binding,
    obfuscatedExternalProfileId:intent.id,acknowledgementState:'ACKNOWLEDGEMENT_STATE_PENDING',purchaseCompletionTime:new Date().toISOString(),
    productLineItem:[{productId:'coins_500',productOfferDetails:{quantity:1,refundableQuantity:1,consumptionState:'CONSUMPTION_STATE_YET_TO_BE_CONSUMED'}}]};
  const token=opaque();const result=await service.verifyAndCredit(f.principal,intent.id,token);
  if(!result.credit)throw new Error('Expected diagnostic credit');
  return {f,keys,transport,play,service,intent,token,id:result.credit.result.purchaseId,raw};
}
