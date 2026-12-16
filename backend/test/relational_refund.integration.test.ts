import {test,after} from "node:test";
import assert from "node:assert/strict";
import {fixture,opaque,admin,enrollment,db,close,verified,lifecyclePurchase} from "./relational_fixtures.js";
import {spend,lookup} from "../src/relational/spend.js";
import {credit} from "../src/relational/credit.js";
import {authorizeRefund,refund,reconcileRefund} from "../src/relational/refund.js";
import {metrics,transaction} from "../src/relational/connection.js";
after(close);
async function authorization(uid:string,purchaseId:string){const c=await enrollment.connect();try{return await authorizeRefund(c,{uid,purchaseId,proofDigest:opaque()});}finally{c.release();}}
async function state(uid:string){return (await admin.query("SELECT balance::text,wallet_version::text,entitlement_version::text FROM finance.accounts WHERE uid=$1",[uid])).rows[0];}
test('refund reverses a whole mixed-funded original spend once and retains original evidence',async()=>{
 const f=await fixture(3,750);const r=await spend(db,f.principal,f.request);const id=r.result.historicalOutcome.spendId;
 const p=(await admin.query("SELECT purchase_id FROM finance.allocations WHERE uid=$1 AND spend_id=$2 ORDER BY ordinal",[f.uid,id])).rows[0].purchase_id as string;
 const auth=await authorization(f.uid,p);const first=await refund(db,f.uid,auth);const before=await state(f.uid);
 assert.ok(first.metrics.totalMs>0&&first.metrics.writeMs>0&&first.metrics.totalMs>=first.metrics.writeMs);
 assert.deepEqual((await refund(db,f.uid,auth)).result,first.result);assert.deepEqual(await state(f.uid),before);
 assert.equal(before.balance,'1000');assert.equal(before.entitlement_version,'2');
 assert.equal((await admin.query("SELECT count(*)::int n FROM finance.reversals WHERE uid=$1",[f.uid])).rows[0].n,1);
 assert.equal((await admin.query("SELECT sum(coins)::int n FROM finance.allocations WHERE uid=$1 AND spend_id=$2",[f.uid,id])).rows[0].n,750);
 const old=await lookup(db,f.principal,f.request.requestId);assert.equal(old.result!.historicalOutcome.outcome,'purchased');assert.equal(old.result!.currentEntitlement!.status,'revoked');
});
test('repeated refunds target exact original grants across subsequent reacquisition',async()=>{
 const f=await fixture(6,750);const first=await spend(db,f.principal,f.request);const firstId=first.result.historicalOutcome.spendId;
 const funds=(await admin.query("SELECT purchase_id FROM finance.allocations WHERE uid=$1 AND spend_id=$2 ORDER BY ordinal",[f.uid,firstId])).rows.map(r=>r.purchase_id as string);
 const a=await authorization(f.uid,funds[0]!);await refund(db,f.uid,a);
 const second=await spend(db,f.principal,{...f.request,requestId:opaque()});const secondId=second.result.historicalOutcome.spendId;
 assert.notEqual(firstId,secondId);
 const b=await authorization(f.uid,funds[1]!);await refund(db,f.uid,b);
 // If the second purchase funded reacquisition, it must be reversed too; if it did not, it must stay active.
 const secondFunded=(await admin.query("SELECT count(*)::int n FROM finance.allocations WHERE uid=$1 AND spend_id=$2 AND purchase_id=$3",[f.uid,secondId,funds[1]])).rows[0].n>0;
 const g=(await admin.query("SELECT spend_id,status FROM finance.grants WHERE uid=$1 AND item_id='drag'",[f.uid])).rows[0];
 assert.equal(g.spend_id,secondId);assert.equal(g.status,secondFunded?'revoked':'active');
 const third=await spend(db,f.principal,{...f.request,requestId:opaque()});
 const before=await state(f.uid);await refund(db,f.uid,a);await refund(db,f.uid,b);assert.deepEqual(await state(f.uid),before);
 const current=(await lookup(db,f.principal,third.result.historicalOutcome.request.requestId)).result!;
 assert.equal(current.currentEntitlement!.status,'active');
 assert.equal((await admin.query("SELECT count(*)::int n FROM finance.reversals WHERE uid=$1 AND spend_id=$2",[f.uid,firstId])).rows[0].n,1);
});
test('refund of an exhausted source restores other sources and allows safe reacquisition',async()=>{
 const f=await fixture(4,1000);await spend(db,f.principal,f.request);
 const p=(await admin.query("SELECT id FROM finance.sources WHERE uid=$1 AND available=0 ORDER BY sec,nano LIMIT 1",[f.uid])).rows[0].id;
 await refund(db,f.uid,await authorization(f.uid,p));
 assert.equal((await spend(db,f.principal,{...f.request,requestId:opaque()})).result.historicalOutcome.outcome,'purchased');
 await credit(db,f.principal,verified(f.uid));
 assert.equal((await admin.query("SELECT count(*)::int n FROM finance.sources WHERE uid=$1 AND available<0 OR uid=$1 AND allocated<0",[f.uid])).rows[0].n,0);
});
test('runtime cannot manufacture refund authorization or tamper immutable reversal evidence',async()=>{
 const f=await fixture(1,500);const id=(await admin.query("SELECT id FROM finance.sources WHERE uid=$1",[f.uid])).rows[0].id;
 await assert.rejects(transaction(db,metrics(),c=>c.query("SELECT finance.authorize_refund($1,$2,$3,$4)",[f.uid,opaque(),id,opaque()])));
 await assert.rejects(refund(db,f.uid,opaque()));
 const auth=await authorization(f.uid,id);
 await assert.rejects(admin.query("UPDATE finance.refund_authorizations SET proof_digest=$1 WHERE id=$2",[opaque(),auth]));
});
test('two refunded sources reverse their one original spend once without inventing debt',async()=>{
 const f=await fixture(2,1000);const spent=await spend(db,f.principal,f.request);
 const ids=(await admin.query("SELECT id FROM finance.sources WHERE uid=$1 ORDER BY id",[f.uid])).rows.map(r=>r.id as string);
 for(const p of ids)await refund(db,f.uid,await authorization(f.uid,p));
 assert.equal((await state(f.uid)).balance,'0');
 assert.equal((await admin.query("SELECT count(*)::int n FROM finance.reversals WHERE uid=$1 AND spend_id=$2",[f.uid,spent.result.historicalOutcome.spendId])).rows[0].n,1);
 assert.equal((await admin.query("SELECT count(*)::int n FROM finance.ledger WHERE uid=$1 AND kind='refund_debit'",[f.uid])).rows[0].n,2);
});
test('provider re-query precedes full-unit refund and duplicate observations cannot debit again',async()=>{
 const s=await lifecyclePurchase();const issuer=await enrollment.connect();let gets=0;
 const provider={async requery(token:string){assert.equal(token,s.token);gets++;return {state:'full-unit-refund',purchaseId:s.id,sku:'coins_500',packageName:'com.tugrahek.nospace',
  environment:'test',accountBinding:s.intent.binding,intentId:s.intent.id,quantity:1,refundedQuantity:1,checkedAt:new Date().toISOString()};}};
 try{
  assert.equal((await reconcileRefund(db,issuer,s.id,s.keys,provider)).outcome,'refunded');const before=await state(s.f.uid);
  assert.equal((await reconcileRefund(db,issuer,s.id,s.keys,provider)).outcome,'refunded');assert.deepEqual(await state(s.f.uid),before);assert.equal(gets,1);
 }finally{issuer.release();}
});
test('partial or ambiguous refund evidence quarantines paid access without financial prorating',async()=>{
 const s=await lifecyclePurchase();await spend(db,s.f.principal,s.f.request);const before=await state(s.f.uid);const issuer=await enrollment.connect();
 try{
  const result=await reconcileRefund(db,issuer,s.id,s.keys,{async requery(){return {state:'partial',purchaseId:s.id,sku:'coins_500',packageName:'com.tugrahek.nospace',
    environment:'test',accountBinding:s.intent.binding,intentId:s.intent.id,quantity:1,refundedQuantity:0,checkedAt:new Date().toISOString()};}});
  assert.equal(result.outcome,'review_required');assert.deepEqual(await state(s.f.uid),before);
  const read=(await lookup(db,s.f.principal,s.f.request.requestId)).result!;
  assert.equal(read.currentWallet.status,'review_required');assert.equal(read.currentEntitlement!.status,'review_required');assert.equal(read.currentEntitlement!.usable,false);
  await assert.rejects(spend(db,s.f.principal,{...s.f.request,requestId:opaque()}));
 }finally{issuer.release();}
});
test('unsupported negative history cannot be admitted as debt by inventing a new paid credit',async()=>{
 const f=await fixture(0);await admin.query("UPDATE finance.accounts SET balance=-300 WHERE uid=$1",[f.uid]);
 await assert.rejects(credit(db,f.principal,verified(f.uid)));
 assert.equal((await state(f.uid)).balance,'-300');
 assert.equal((await admin.query("SELECT count(*)::int n FROM finance.purchases WHERE uid=$1",[f.uid])).rows[0].n,0);
});
test('refund retains and reverses all 33 normalized original funding rows without a fabricated V1 receipt',async()=>{
 const f=await fixture(129,16500);const result=await spend(db,f.principal,f.request);const spendId=result.result.historicalOutcome.spendId;
 const funds=await admin.query("SELECT purchase_id FROM finance.allocations WHERE uid=$1 AND spend_id=$2 ORDER BY ordinal",[f.uid,spendId]);assert.equal(funds.rowCount,33);
 await refund(db,f.uid,await authorization(f.uid,funds.rows[0].purchase_id));
 assert.equal((await state(f.uid)).balance,'64000');
 assert.equal((await admin.query("SELECT count(*)::int n FROM finance.allocations WHERE uid=$1 AND spend_id=$2",[f.uid,spendId])).rows[0].n,33);
 assert.equal((await lookup(db,f.principal,f.request.requestId)).result!.currentEntitlement!.status,'revoked');
});
