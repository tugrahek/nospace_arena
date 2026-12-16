import {readFileSync} from "node:fs";
import {test,after} from "node:test";
import {createHash} from "node:crypto";
import assert from "node:assert/strict";
import {db,admin,enrollment,fixture,opaque,principal,verified,close,config,commitProxy,catalog} from "./relational_fixtures.js";
import {spend,lookup} from "../src/relational/spend.js";
import {credit} from "../src/relational/credit.js";
import {FinancialDatabase,metrics,transaction} from "../src/relational/connection.js";
import {reserve} from "../src/relational/repository.js";
import {spendIdentity} from "../src/spending_contracts.js";
import {validateResultDto} from "../src/paid_api_contracts.js";
import {catalogDigest} from "../src/unlock_catalog.js";
after(close);
test("real credit commits source, ledger, outbox and stable original replay once",async()=>{
 const f=await fixture(0);const v=verified(f.uid);const first=await credit(db,f.principal,v);const second=await credit(db,f.principal,v);
 assert.deepEqual(second.result,first.result);assert.equal(first.result.coins,500);
 assert.equal((await admin.query("SELECT count(*) n FROM finance.sources WHERE uid=$1",[f.uid])).rows[0].n,"1");
});
test("all four outcomes are durable with unchanged public receipt contract",async()=>{
 for(const [n,change,outcome] of [[4,0,"purchased"],[0,0,"insufficient-balance"],[4,1,"catalog-changed"]] as const){
  const f=await fixture(n);const request={...f.request,catalogVersion:f.request.catalogVersion+change};
  const first=await spend(db,f.principal,request);validateResultDto(first.result);assert.equal(first.result.historicalOutcome.outcome,outcome);
  const replay=await spend(db,f.principal,request);assert.deepEqual(replay.result,first.result);
  if(outcome==='purchased')assert.equal((await spend(db,f.principal,{...request,requestId:opaque()})).result.historicalOutcome.outcome,'already-owned');
 }
});
test("valid 129-source credit history and 33-source atomic allocation",async()=>{
 const f=await fixture(129,16500);const r=await spend(db,f.principal,f.request);assert.equal(r.result.historicalOutcome.debit,16500);
 assert.equal((await admin.query("SELECT count(*) n FROM finance.allocations WHERE uid=$1",[f.uid])).rows[0].n,"33");
 assert.equal((await spend(db,f.principal,{...f.request,requestId:opaque(),itemId:"halt"})).result.historicalOutcome.outcome,"purchased");
});
test("same request body conflict and cross-owner purchase identity cannot recredit",async()=>{
 const f=await fixture(4);await spend(db,f.principal,f.request);
 await assert.rejects(spend(db,f.principal,{...f.request,itemId:"halt"}),{message:'request-conflict'});
 const g=await fixture(0);const v=verified(f.uid);await credit(db,f.principal,v);
 await assert.rejects(credit(db,g.principal,{...v,uid:g.uid,accountBinding:g.uid}));
 assert.equal((await admin.query("SELECT balance::text FROM finance.accounts WHERE uid=$1",[g.uid])).rows[0].balance,"0");
});
test("same-account concurrent commands cannot double charge",async()=>{
 const f=await fixture(4);const results=await Promise.allSettled(Array.from({length:8},()=>spend(db,f.principal,f.request)));
 assert.ok(results.some(r=>r.status==='fulfilled'));
 assert.equal((await admin.query("SELECT count(*) n FROM finance.receipts WHERE uid=$1",[f.uid])).rows[0].n,"1");
 assert.equal((await admin.query("SELECT balance::text FROM finance.accounts WHERE uid=$1",[f.uid])).rows[0].balance,"1000");
});
test("runtime role cannot write, enroll, publish, forge audit or bypass freeze",async()=>{
 const f=await fixture(4);const m=metrics();const c=await db.connect(m);
 try {
  for(const sql of ["UPDATE finance.accounts SET balance=0", "DELETE FROM finance.sources", "TRUNCATE finance.ledger", "ALTER TABLE finance.sources DISABLE TRIGGER ALL", "CREATE TABLE finance.bypass(x integer)","SET ROLE p1_owner"]){await assert.rejects(c.query(sql));}
  await assert.rejects(c.query("SELECT finance.enroll($1,$2)",["forged",opaque()]));
  await assert.rejects(c.query("SELECT finance.publish_catalog('{}')"));
 }finally{c.release();}
 const id=spendIdentity(f.uid,f.request.requestId);const r=await reserve(db,m,f.uid,'spend',id,f.request);
 await assert.rejects(transaction(db,m,c=>c.query("SELECT finance.apply_spend($1,$2,$3,1700000000,0)",[f.uid,id,r.command.token])));
 await admin.query("UPDATE finance.accounts SET frozen=true WHERE uid=$1",[f.uid]);
 await assert.rejects(spend(db,f.principal,{...f.request,requestId:opaque()}));
});
test("confirmed rollback removes partial financial writes and permits original retry",async()=>{
 const f=await fixture(4);const c=await admin.connect();
 try {await c.query(`CREATE FUNCTION finance.test_fail() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'diagnostic write failure'; END$$`);
  await c.query("CREATE TRIGGER diagnostic_failure BEFORE INSERT ON finance.grants FOR EACH ROW EXECUTE FUNCTION finance.test_fail()");
  await assert.rejects(spend(db,f.principal,f.request));
 }finally{await c.query("DROP TRIGGER diagnostic_failure ON finance.grants");await c.query("DROP FUNCTION finance.test_fail()");c.release();}
 assert.equal((await admin.query("SELECT count(*) n FROM finance.receipts WHERE uid=$1",[f.uid])).rows[0].n,"0");
 assert.equal((await spend(db,f.principal,f.request)).result.historicalOutcome.outcome,"purchased");
});
test("real COMMIT ACK loss reconciles durably without another debit",async()=>{
 const f=await fixture(4);const proxy=await commitProxy(2);const isolated=new FinancialDatabase({...config,port:proxy.port});
 try {await assert.rejects(spend(isolated,f.principal,f.request),{disposition:'uncertain'});
  const found=await lookup(db,f.principal,f.request.requestId);assert.equal(found.status,'committed');
  await spend(db,f.principal,f.request);
  assert.equal((await admin.query("SELECT count(*) n FROM finance.receipts WHERE uid=$1",[f.uid])).rows[0].n,"1");
 }finally{await isolated.close();await proxy.close();}
});
test("missing receipt after reservation ACK loss never authorizes execution",async()=>{
 const f=await fixture(4);const proxy=await commitProxy(1);const isolated=new FinancialDatabase({...config,port:proxy.port});
 try {await assert.rejects(spend(isolated,f.principal,f.request),{disposition:'uncertain'});
  assert.equal((await lookup(db,f.principal,f.request.requestId)).status,'uncertain');
  await assert.rejects(spend(db,f.principal,f.request),{disposition:'uncertain'});
  assert.equal((await admin.query("SELECT count(*) n FROM finance.receipts WHERE uid=$1",[f.uid])).rows[0].n,"0");
 }finally{await isolated.close();await proxy.close();}
});
test("structural fake principal and unknown enrollment are rejected",async()=>{
 await assert.rejects(spend(db,{uid:'fake',provider:'google.com'},{}));
 const uid='not-enrolled-'+opaque();await assert.rejects(spend(db,await principal(uid),{requestId:opaque(),itemKind:'character',itemId:'drag',catalogVersion:1}));
});
test("enrollment database role has no financial write authority",async()=>{
 const c=await enrollment.connect();try{await assert.rejects(c.query("INSERT INTO finance.tombstones VALUES($1)",[opaque()]));}finally{c.release();}
});
test("cross-account concurrent credit uniqueness remains global",async()=>{
 const a=await fixture(0),b=await fixture(0),token=opaque();
 const outcomes=await Promise.allSettled([credit(db,a.principal,verified(a.uid,token)),credit(db,b.principal,verified(b.uid,token))]);
 assert.equal(outcomes.filter(r=>r.status==='fulfilled').length,1);
 assert.equal((await admin.query("SELECT sum(balance)::text total FROM finance.accounts WHERE uid=ANY($1)",[[a.uid,b.uid]])).rows[0].total,'500');
});
test("serialization abort is confirmed rollback, distinct from COMMIT uncertainty",async()=>{
 const f=await fixture(0);const m=metrics();
 await assert.rejects(transaction(db,m,async c=>{
  await c.query("SELECT balance FROM finance.accounts WHERE uid=$1",[f.uid]);
  await credit(db,f.principal,verified(f.uid));
  await c.query("SELECT finance.lock_account($1)",[f.uid]);
 }),{disposition:'aborted',reason:'serialization'});
 assert.equal((await admin.query("SELECT balance::text FROM finance.accounts WHERE uid=$1",[f.uid])).rows[0].balance,'500');
});
test("runtime temporary-table shadowing cannot replace protected account guards",async()=>{
 const f=await fixture(4);const c=await db.connect(metrics());
 try{await c.query("CREATE TEMP TABLE accounts(uid text, frozen boolean)");
  await admin.query("UPDATE finance.accounts SET frozen=true WHERE uid=$1",[f.uid]);
  await assert.rejects(c.query("SELECT finance.lock_account($1)",[f.uid]));
 }finally{c.release(true);}
});
test("connection rejects actual runtime privilege widening",async()=>{
 await admin.query("GRANT INSERT ON finance.accounts TO p1_runtime");
 try{await assert.rejects(db.connect(metrics()));}finally{await admin.query("REVOKE INSERT ON finance.accounts FROM p1_runtime");}
 await admin.query("GRANT p1_enroller TO p1_app");
 try{await assert.rejects(db.connect(metrics()));}finally{await admin.query("REVOKE p1_enroller FROM p1_app");}
});
test("credit identity mismatch preserves purchase-conflict outcome",async()=>{
 const f=await fixture(0),v=verified(f.uid);await credit(db,f.principal,v);
 await assert.rejects(credit(db,f.principal,{...v,sku:'coins_1500'}),{message:'purchase-conflict'});
});
test("missing or malformed active catalog preserves catalog-unavailable",async()=>{
 const f=await fixture(4);const version=f.request.catalogVersion;
 const original=(await admin.query("SELECT data FROM finance.catalogs WHERE version=$1",[version])).rows[0].data;
 await admin.query("DELETE FROM finance.catalog_head");
 try{await assert.rejects(spend(db,f.principal,f.request),{message:'catalog-unavailable'});}finally{await admin.query("INSERT INTO finance.catalog_head VALUES(true,$1)",[version]);}
 await admin.query("UPDATE finance.catalogs SET data='{}' WHERE version=$1",[version]);
 try{await assert.rejects(spend(db,f.principal,f.request),{message:'catalog-unavailable'});}finally{await admin.query("UPDATE finance.catalogs SET data=$2 WHERE version=$1",[version,JSON.stringify(original)]);}
 assert.equal((await spend(db,f.principal,f.request)).result.historicalOutcome.outcome,'purchased');
});
test("one monotonic deadline spans multiple SQL statements and cannot be raised",async()=>{
 assert.throws(()=>metrics(30001));let firstCompleted=false;
 await assert.rejects(transaction(db,metrics(300),async c=>{
  await c.query("SELECT pg_sleep(0.18)");firstCompleted=true;await c.query("SELECT pg_sleep(0.18)");
 }),{disposition:'aborted'});assert.ok(firstCompleted);
});
test("SQL catalog integer spellings retain the existing canonical digest",async()=>{
 const f=await fixture(4),version=Number((await admin.query("SELECT max(version)+1 v FROM finance.catalogs")).rows[0].v);
 const data={schemaVersion:1 as const,version,entries:[{itemKind:'character' as const,itemId:'drag' as const,paidCoins:1000,enabled:true}]};
 const raw=JSON.stringify(data).replace(/"version":([0-9]+)/u,'"version":$1.0').replace('"paidCoins":1000','"paidCoins":1000.0');
 const c=await enrollment.connect();try{await c.query("SELECT finance.publish_catalog($1::jsonb)",[raw]);}finally{c.release();}
 assert.equal((await admin.query("SELECT digest FROM finance.catalogs WHERE version=$1",[version])).rows[0].digest,catalogDigest(data));
 assert.equal((await spend(db,f.principal,{...f.request,catalogVersion:version})).result.historicalOutcome.outcome,'purchased');
});
test("runtime SQL rejects null SKU before reserving a financial command",async()=>{
 const f=await fixture(0);const c=await db.connect(metrics());
 try{await assert.rejects(c.query("SELECT finance.reserve($1,'credit',$2,$3,$4)",[f.uid,opaque(),JSON.stringify({sku:null,binding:f.uid}),opaque()]));}finally{c.release();}
});

