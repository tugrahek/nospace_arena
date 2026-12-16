import {test,after} from "node:test";
import assert from "node:assert/strict";
import {fixture,admin,db,enrollment,opaque,close} from "./relational_fixtures.js";
import {spend,lookup} from "../src/relational/spend.js";
import {refund,authorizeRefund} from "../src/relational/refund.js";
import {LIFECYCLE_FORMAT,validateLifecycleResult} from "../src/relational/lifecycle_contracts.js";
import {validateResultDto} from "../src/paid_api_contracts.js";
import {metrics,transaction} from "../src/relational/connection.js";
import {entitlements,queryEntitlements} from "../src/relational/projections.js";
after(close);
test('versioned projection preserves original receipt while revocation advances current event sequence',async()=>{
 const f=await fixture(5,500);const first=await spend(db,f.principal,f.request);const old=structuredClone(first.result.historicalOutcome);
 const source=(await admin.query("SELECT purchase_id FROM finance.allocations WHERE uid=$1 AND spend_id=$2",[f.uid,old.spendId])).rows[0].purchase_id;
 const c=await enrollment.connect();let id:string;try{id=await authorizeRefund(c,{uid:f.uid,purchaseId:source,proofDigest:opaque()});}finally{c.release();}
 await refund(db,f.uid,id);const replay=(await lookup(db,f.principal,f.request.requestId)).result!;
 validateLifecycleResult(replay);assert.throws(()=>validateResultDto(replay));assert.equal(replay.format,LIFECYCLE_FORMAT);
 assert.deepEqual(replay.historicalOutcome,old);assert.equal(replay.currentEntitlement!.status,'revoked');assert.equal(replay.currentEntitlement!.usable,false);
 const next=await spend(db,f.principal,{...f.request,requestId:opaque()});assert.equal(next.result.currentEntitlementVersion,3);
 const full=await transaction(db,metrics(),c=>entitlements(c,f.uid),true);assert.equal(full.items.length,1);assert.equal(full.currentEntitlementVersion,3);assert.equal(full.items[0]!.status,'active');
});
test('missing old allocation and ledger evidence fails closed after refund instead of trusting a projection',async()=>{
 const f=await fixture(2,500);const first=await spend(db,f.principal,f.request);await admin.query("DELETE FROM finance.allocations WHERE uid=$1 AND spend_id=$2",[f.uid,first.result.historicalOutcome.spendId]);
 await assert.rejects(lookup(db,f.principal,f.request.requestId));
 await assert.rejects(transaction(db,metrics(),c=>entitlements(c,f.uid),true));
});
test('full projection owner comes from a verified principal rather than caller supplied identifiers',async()=>{
 const f=await fixture(2,500);await spend(db,f.principal,f.request);const other=await fixture(0);
 assert.equal((await queryEntitlements(db,other.principal)).items.length,0);
 assert.equal((await queryEntitlements(db,f.principal)).items.length,1);
 await assert.rejects(queryEntitlements(db,{uid:f.uid,provider:'google.com'}));
});
