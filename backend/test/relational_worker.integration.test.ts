import {test,after} from "node:test";
import assert from "node:assert/strict";
import {db,admin,close,lifecyclePurchase,opaque,lifecycleKeys} from "./relational_fixtures.js";
import {RelationalOutbox} from "../src/relational/consumption_outbox.js";
import {RelationalConsumptionWorker} from "../src/relational/consumption_worker.js";
import {consumptionState} from "../src/relational/consumption_integrity.js";
after(close);
test('worker consumes once without changing wallet, ledger, credit or protected token',async()=>{
 const s=await lifecyclePurchase();const worker=new RelationalConsumptionWorker(new RelationalOutbox(db),s.play,s.keys);
 const before=(await admin.query("SELECT balance::text,wallet_version::text FROM finance.accounts WHERE uid=$1",[s.f.uid])).rows[0];
 assert.equal(await worker.process(s.id),'consumed');assert.equal(await worker.process(s.id),'skipped');assert.equal(s.transport.posts,1);
 assert.deepEqual((await admin.query("SELECT balance::text,wallet_version::text FROM finance.accounts WHERE uid=$1",[s.f.uid])).rows[0],before);
 assert.equal((await admin.query("SELECT count(*)::int n FROM finance.protected_tokens WHERE id=$1",[s.id])).rows[0].n,1);
});
test('ambiguous provider POST is reconciled by GET with no second POST',async()=>{
 const s=await lifecyclePurchase();s.transport.mode='ambiguous-consumed';
 assert.equal(await new RelationalConsumptionWorker(new RelationalOutbox(db),s.play,s.keys).process(s.id),'consumed');assert.equal(s.transport.posts,1);
});
test('deadline expiry permits GET reconciliation only and consumed evidence can settle',async()=>{
 const s=await lifecyclePurchase();s.transport.consumed=true;
 for(const table of ['purchases','sources','ledger','intents','outboxes']){
  const column=table==='purchases'?'verified_sec':table==='intents'?'created_sec':'sec';
  if(table==='outboxes')await admin.query("UPDATE finance.outboxes SET deadline_sec=deadline_sec-240,next_sec=next_sec-240 WHERE id=$1",[s.id]);
  else if(table==='intents')await admin.query("UPDATE finance.intents SET created_sec=created_sec-240,expires_sec=expires_sec-240 WHERE purchase_id=$1",[s.id]);
  else await admin.query(`UPDATE finance.${table} SET ${column}=${column}-240 WHERE ${table==='ledger'?'ref':'id'}=$1`,[s.id]);
 }
 s.raw.purchaseCompletionTime=new Date(Date.parse(s.raw.purchaseCompletionTime as string)-240000).toISOString();
 assert.equal(await new RelationalConsumptionWorker(new RelationalOutbox(db),s.play,s.keys).process(s.id),'consumed');assert.equal(s.transport.posts,0);
});
test('eight normal claims and three expired reconciliation claims never authorize a fourth or ninth POST',async()=>{
 const s=await lifecyclePurchase();const store=new RelationalOutbox(db);
 for(let n=0;n<11;n++){
  const lease=await store.claim(s.id);assert.ok(lease);assert.equal(lease.reconciliationOnly,n>=8);
  if(n===10)assert.ok(await consumptionState(store,lease));
  await admin.query("UPDATE finance.worker_leases SET expires_sec=0,expires_nano=0 WHERE id=$1",[s.id]);
  await admin.query("UPDATE finance.outboxes SET next_sec=0,next_nano=0 WHERE id=$1",[s.id]);
 }
 assert.equal(await store.claim(s.id),null);assert.equal(s.transport.posts,0);
 assert.deepEqual((await admin.query("SELECT attempts::int,reconciliation_attempts::int,state FROM finance.outboxes WHERE id=$1",[s.id])).rows[0],{attempts:8,reconciliation_attempts:3,state:'review_required'});
});
test('stale generation, cloned lease, concurrent claim and repeated dispatch cannot authorize provider work',async()=>{
 const s=await lifecyclePurchase();const store=new RelationalOutbox(db);const lease=await store.claim(s.id);assert.ok(lease);
 assert.equal(await store.claim(s.id),null);await assert.rejects(store.dispatch({...lease},true));
 await store.dispatch(lease,true);await assert.rejects(store.dispatch(lease,true));
 await admin.query("UPDATE finance.worker_leases SET token=$1,generation=generation+1 WHERE id=$2",[opaque(),s.id]);
 await assert.rejects(consumptionState(store,lease));assert.equal(await store.finish(lease,'retry',1),false);
});
test('key loss and foreign token evidence never cause consume or financial repair',async()=>{
 const s=await lifecyclePurchase();const result=await new RelationalConsumptionWorker(new RelationalOutbox(db),s.play,lifecycleKeys()).process(s.id);
 assert.equal(result,'review_required');assert.equal(s.transport.posts,0);
 assert.equal((await admin.query("SELECT count(*)::int n FROM finance.protected_tokens WHERE id=$1",[s.id])).rows[0].n,1);
});
