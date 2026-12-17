import {test} from "node:test";
import assert from "node:assert/strict";
import {published,moneySnapshot} from "./relational_migration_fixtures.js";
import {listen,wire,request,envelope} from "./http_transport_fixtures.js";
import {connect} from "node:net";
import {request as unlock} from "./paid_unlock_fixtures.js";
test("actual loopback HTTP preserves envelopes and idempotency after delivery loss",async t=>{
 const d=await published(t);let enter!:()=>void,release!:()=>void,first=true;
 const entered=new Promise<void>(r=>enter=r),held=new Promise<void>(r=>release=r);
 const {port,server}=await listen(t,async req=>{const result=await d.api(req);if(first){first=false;enter();await held;}return result;});
 const bytes=request("/v1/paid-unlocks",JSON.stringify(unlock()));
 const closed=new Promise<void>(r=>server.once("connection",s=>s.once("close",()=>r())));
 const socket=connect(port,"127.0.0.1");socket.on("error",()=>{});await new Promise<void>(r=>socket.once("connect",r));
 socket.write(bytes);await entered;socket.destroy();await closed;release();
 const before=await moneySnapshot(d),receipt=envelope(await wire(port,request("/v1/paid-unlocks/"+unlock().requestId,"","","GET")),200);
 assert.equal(before.receipts,1);
 assert.deepEqual(envelope(await wire(port,bytes),200),receipt);assert.deepEqual(await moneySnapshot(d),before);
 envelope(await wire(port,request("/v1/paid-unlocks",'{"requestId":1,"requestId":2}')),400);
 assert.deepEqual(await moneySnapshot(d),before);
});
test("HTTP response incompatibility has no financial effects and does not leak internal V2 fields",async t=>{
 const d=await published(t),{port}=await listen(t,d.api);
 // Contradictory event count is incompatible even if a malformed caller attempts a new debit.
 await d.admin.query("UPDATE finance.accounts SET entitlement_version=2 WHERE uid='owner-a'");
 const before=await moneySnapshot(d);
 const raw=await wire(port,request("/v1/paid-unlocks",JSON.stringify(unlock())));
 envelope(raw,503);assert.doesNotMatch(raw,/currentEligibilityVersion|sourceDigest|query|postgres|owner-a/u);
 assert.deepEqual(await moneySnapshot(d),before);
});
