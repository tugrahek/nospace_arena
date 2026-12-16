import {test} from "node:test";
import assert from "node:assert/strict";
import {debtOffset,identity,WORKER_LIMITS,LIFECYCLE_FORMAT,validateLifecycleProjection} from "../src/relational/lifecycle_contracts.js";
import {encryptToken,decryptToken} from "../src/relational/token_store.js";
import {purchaseIdentity} from "../src/purchase_identity.js";
import type {KeyWrapper,TokenContext} from "../src/token_store.js";
import {randomBytes} from "node:crypto";
const keyMap=new Map<string,Buffer>();
const keys:KeyWrapper={async wrap(k){const id=randomBytes(32);keyMap.set(id.toString('hex'),Buffer.from(k));return{wrappedKey:id,keyVersion:'test-only'};},
 async unwrap(k,v){assert.equal(v,'test-only');const value=keyMap.get(Buffer.from(k).toString('hex'));assert.ok(value);return Buffer.from(value);}};
test('lifecycle debt offset preserves signed conservation without a second debit',()=>{
 for(const balance of [-4000,-500,-1,0,1,500])for(const incoming of [1,500,1500,4000]){
  const r=debtOffset(balance,incoming);assert.equal(r.balanceAfter,balance+incoming);assert.equal(r.offset+r.available,incoming);
  assert.equal(r.offset,Math.min(Math.max(-balance,0),incoming));assert.ok(r.available>=0);
 }
});
test('lifecycle safe integer and domain boundaries reject coercion and overflow',()=>{
 for(const args of [[NaN,500],[Infinity,500],[0,0],[0,-1],[Number.MAX_SAFE_INTEGER,1],[-.5,500]])
  assert.throws(()=>debtOffset(args[0]!,args[1]!));
 assert.deepEqual(WORKER_LIMITS,{attempts:8,reconciliation:3,leaseMs:120000,callMs:30000});
 assert.notEqual(identity('refund','a'),identity('recovery','a'));
});
test('lifecycle token envelope authenticates exact owner, intent, token and key',async()=>{
 const token='synthetic-lifecycle-token';const intent='a'.repeat(64);
 const c:TokenContext={uid:'test-owner',purchaseId:purchaseIdentity('com.tugrahek.nospace',token),packageName:'com.tugrahek.nospace',sku:'coins_500',environment:'test'};
 const e=await encryptToken(c,intent,token,keys);assert.equal(await decryptToken(e,c,intent,keys),token);
 assert.ok(!JSON.stringify(e).includes(token));
 await assert.rejects(decryptToken(e,{...c,uid:'other-owner'},intent,keys));
 await assert.rejects(decryptToken(e,c,'b'.repeat(64),keys));
 await assert.rejects(decryptToken({...e,tag:Buffer.alloc(16).toString('base64')},c,intent,keys));
 keyMap.clear();await assert.rejects(decryptToken(e,c,intent,keys));
});
test('V2 projection validates an event sequence while rejecting empty, duplicate and unversioned snapshots',()=>{
 const view={format:LIFECYCLE_FORMAT,currentEligibilityVersion:5,currentEntitlementVersion:3,currentWallet:{paidBalance:-500,version:4,status:'active',updatedAt:'2026-12-14T00:00:00.000Z'},
  items:[{itemKind:'character',itemId:'drag',version:3,status:'revoked',updatedAt:'2026-12-14T00:00:00.000Z',usable:false}]};
 validateLifecycleProjection(view);
 assert.throws(()=>validateLifecycleProjection({...view,format:'v1'}));assert.throws(()=>validateLifecycleProjection({...view,items:[]}));
 assert.throws(()=>validateLifecycleProjection({...view,items:[view.items[0],view.items[0]]}));assert.throws(()=>validateLifecycleProjection({...view,uid:'private'}));
});