/** Exercise JSON numeric spelling through the actual runtime role, without JS canonicalization. */
async function nativeSpend(f: Awaited<ReturnType<typeof fixture>>, spelling:string) {
 const id=spendIdentity(f.uid,f.request.requestId),token=opaque();
 const raw=JSON.stringify(f.request).replace(/"catalogVersion":[0-9]+/u,'"catalogVersion":'+spelling);
 await transaction(db,metrics(),async c=>{assert.equal((await c.query('SELECT current_user')).rows[0].current_user,'p1_app');
  await c.query("SELECT * FROM finance.reserve($1,'spend',$2,$3::jsonb,$4)",[f.uid,id,raw,token]);});
 await transaction(db,metrics(),async c=>{
  await c.query('SELECT finance.complete_audit($1,$2,$3)',[f.uid,id,token]);
  await c.query('SELECT finance.apply_spend($1,$2,$3,1701000000,0)',[f.uid,id,token]);
 });
 return spend(db,f.principal,f.request);
}
test("native integral JSON numeric spellings preserve purchase, identity, replay and later audit",async()=>{
 for(const suffix of ['.0','.000','e0']){
  const f=await fixture(4);assert.equal((await nativeSpend(f,String(f.request.catalogVersion)+suffix)).result.historicalOutcome.outcome,'purchased');
  assert.equal((await spend(db,f.principal,{...f.request,requestId:opaque()})).result.historicalOutcome.outcome,'already-owned');
  assert.equal((await admin.query("SELECT count(*) n FROM finance.ledger WHERE uid=$1 AND kind='unlock_debit'",[f.uid])).rows[0].n,'1');
 }
});
test("native malformed, fractional and unsafe request versions never create a reservation",async()=>{
 const f=await fixture(4);
 for(const spelling of ['0','-1','1.1','9007199254740992','9007199254740991.1','"1"','true','null','{}','[]']){
  await assert.rejects(nativeSpend(f,spelling));
  assert.equal((await admin.query("SELECT count(*) n FROM finance.commands WHERE uid=$1 AND kind='spend'",[f.uid])).rows[0].n,'0');
 }
});
test("native safe maximum integral version is valid and remains catalog-changed on canonical replay",async()=>{
 const f=await fixture(4);f.request.catalogVersion=Number.MAX_SAFE_INTEGER;
 assert.equal((await nativeSpend(f,'9007199254740991.0')).result.historicalOutcome.outcome,'catalog-changed');
});

