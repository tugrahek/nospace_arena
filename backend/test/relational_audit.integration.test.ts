import {test,after} from "node:test";
import assert from "node:assert/strict";
import {fixture,admin,db,opaque,close,verified,catalog} from "./relational_fixtures.js";
import {spend,lookup} from "../src/relational/spend.js";
import {credit} from "../src/relational/credit.js";
import {allocate} from "../src/relational/fifo.js";
after(close);
const faults:readonly [string,string][]=[
 ['unselected purchase status',"UPDATE finance.purchases SET status='review_required' WHERE uid=$1 AND id=(SELECT id FROM finance.sources WHERE uid=$1 ORDER BY credit_version DESC LIMIT 1)"],
 ['unselected source amount',"UPDATE finance.sources SET original=original+1,available=available+1 WHERE uid=$1 AND credit_version=4"],
 ['old ledger balance',"UPDATE finance.ledger SET balance=balance+1 WHERE uid=$1 AND version=1"],
 ['old ledger timestamp',"UPDATE finance.ledger SET nano=nano+1 WHERE uid=$1 AND version=1"],
 ['missing unselected source',"DELETE FROM finance.sources WHERE uid=$1 AND credit_version=4"],
 ['original credit result',"UPDATE finance.commands SET result=jsonb_set(result,'{coins}','1500') WHERE uid=$1 AND kind='credit'"],
 ['missing outbox',"DELETE FROM finance.outboxes WHERE uid=$1 AND id=(SELECT id FROM finance.sources WHERE uid=$1 AND credit_version=4)"],
 ['outbox review',"UPDATE finance.outboxes SET state='review_required' WHERE uid=$1"],
 ['tombstone',"INSERT INTO finance.tombstones SELECT id FROM finance.purchases WHERE uid=$1 LIMIT 1"],
 ['unsupported refund',"INSERT INTO finance.refunds SELECT id,id FROM finance.purchases WHERE uid=$1 LIMIT 1"],
 ['unsupported debt',"UPDATE finance.accounts SET balance=-1 WHERE uid=$1"],
 ['wallet version',"UPDATE finance.accounts SET wallet_version=wallet_version+1 WHERE uid=$1"]
];
for(const [name,sql]of faults)test('complete audit rejects '+name+' without outcome',async()=>{
 const f=await fixture(4);await admin.query(sql,[f.uid]);await assert.rejects(spend(db,f.principal,f.request));
 assert.equal((await admin.query("SELECT count(*) n FROM finance.receipts WHERE uid=$1",[f.uid])).rows[0].n,'0');
});
test('exhausted historical source remains mandatory',async()=>{
 const f=await fixture(4);await spend(db,f.principal,f.request);
 await admin.query("UPDATE finance.purchases SET status='refunded' WHERE uid=$1 AND id=(SELECT id FROM finance.sources WHERE uid=$1 AND available=0 LIMIT 1)",[f.uid]);
 await assert.rejects(spend(db,f.principal,{...f.request,requestId:opaque(),itemId:'halt'}));
});
test('historical allocation corruption and FIFO order are detected',async()=>{
 const f=await fixture(4);await spend(db,f.principal,f.request);
 await admin.query("UPDATE finance.allocations SET ordinal=ordinal+10 WHERE uid=$1",[f.uid]);
 await assert.rejects(spend(db,f.principal,{...f.request,requestId:opaque(),itemId:'halt'}));
});
test('SQL FIFO resolves nanos before purchase ID and credit arrival order',async()=>{
 const f=await fixture(4,500);
 await admin.query("UPDATE finance.sources SET nano=100-credit_version::integer WHERE uid=$1",[f.uid]);
 await admin.query("UPDATE finance.ledger SET nano=100-version::integer WHERE uid=$1",[f.uid]);
 await spend(db,f.principal,f.request);
 const first=(await admin.query("SELECT s.credit_version::text FROM finance.allocations a JOIN finance.sources s ON (s.uid,s.id)=(a.uid,a.purchase_id) WHERE a.uid=$1",[f.uid])).rows[0];
 assert.equal(first.credit_version,'4');
 await spend(db,f.principal,{...f.request,requestId:opaque(),itemId:'halt'});
});
test('database integer overflow leaves no credit or ledger mutation',async()=>{
 const f=await fixture(0);await assert.rejects(admin.query("UPDATE finance.accounts SET balance=9007199254740992 WHERE uid=$1",[f.uid]));
 assert.equal((await admin.query("SELECT balance::text FROM finance.accounts WHERE uid=$1",[f.uid])).rows[0].balance,'0');
});
test('allocation mutation is rejected by read-only receipt replay',async()=>{
 const f=await fixture(4);await spend(db,f.principal,f.request);
 await admin.query("UPDATE finance.allocations SET coins=coins+1 WHERE uid=$1 AND ordinal=0",[f.uid]);
 await assert.rejects(lookup(db,f.principal,f.request.requestId));
});
test('a late credit with an earlier timestamp never changes earlier FIFO history',async()=>{
 const f=await fixture(2,500);await spend(db,f.principal,f.request);const r=await credit(db,f.principal,verified(f.uid));
 await admin.query("UPDATE finance.purchases SET verified_sec=1699999999,verified_nano=0 WHERE id=$1",[r.result.purchaseId]);
 await admin.query("UPDATE finance.sources SET sec=1699999999,nano=0 WHERE id=$1",[r.result.purchaseId]);
 await admin.query("UPDATE finance.ledger SET sec=1699999999,nano=0 WHERE uid=$1 AND kind='purchase_credit' AND ref=$2",[f.uid,r.result.purchaseId]);
 const result=await spend(db,f.principal,{...f.request,requestId:opaque(),itemId:'halt'});
 const allocations=await admin.query("SELECT purchase_id FROM finance.allocations WHERE uid=$1 AND spend_id=$2",[f.uid,result.result.historicalOutcome.spendId]);
 assert.equal(allocations.rows[0].purchase_id,r.result.purchaseId);
});
test('auditor rejects orphan allocation even when a privileged fixture bypasses FK',async()=>{
 const f=await fixture(4);const c=await admin.connect();
 try{await c.query("BEGIN; SET LOCAL session_replication_role=replica");
  await c.query("INSERT INTO finance.allocations VALUES($1,$2,0,$3,1)",[f.uid,opaque(),opaque()]);await c.query("COMMIT");
 }catch(e){await c.query("ROLLBACK");throw e;}finally{c.release();}
 await assert.rejects(spend(db,f.principal,f.request),{message:'spending-review-required'});
 assert.equal((await admin.query("SELECT count(*) n FROM finance.receipts WHERE uid=$1",[f.uid])).rows[0].n,'0');
});
test('100 deterministic precision/tie histories match an independent FIFO oracle',async()=>{
 for(let sample=0;sample<100;sample++){
  const f=await fixture(33+sample%17);
  await admin.query("UPDATE finance.sources SET nano=(credit_version::integer*7+$2*13)%11 WHERE uid=$1",[f.uid,sample]);
  await admin.query("UPDATE finance.ledger l SET nano=s.nano FROM finance.sources s WHERE l.uid=$1 AND (s.uid,s.credit_version)=(l.uid,l.version)",[f.uid]);
  await admin.query("UPDATE finance.outboxes o SET next_nano=s.nano FROM finance.sources s WHERE o.uid=$1 AND (s.uid,s.id)=(o.uid,o.id)",[f.uid]);
  let pool=(await admin.query("SELECT id,sec::text,nano::text,available::text FROM finance.sources WHERE uid=$1",[f.uid])).rows.map(r=>({purchaseId:r.id as string,seconds:Number(r.sec),nanoseconds:Number(r.nano),available:Number(r.available)}));
  for(const itemId of ['drag','halt','ember','frost']){
   const expected=allocate(pool,1000);const result=await spend(db,f.principal,{...f.request,itemId,itemKind:['drag','halt'].includes(itemId)?'character':'arena',requestId:opaque()});
   const rows=(await admin.query("SELECT purchase_id,coins::text FROM finance.allocations WHERE uid=$1 AND spend_id=$2 ORDER BY ordinal",[f.uid,result.result.historicalOutcome.spendId])).rows;
   assert.deepEqual(rows.map(r=>({purchaseId:r.purchase_id,coins:Number(r.coins)})),expected,'sample '+sample);
   pool=pool.map(s=>({...s,available:s.available-(expected.find(a=>a.purchaseId===s.purchaseId)?.coins??0)}));
  }
 }
});
test('all zero-debit historical receipts remain inspected after catalog deduplication',async()=>{
 const f=await fixture(4);await spend(db,f.principal,f.request);const requests=[];
 for(let n=0;n<10;n++){const request={...f.request,requestId:opaque()};await spend(db,f.principal,request);requests.push(request);}
 await admin.query("UPDATE finance.receipts SET balance=balance+1 WHERE uid=$1 AND request_id=$2",[f.uid,requests[4]!.requestId]);
 await assert.rejects(spend(db,f.principal,{...f.request,requestId:opaque()}),{message:'spending-review-required'});
});
test('each referenced historical catalog is checked despite a valid current catalog',async()=>{
 const f=await fixture(4);await spend(db,f.principal,f.request);const version=await catalog();
 await admin.query("UPDATE finance.catalogs SET data='{}' WHERE version=$1",[f.request.catalogVersion]);
 await assert.rejects(spend(db,f.principal,{...f.request,catalogVersion:version,itemId:'halt',requestId:opaque()}),{message:'spending-review-required'});
});

