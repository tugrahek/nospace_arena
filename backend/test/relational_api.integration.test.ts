import {test} from "node:test";
import assert from "node:assert/strict";
import {published,apiRequest,moneySnapshot,opaque} from "./relational_migration_fixtures.js";
import {request} from "./paid_unlock_fixtures.js";
import {validateResultDto,validateEntitlementsDto} from "../src/paid_api_contracts.js";
import {metrics,transaction} from "../src/relational/connection.js";
import {compatibleDatabase} from "../src/relational/api_backend.js";
test("relational API preserves V1 purchase/replay/current DTOs without duplicate effects",async t=>{
 const d=await published(t,2);const r=await d.api(apiRequest("/v1/paid-unlocks",request()));
 assert.equal(r.status,200);validateResultDto(r.body);const before=await moneySnapshot(d);
 assert.deepEqual(await d.api(apiRequest("/v1/paid-unlocks",request())),r);
 assert.deepEqual(await moneySnapshot(d),before);
 const e=await d.api(apiRequest("/v1/paid-entitlements"));assert.equal(e.status,200);validateEntitlementsDto(e.body);
 const receipt=await d.api(apiRequest("/v1/paid-unlocks/"+request().requestId));assert.equal(receipt.status,200);assert.deepEqual(receipt.body,r.body);
 const catalog=await d.api(apiRequest("/v1/paid-catalog"));assert.equal(catalog.status,200);
});
test("nine relational operations retain ownership and create exact binding/intent envelopes",async t=>{
 const d=await published(t,0);assert.equal((await d.api(apiRequest("/v1/account-binding",{}))).status,200);
 const i=await d.api(apiRequest("/v1/checkout-intents",{sku:"coins_500"}));assert.equal(i.status,200);
 const b=i.body as {intentId:string};
 assert.equal((await d.api(apiRequest("/v1/checkout-intents/"+b.intentId+"/status"))).status,200);
 assert.equal((await d.api(apiRequest("/v1/checkout-intents/"+opaque()+"/status"))).status,404);
 const foreign=await d.api(apiRequest("/v1/purchases/verify",{intentId:opaque(),sku:"coins_500",purchaseToken:"synthetic-only"}));
 assert.equal(foreign.status,404);assert.deepEqual(d.counters(),{gets:0,posts:0});
 const claim={intentId:b.intentId,sku:"coins_500",purchaseToken:"synthetic-api-token"};
 const credited=await d.api(apiRequest("/v1/purchases/verify",claim));assert.equal(credited.status,200);
 const value=credited.body as {outcome:string;credit:Record<string,unknown>};assert.equal(value.outcome,"credited");
 assert.deepEqual(Object.keys(value.credit).sort(),["balanceAfter","coins","purchaseId","walletVersion"]);
 const before=await moneySnapshot(d),again=await d.api(apiRequest("/v1/purchases/verify",claim));assert.equal(again.status,200);
 assert.equal((again.body as {outcome:string}).outcome,"already_credited");assert.deepEqual(await moneySnapshot(d),before);
});
test("lifecycle incompatibility stops before reservation, provider calls or financial commit",async t=>{
 const d=await published(t,2,true),id=(await d.admin.query("SELECT id FROM finance.purchases ORDER BY id LIMIT 1")).rows[0].id;
 // Apply the accepted lifecycle refund, then exercise the old public API.
 await d.admin.query("BEGIN ISOLATION LEVEL SERIALIZABLE");await d.admin.query("SELECT finance.authorize_refund($1,$2,$3,$4)",["owner-a",opaque(),id,opaque()]);
 const auth=(await d.admin.query("SELECT id FROM finance.refund_authorizations")).rows[0].id;
 await d.admin.query("SELECT finance.apply_refund($1,$2,1700001000,0)",["owner-a",auth]);await d.admin.query("COMMIT");
 const before=await moneySnapshot(d),commands=(await d.admin.query("SELECT count(*)::int n FROM finance.commands")).rows[0].n;
 const r=await d.api(apiRequest("/v1/paid-unlocks",request(77,"halt")));assert.equal(r.status,503);
 assert.deepEqual(await moneySnapshot(d),before);
 assert.equal((await d.admin.query("SELECT count(*)::int n FROM finance.commands")).rows[0].n,commands);
 assert.deepEqual(d.counters(),{gets:0,posts:0});
});
test("compatibility lock excludes a simultaneous lifecycle writer inside the body transaction",async t=>{
 const d=await published(t),db=compatibleDatabase(d.db,"owner-a");let blocked=false;
 await transaction(db,metrics(),async()=>{
  const c=await d.admin.connect();
  try{await c.query("BEGIN ISOLATION LEVEL SERIALIZABLE");await c.query("SET LOCAL lock_timeout='100ms'");
   await assert.rejects(c.query("SELECT finance.lock_account('owner-a')"));blocked=true;
  }finally{await c.query("ROLLBACK");c.release();}
 });
 assert.equal(blocked,true);
});