test("partitioned evidence retains owner foreign keys and request uniqueness",async()=>{
 const a=await fixture(4),b=await fixture(4);const v=await catalog();
 await spend(db,a.principal,{...a.request,catalogVersion:v});
 const receipt=(await admin.query('SELECT id FROM finance.receipts WHERE uid=$1',[a.uid])).rows[0].id;
 const foreignSource=(await admin.query('SELECT id FROM finance.sources WHERE uid=$1 LIMIT 1',[b.uid])).rows[0].id;
 await assert.rejects(admin.query('INSERT INTO finance.allocations VALUES($1,$2,99,$3,1)',[a.uid,receipt,foreignSource]),{code:'23503'});
 await assert.rejects(admin.query(`INSERT INTO finance.receipts SELECT uid,$2,request_id,request,outcome,debit,price,catalog_version,
  catalog_digest,balance,wallet_version,entitlement_version,sec,nano,funding_digest FROM finance.receipts WHERE uid=$1`,[a.uid,opaque()]),{code:'23505'});
 assert.equal((await spend(db,a.principal,{...a.request,catalogVersion:v})).result.historicalOutcome.outcome,'purchased');
});
test("runtime privilege verification includes physical child partitions",async()=>{
 const f=await fixture(4);await spend(db,f.principal,f.request);
 const relation=(await admin.query('SELECT tableoid::regclass::text relation FROM finance.receipts WHERE uid=$1',[f.uid])).rows[0].relation as string;
 assert.match(relation,/^finance\.receipts_u[0-9a-f]{40}$/u);
 await admin.query('GRANT INSERT ON '+relation+' TO p1_runtime');
 try{await assert.rejects(db.connect(metrics()));}finally{await admin.query('REVOKE INSERT ON '+relation+' FROM p1_runtime');}
});
test("account partitions isolate every mutable history relation and reject cross-owner rows",async()=>{
 const a=await fixture(4),b=await fixture(4);const v=await catalog();
 const outcomes=await Promise.all([a,b].map(w=>spend(db,w.principal,{...w.request,catalogVersion:v})));
 assert.ok(outcomes.every(r=>r.result.historicalOutcome.outcome==='purchased'));
 for(const table of ['accounts','commands','sources','ledger','receipts','allocations','grants']){
  const rows=(await admin.query('SELECT uid,tableoid::regclass::text relation FROM finance.'+table+' WHERE uid=ANY($1) GROUP BY uid,tableoid',[ [a.uid,b.uid] ])).rows;
  assert.equal(rows.length,2);assert.notEqual(rows[0].relation,rows[1].relation);
 }
 const relation=(await admin.query('SELECT tableoid::regclass::text relation FROM finance.sources WHERE uid=$1 LIMIT 1',[a.uid])).rows[0].relation;
 await assert.rejects(admin.query('INSERT INTO '+relation+' SELECT * FROM finance.sources WHERE uid=$1',[b.uid]),{code:'23514'});
});
test("enrollment partition creation is atomic, repeat enrollment cannot replace financial history",async()=>{
 const f=await fixture(4);const before=(await admin.query("SELECT count(*) n FROM pg_tables WHERE schemaname='finance'")).rows[0].n;
 await assert.rejects(enrollment.query('SELECT finance.enroll($1,$2)',[f.uid,opaque()]),{code:'23505'});
 assert.equal((await admin.query("SELECT count(*) n FROM pg_tables WHERE schemaname='finance'")).rows[0].n,before);
 assert.equal((await spend(db,f.principal,f.request)).result.historicalOutcome.outcome,'purchased');
});