test('ordinal gaps are rejected by replay even with an unchanged funding commitment',async()=>{
 const f=await fixture(4);const result=await spend(db,f.principal,f.request);const id=result.result.historicalOutcome.spendId;
 await admin.query('UPDATE finance.allocations SET ordinal=ordinal+10 WHERE uid=$1 AND spend_id=$2',[f.uid,id]);
 const row=(await admin.query('SELECT funding_digest,finance.allocation_digest(uid,id) actual FROM finance.receipts WHERE uid=$1 AND id=$2',[f.uid,id])).rows[0];
 assert.equal(row.funding_digest,row.actual);await assert.rejects(lookup(db,f.principal,f.request.requestId),{message:'spending-review-required'});
});
test('targeted replay keeps its scope while a new command audits unrelated ordinal corruption',async()=>{
 const f=await fixture(8);const first=await spend(db,f.principal,f.request);const second={...f.request,requestId:opaque(),itemId:'halt'};
 await spend(db,f.principal,second);
 await admin.query('UPDATE finance.allocations SET ordinal=ordinal+10 WHERE uid=$1 AND spend_id=$2',[f.uid,first.result.historicalOutcome.spendId]);
 assert.equal((await lookup(db,f.principal,second.requestId)).status,'committed');
 await assert.rejects(spend(db,f.principal,{...f.request,requestId:opaque(),itemKind:'arena',itemId:'ember'}),{message:'spending-review-required'});
});
