import {test} from "node:test";
import assert from "node:assert/strict";
import type {PoolClient} from "pg";
import {frozenSource,target,moneySnapshot,opaque} from "./relational_migration_fixtures.js";
import {stageMigration,publishMigration} from "../src/relational/migration_staging.js";
import {rehearsePublication} from "../src/relational/migration_rehearsal.js";
function failCommit(c:PoolClient,after:boolean):PoolClient{
 return new Proxy(c,{get(target,key){
  if(key!=="query"){const v=Reflect.get(target,key);return typeof v==="function"?v.bind(target):v;}
  return async(...args:Parameters<PoolClient["query"]>)=>{
   const value=args[0] as unknown as {text?:string};if(value.text==="COMMIT"){
    if(after)await c.query(...args);throw new Error("simulated-ACK-loss");
   }return c.query(...args);
  };
 }});
}
test("publication ACK loss retains complete target and reconciles same run without duplicate rows",async t=>{
 const s=await frozenSource(t,2,true),d=await target(t),c=await d.issuer.connect();
 const run=await stageMigration(c,d.config,s.proof,opaque());
 await assert.rejects(publishMigration(failCommit(c,true),d.config,s.proof,run));c.release(true);
 assert.equal((await d.issuer.query("SELECT state FROM finance.migration_stage")).rows[0].state,"published");
 const before=await moneySnapshot(d),fresh=await d.issuer.connect();
 const r=await rehearsePublication(fresh,d.config,s.proof,run);fresh.release();assert("publication" in r);
 assert.deepEqual(await moneySnapshot(d),before);
});
test("connection loss before COMMIT exposes no partial target and resumes same staged run",async t=>{
 const s=await frozenSource(t),d=await target(t),c=await d.issuer.connect();const run=await stageMigration(c,d.config,s.proof,opaque());
 await assert.rejects(publishMigration(failCommit(c,false),d.config,s.proof,run));c.release(true);
 assert.equal((await d.admin.query("SELECT count(*)::int n FROM finance.accounts")).rows[0].n,0);
 assert.equal((await d.issuer.query("SELECT state FROM finance.migration_stage")).rows[0].state,"staged");
 const fresh=await d.issuer.connect();assert.equal(await publishMigration(fresh,d.config,s.proof,run),"published");fresh.release();
});
test("same staged run is immutable; changed body/token cannot be treated as a retry",async t=>{
 const s=await frozenSource(t),d=await target(t),c=await d.issuer.connect();const run=await stageMigration(c,d.config,s.proof,opaque());
 await assert.rejects(stageMigration(c,d.config,s.proof,opaque()));
 assert.equal((await d.issuer.query("SELECT count(*)::int n FROM finance.migration_stage")).rows[0].n,1);
 assert.equal(await publishMigration(c,d.config,s.proof,run),"published");c.release();
});
test("staging ACK loss resumes only with the preselected same token and complete source proof",async t=>{
 const s=await frozenSource(t),d=await target(t),c=await d.issuer.connect(),token=opaque();
 await assert.rejects(stageMigration(failCommit(c,true),d.config,s.proof,token));c.release(true);
 const fresh=await d.issuer.connect();const run=await stageMigration(fresh,d.config,s.proof,token);
 assert.equal(run.state,"staged");assert.equal(await publishMigration(fresh,d.config,s.proof,run),"published");fresh.release();
 assert.equal((await d.issuer.query("SELECT count(*)::int n FROM finance.migration_stage")).rows[0].n,1);
});
