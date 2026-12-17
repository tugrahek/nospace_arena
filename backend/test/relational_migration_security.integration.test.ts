import {test} from "node:test";
import assert from "node:assert/strict";
import {frozenSource,target,published,apiRequest,opaque,moneySnapshot} from "./relational_migration_fixtures.js";
import {captureFrozenSource} from "../src/relational/migration_source.js";
import {deployment} from "./verification-fixtures.js";
import {stageMigration,publishMigration} from "../src/relational/migration_staging.js";
import {composeRelationalApi} from "../src/relational/composition.js";
import {auth,testKeys} from "./verification-fixtures.js";
test("runtime cannot publish, mutate provenance, disable triggers, or forge publication capability",async t=>{
 const d=await published(t),c=await d.db.connect({poolWaitMs:0,auditMs:0,writeMs:0,commitMs:0,totalMs:0,disposition:"aborted"});
 try{
  await assert.rejects(c.query("SELECT finance.publish_migration($1,$2,$3)",[d.run.id,d.run.token,d.run.sourceDigest]));
  await assert.rejects(c.query("UPDATE finance.migration_stage SET state='published'"));
  await assert.rejects(c.query("ALTER TABLE finance.commands DISABLE TRIGGER ALL"));
 }finally{c.release();}
 assert.throws(()=>composeRelationalApi(d.db,auth,{getPurchase:async()=>{throw new Error();}},testKeys(),async()=>{},{kind:"published-rehearsal"}));
 const before=await moneySnapshot(d);
 await d.policy.change(await d.current(),{kind:"policy-mode",mode:"v1",requestId:opaque()});
 assert.equal((await d.api(apiRequest("/v1/paid-wallet"))).status,503);assert.deepEqual(await moneySnapshot(d),before);
});
test("complete unsupported historical reservations are retained in quarantine and cannot become fresh commands",async t=>{
 const s=await frozenSource(t),batch=s.db.batch();
 for(let n=0;n<52;n++)batch.create(s.db.doc("historicalReservations/"+String(n)),{uid:s.owner.uid,state:"reserved",token:"synthetic-private-"+n,payload:{n},audit:null,result:null});
 await batch.commit();
 const proof=await captureFrozenSource(s.db,s.owner,deployment,s.enrollment),d=await target(t),c=await d.issuer.connect();
 const run=await stageMigration(c,d.config,proof,opaque());assert.equal(run.state,"quarantined");
 await assert.rejects(publishMigration(c,d.config,proof,run));c.release();
 const raw=(await d.issuer.query("SELECT source FROM finance.migration_stage")).rows[0].source;
 assert.equal(raw.records.filter((r:{path:string})=>r.path.startsWith("historicalReservations/")).length,52);
 assert.equal((await d.admin.query("SELECT count(*)::int n FROM finance.commands")).rows[0].n,0);
 assert.equal((await s.db.collection("historicalReservations").get()).size,52);
});
test("foreign cluster identity and forged source never stage data or activate an account",async t=>{
 const d=await target(t),s=await frozenSource(t),c=await d.issuer.connect();
 await assert.rejects(stageMigration(c,{...d.config,identity:opaque()},s.proof,opaque()));
 await assert.rejects(stageMigration(c,d.config,{kind:"frozen-migration-source"},opaque()));c.release();
 assert.equal((await d.admin.query("SELECT count(*)::int n FROM finance.accounts")).rows[0].n,0);
});
test("complete but financially corrupt source retains raw fractional evidence in quarantine",async t=>{
 const s=await frozenSource(t);await s.db.doc("wallets/owner-a").update({paidBalance:1.5});
 const proof=await captureFrozenSource(s.db,s.owner,deployment,s.enrollment),d=await target(t),c=await d.issuer.connect();
 const run=await stageMigration(c,d.config,proof,opaque());c.release();assert.equal(run.state,"quarantined");
 const row=(await d.issuer.query("SELECT source,image FROM finance.migration_stage")).rows[0];
 assert.equal(row.source.audited,false);assert.equal(row.image,null);
 assert.equal((await d.admin.query("SELECT count(*)::int n FROM finance.accounts")).rows[0].n,0);
});
test("pending provider attempts cannot acquire target ownership merely because a lease is absent",async t=>{
 const s=await frozenSource(t),outbox=(await s.db.collection("consumptionOutbox").get()).docs[0]!;
 await outbox.ref.update({attempts:1});
 const proof=await captureFrozenSource(s.db,s.owner,deployment,s.enrollment),d=await target(t),c=await d.issuer.connect();
 const run=await stageMigration(c,d.config,proof,opaque());c.release();assert.equal(run.state,"quarantined");
 assert.equal((await d.admin.query("SELECT count(*)::int n FROM finance.outboxes")).rows[0].n,0);
 assert.equal((await outbox.ref.get()).get("attempts"),1);
});
