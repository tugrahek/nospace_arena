import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { Pool } from "pg";
import type {PoolClient} from "pg";
import {randomBytes} from "node:crypto";
import {mkdirSync,writeFileSync,readFileSync} from "node:fs";
import {resolve} from "node:path";
import {spawnSync} from "node:child_process";
import { FinancialDatabase } from "../src/relational/connection.js";
import type { DiagnosticDeployment } from "../src/relational/contracts.js";
import { registeredWriters,writerId } from "./financial_writer_fixtures.js";
import {seedCatalog,seedFunding,request} from "./paid_unlock_fixtures.js";
import {clearEmulator,deployment,auth,testKeys,playResponse} from "./verification-fixtures.js";
import {captureFrozenSource} from "../src/relational/migration_source.js";
import {stageMigration} from "../src/relational/migration_staging.js";
import {rehearsePublication} from "../src/relational/migration_rehearsal.js";
import {composeRelationalApi} from "../src/relational/composition.js";
import {PlayClient} from "../src/play_client.js";
import type {ApiRequest} from "../src/api_contracts.js";
export const opaque=()=>randomBytes(32).toString("hex");
/** New DB per test; never reset/drop existing or sealed financial state. */
export async function target(t:TestContext){
 const base=process.env.P1_EVIDENCE;assert(base);
 const config:DiagnosticDeployment={...JSON.parse(readFileSync(resolve(base,"runtime.json"),"utf8")),
 database:"p1_lifecycle_integration_"+opaque().slice(0,16),identity:opaque()};
 const dir=resolve(base,config.database);mkdirSync(dir);writeFileSync(resolve(dir,"runtime.json"),JSON.stringify(config));
 const run=spawnSync(process.execPath,["tools/relational_migration_rehearsal.mjs","--setup"],
 {cwd:process.cwd(),env:{...process.env,P1_EVIDENCE:dir},encoding:"utf8",timeout:605000,windowsHide:true});
 writeFileSync(resolve(dir,"setup.log"),run.stdout+run.stderr);assert.equal(run.status,0,run.stderr);
 const options={host:config.host,port:config.port,database:config.database,max:2,connectionTimeoutMillis:5000,statement_timeout:25000,query_timeout:30000};
 const admin=new Pool({...options,user:"postgres"}),issuer=new Pool({...options,user:"p1_admin"}),db=new FinancialDatabase(config);
 const borrowed=new Set<PoolClient>();issuer.on("acquire",c=>borrowed.add(c));issuer.on("release",(_error,c)=>borrowed.delete(c));
 t.after(async()=>{for(const c of borrowed)try{c.release(true);}catch{/* Failed fixtures retain their DB; close only owned connections. */}
 await db.close();await issuer.end();await admin.end();});
 return {config,admin,issuer,db,dir};
}
/** Source fixtures use the real registered writer fences. Raw synthetic history never grants provider authority. */
export async function frozenSource(t:TestContext,count=2,spent=false,additionalOwner=false){
 await clearEmulator();const s=await registeredWriters(additionalOwner?["good-a","good-b"]:["good-a"]);t.after(()=>s.db.terminate());
 await seedCatalog(s.db);if(count)await seedFunding(s.db,count);
 if(additionalOwner)await seedFunding(s.db,1,"owner-b");
 if(spent)await s.service.purchase(s.owner,request());
 const enrollment={policy:writerId(101),scope:writerId(102)};
 await s.policy.change(await s.current(),{kind:"policy-mode",mode:"frozen",requestId:opaque()});
 const proof=await captureFrozenSource(s.db,s.owner,deployment,enrollment);
 return {...s,proof,enrollment};
}
export async function published(t:TestContext,count=2,spent=false){
 const s=await frozenSource(t,count,spent),d=await target(t),c=await d.issuer.connect();
 const run=await stageMigration(c,d.config,s.proof,opaque());
 assert.equal(run.state,"staged");
 const result=await rehearsePublication(c,d.config,s.proof,run);c.release();
 assert("publication" in result);
 let gets=0,posts=0;
 const play=new PlayClient({async request(r){if(r.method==="POST"){posts++;return {status:204,data:""};}gets++;
  const i=(await d.admin.query("SELECT id,binding FROM finance.intents ORDER BY created_sec DESC,created_nano DESC LIMIT 1")).rows[0];
  return {...playResponse(),obfuscatedExternalAccountId:i?.binding,obfuscatedExternalProfileId:i?.id};
 }});
 const api=composeRelationalApi(d.db,auth,play,testKeys(),async()=>{},result.publication);
 return {...s,...d,run,publication:result.publication,api,counters:()=>({gets,posts})};
}
export function apiRequest(path:string,body?:unknown,token="good-a"):ApiRequest{
 return {method:body===undefined?"GET":"POST",path,headers:{authorization:"Bearer "+token,"content-type":"application/json"},
 rawBody:body===undefined?Buffer.alloc(0):Buffer.from(JSON.stringify(body))};
}
export async function moneySnapshot(d:Awaited<ReturnType<typeof target>>){
 return (await d.admin.query("SELECT (SELECT coalesce(jsonb_agg(to_jsonb(a) ORDER BY uid),'[]') FROM finance.accounts a) accounts,(SELECT count(*)::int FROM finance.ledger) ledger,(SELECT count(*)::int FROM finance.receipts) receipts,(SELECT count(*)::int FROM finance.grants) grants")).rows[0];
}