test("1000-source readiness refreshes applicable tables without unrelated-owner maintenance",async()=>{
 const other=await fixture(1000);const otherOid=(await admin.query('SELECT tableoid::oid relation FROM finance.sources WHERE uid=$1 LIMIT 1',[other.uid])).rows[0].relation;
 await admin.query('SELECT pg_stat_force_next_flush()');await admin.query('SELECT pg_stat_clear_snapshot()');
 const stamp=(await admin.query('SELECT last_analyze::text stamp FROM pg_stat_all_tables WHERE relid=$1::oid',[otherOid])).rows[0].stamp;
 const cutoff=(await admin.query('SELECT clock_timestamp()::text cutoff')).rows[0].cutoff as string;
 const f=await fixture(1000);await admin.query('SELECT pg_stat_force_next_flush()');await admin.query('SELECT pg_stat_clear_snapshot()');
 const rows=(await admin.query(`SELECT relname,last_analyze >= $1::timestamptz refreshed FROM pg_stat_all_tables
 WHERE relid IN ('finance.purchases'::regclass,'finance.outboxes'::regclass)
 OR relid IN (SELECT child.oid FROM pg_inherits i JOIN pg_class parent ON parent.oid=i.inhparent JOIN pg_class child ON child.oid=i.inhrelid
 WHERE parent.relnamespace='finance'::regnamespace AND parent.relname<>'accounts' AND child.relname=parent.relname||'_u'||substr(encode(sha256(convert_to($2,'UTF8')),'hex'),1,40))`,[cutoff,f.uid])).rows;
 const suffix='_u'+createHash('sha256').update(f.uid).digest('hex').slice(0,40);
 const required=['purchases','outboxes',...['commands','sources','ledger','receipts','allocations','grants',
  'grant_events','reversals','source_movements','recovery_events','command_births','worker_reviews'].map(name=>name+suffix)];
 assert.equal(rows.length,14);assert.deepEqual(rows.map(row=>row.relname).sort(),required.sort());
 assert.ok(rows.every(row=>row.refreshed===true));
 assert.equal((await admin.query('SELECT last_analyze::text stamp FROM pg_stat_all_tables WHERE relid=$1::oid',[otherOid])).rows[0].stamp,stamp);
 assert.equal((await admin.query('SELECT c.reltuples::int estimate FROM pg_class c WHERE c.oid=(SELECT tableoid FROM finance.sources WHERE uid=$1 LIMIT 1)',[f.uid])).rows[0].estimate,1000);
 assert.equal((await spend(db,f.principal,f.request)).result.historicalOutcome.outcome,'purchased');
});

