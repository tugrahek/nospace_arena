import {test,after} from "node:test";
import assert from "node:assert/strict";
import {fixture,seed,principal,catalog,opaque,admin,db,record,close,verified,diskPreflight} from "./relational_fixtures.js";
import {spend} from "../src/relational/spend.js";
import {credit} from "../src/relational/credit.js";
import type {Metrics} from "../src/relational/contracts.js";
after(close);
function percentiles(values:number[]) {const s=[...values].sort((a,b)=>a-b);return {samples:s.length,p50:s[Math.ceil(s.length*.5)-1],p95:s.length>=1000?s[Math.ceil(s.length*.95)-1]:null,p99:s.length>=1000?s[Math.ceil(s.length*.99)-1]:null,max:s.at(-1)};}
/** Each sample is a new audited durable outcome; positive commits are measured separately. */
for(const n of [36,120,1000])test('full transaction normal workload '+n,async()=>{
  const f=await fixture(n);const positive=await spend(db,f.principal,f.request);record('performance.jsonl',{case:'positive',sources:n,...positive.metrics});
  const samples:Metrics[]=[];
  for(let i=0;i<1000;i++)samples.push((await spend(db,f.principal,{...f.request,requestId:opaque()})).metrics);
  const summary=Object.fromEntries(['poolWaitMs','auditMs','writeMs','commitMs','totalMs'].map(k=>[k,percentiles(samples.map(m=>m[k as keyof Metrics] as number))]));
  record('performance.jsonl',{case:'normal',sources:n,summary,resources:process.resourceUsage(),peakRssKiB:process.resourceUsage().maxRSS});
  record('samples.jsonl',{case:'normal',sources:n,values:samples});
  const total=summary.totalMs!;assert.ok(total.p95!<=500&&total.p99!<=1000,JSON.stringify({n,total}));
 assert.ok(process.resourceUsage().maxRSS<=512*1024);
});
for(const n of [36,120,1000])test('full positive commit distribution '+n,async()=>{
 const version=await catalog(1000);const values:Metrics[]=[];
 for(let i=0;i<250;i++){
  const uid='positive-'+opaque().slice(0,20);await seed(uid,n);const p=await principal(uid);
  for(const [itemKind,itemId]of [['character','drag'],['character','halt'],['arena','ember'],['arena','frost']])
   values.push((await spend(db,p,{requestId:opaque(),itemKind,itemId,catalogVersion:version})).metrics);
 }
 record('performance.jsonl',{case:'positive-distribution',sources:n,summary:Object.fromEntries(['poolWaitMs','auditMs','writeMs','commitMs','totalMs'].map(k=>[k,percentiles(values.map(m=>m[k as keyof Metrics] as number))])),resources:process.resourceUsage(),peakRssKiB:process.resourceUsage().maxRSS});
 record('samples.jsonl',{case:'positive-distribution',sources:n,values});
 assert.ok(percentiles(values.map(v=>v.totalMs)).p95!<=500);assert.ok(percentiles(values.map(v=>v.totalMs)).p99!<=1000);
});
test('1000 real credit commits followed by complete audited spend',async()=>{
 const f=await fixture(0);const values:Metrics[]=[];
 for(let i=0;i<1000;i++)values.push((await credit(db,f.principal,verified(f.uid))).metrics);
 const result=await spend(db,f.principal,f.request);assert.equal(result.result.currentWallet.paidBalance,499000);
 record('performance.jsonl',{case:'credit-distribution',samples:1000,summary:Object.fromEntries(['poolWaitMs','writeMs','commitMs','totalMs'].map(k=>[k,percentiles(values.map(m=>m[k as keyof Metrics] as number))])),resources:process.resourceUsage(),peakRssKiB:process.resourceUsage().maxRSS});
 record('samples.jsonl',{case:'credit-distribution',values});
 assert.ok(percentiles(values.map(v=>v.totalMs)).p95!<=500&&percentiles(values.map(v=>v.totalMs)).p99!<=1000);
});
test('10000/100000 source first-touch and warm real transactions',async()=>{
 for(const n of [10000,100000]){
  const f=await fixture(n);const first=await spend(db,f.principal,f.request);record('performance.jsonl',{case:'first-touch-not-cold-cache',sources:n,...first.metrics});
  const values:Metrics[]=[];for(let i=0;i<30;i++)values.push((await spend(db,f.principal,{...f.request,requestId:opaque()})).metrics);
  record('performance.jsonl',{case:'stress',sources:n,summary:Object.fromEntries(['poolWaitMs','auditMs','writeMs','commitMs','totalMs'].map(k=>[k,percentiles(values.map(m=>m[k as keyof Metrics] as number))])),resources:process.resourceUsage(),peakRssKiB:process.resourceUsage().maxRSS});
  record('samples.jsonl',{case:'stress',sources:n,values});
 }
});
test('2/8-client same-wallet and independent-wallet contention',async()=>{
 for(const n of [1000,100000])for(const clients of [2,8])for(const sameWallet of [true,false]){
  diskPreflight(n*clients);const f=await fixture(n);await spend(db,f.principal,f.request);const wallets=[f];
  if(!sameWallet)for(let i=1;i<clients;i++)wallets.push(await fixture(n));
  const version=await catalog();const results:Metrics[]=[];let aborted=0;let uncertain=0;const failures:unknown[]=[];
  for(let round=0;round<(n===100000?5:20);round++)await Promise.all(Array.from({length:clients},async(_,i)=>{
   const w=sameWallet?f:wallets[i]!;
   try{results.push((await spend(db,w.principal,{...w.request,catalogVersion:version,requestId:opaque()})).metrics);}catch(e){const fault=e as {disposition?:string;reason?:string;name?:string};failures.push({name:fault.name,disposition:fault.disposition,reason:fault.reason});if(fault.disposition==='uncertain')uncertain++;else if(fault.disposition==='aborted'&&fault.reason==='serialization')aborted++;else throw e;}
  }));
  record('performance.jsonl',{case:'contention',sources:n,clients,sameWallet,confirmed:results.length,aborted,uncertain,failures,total:percentiles(results.map(r=>r.totalMs)),resources:process.resourceUsage(),peakRssKiB:process.resourceUsage().maxRSS});
  record('samples.jsonl',{case:'contention',sources:n,clients,sameWallet,values:results});
  for(const w of wallets){const a=(await admin.query("SELECT balance::text,wallet_version::text,entitlement_version::text FROM finance.accounts WHERE uid=$1",[w.uid])).rows[0];
   assert.deepEqual(a,{balance:String(n*500-1000),wallet_version:String(n+1),entitlement_version:'1'});}
  assert.equal(uncertain,0);assert.ok(results.length>0);
 }
 const c=await admin.connect();try{record('resources.jsonl',(await c.query(`SELECT pg_database_size(current_database())::text database_bytes,
 (SELECT sum(total_bytes)::text FROM pg_backend_memory_contexts) observer_backend_memory_bytes,
 (SELECT temp_bytes::text FROM pg_stat_database WHERE datname=current_database()) temp_bytes`)).rows[0]);}finally{c.release();}
});