test("same-account writer guard rejects before reservation without waiting or partial effects",async()=>{
 const f=await fixture(4);const holder=await admin.connect();
 try{await holder.query('BEGIN');await holder.query('SELECT uid FROM finance.accounts WHERE uid=$1 FOR UPDATE',[f.uid]);
  const c=await db.connect(metrics());try{
   await c.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
   await assert.rejects(c.query('SELECT finance.lock_account($1)',[f.uid]),{code:'40001',detail:'nonblocking-account-write-guard'});
   await c.query('ROLLBACK');
  }finally{c.release();}
  await assert.rejects(spend(db,f.principal,f.request),{disposition:'aborted',reason:'serialization'});
  assert.equal((await admin.query("SELECT count(*) n FROM finance.commands WHERE uid=$1 AND kind='spend'",[f.uid])).rows[0].n,'0');
  assert.equal((await admin.query('SELECT balance::text FROM finance.accounts WHERE uid=$1',[f.uid])).rows[0].balance,'2000');
 }finally{await holder.query('ROLLBACK');holder.release();}
 assert.equal((await spend(db,f.principal,f.request)).result.historicalOutcome.outcome,'purchased');
});

 test("invalid enrollment rolls back physical account partition and account identity",async()=>{
 const uid='invalid/'+opaque();const count=(await admin.query("SELECT count(*)::int n FROM pg_tables WHERE schemaname='finance'")).rows[0].n;
 await assert.rejects(enrollment.query('SELECT finance.enroll($1,$2)',[uid,opaque()]),{code:'23514'});
 assert.equal((await admin.query("SELECT count(*)::int n FROM pg_tables WHERE schemaname='finance'")).rows[0].n,count);
 assert.equal((await admin.query('SELECT count(*)::int n FROM finance.accounts WHERE uid=$1',[uid])).rows[0].n,0);
 });

test("expanded historical request audit preserves validator identity and numeric boundaries",async()=>{
 const guards=readFileSync("sql/002_financial_guards.sql","utf8");
 const original=guards.slice(guards.indexOf("CREATE FUNCTION valid_request(")).split("$$")[1]!.trim().replace(/^SELECT /u,"").replace(/\bp\b/gu,"r.request");
 const audit=readFileSync("sql/004_lifecycle_audit.sql","utf8");
 const expanded=audit.split("/* request predicate start */(")[1]!.split(")/* request predicate end */")[0]!;
 assert.equal(expanded.replace(/\s+/gu," "),original.replace(/\s+/gu," "));
 const good={requestId:opaque(),itemKind:"character",itemId:"drag",catalogVersion:1};
 const variants=[good,{...good,catalogVersion:9007199254740991},{...good,catalogVersion:0},
  {...good,catalogVersion:1.5},{...good,catalogVersion:9007199254740992},{...good,catalogVersion:"1"},
  {...good,requestId:"bad"},{...good,itemKind:"arena"},{...good,itemId:"unknown"},
  {...good,extra:true},{...good,itemKind:null},{...good,requestId:null},{}];
 for(const request of variants){
  const result=await admin.query(`SELECT finance.valid_request(r.request) expected,(${expanded}) actual FROM(SELECT $1::jsonb request) r`,[JSON.stringify(request)]);
  assert.equal(result.rows[0].actual,result.rows[0].expected);
 }
 for(const value of ["null","[]","1",'{"requestId":"a","itemId":"drag","itemKind":"character","catalogVersion":"bad"}']){
  const outcomes=[];
  for(const expression of ["finance.valid_request(r.request)",`(${expanded})`]){
   try{outcomes.push({value:(await admin.query(`SELECT ${expression} value FROM(SELECT $1::jsonb request) r`,[value])).rows[0].value});}
   catch(error){outcomes.push({code:(error as {code:string}).code});}
  }
  assert.deepEqual(outcomes[1],outcomes[0]);
 }
});
