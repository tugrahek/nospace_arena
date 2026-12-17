import {test} from "node:test";
import assert from "node:assert/strict";
import {frozenSource,target,published,moneySnapshot,apiRequest} from "./relational_migration_fixtures.js";
import {request} from "./paid_unlock_fixtures.js";
import {registeredWriters} from "./financial_writer_fixtures.js";
import {clearEmulator,deployment} from "./verification-fixtures.js";
import {seedCatalog,seedFunding} from "./paid_unlock_fixtures.js";
import {captureFrozenSource,sourceSnapshot} from "../src/relational/migration_source.js";
import {stageMigration,publishMigration} from "../src/relational/migration_staging.js";
import {digest} from "../src/relational/migration_contracts.js";
import {opaque} from "./relational_migration_fixtures.js";
test("complete empty history publishes explicit zero account without inferred greenfield authority",async t=>{
 const d=await published(t,0);const r=await d.api(apiRequest("/v1/paid-wallet"));
 assert.equal(r.status,200);assert.deepEqual(r.body,{paidBalance:0,version:0,status:"active",updatedAt:null});
 assert.equal((await d.admin.query("SELECT count(*)::int n FROM finance.purchases")).rows[0].n,0);
});
test("complete existing credit/spend history retains all four outcomes and exact FIFO allocation",async t=>{
 await clearEmulator();const s=await registeredWriters();t.after(()=>s.db.terminate());
 await seedCatalog(s.db);await seedFunding(s.db,1);
 for(const r of [request(1),request(2),request(3,"frost"),{...request(4),catalogVersion:999}])await s.service.purchase(s.owner,r);
 await s.policy.change(await s.current(),{kind:"policy-mode",mode:"frozen",requestId:opaque()});
 const proof=await captureFrozenSource(s.db,s.owner,deployment,{policy:"65".padStart(64,"0"),scope:"66".padStart(64,"0")});
 const d=await target(t),c=await d.issuer.connect();const run=await stageMigration(c,d.config,proof,opaque());
 assert.equal(run.state,"staged");await publishMigration(c,d.config,proof,run);c.release();
 const receipts=(await d.admin.query("SELECT outcome FROM finance.receipts ORDER BY request_id")).rows.map(r=>r.outcome);
 assert.deepEqual(receipts,["purchased","already-owned","insufficient-balance","catalog-changed"]);
 const a=(await d.admin.query("SELECT balance::text,wallet_version::text,entitlement_version::text FROM finance.accounts")).rows[0];
 assert.deepEqual(a,{balance:"200",wallet_version:"2",entitlement_version:"1"});
 await d.admin.query("BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY");await d.admin.query("SELECT finance.audit_all('owner-a')");await d.admin.query("ROLLBACK");
 const raw=(await d.issuer.query("SELECT source FROM finance.migration_stage WHERE id=$1",[run.id])).rows[0].source;
 assert.equal(digest(raw),digest(sourceSnapshot(proof)));
});
test("invalid target evidence rolls back every wallet, catalog, partition and publication marker",async t=>{
 const s=await frozenSource(t,2,false,true),d=await target(t),c=await d.issuer.connect();const run=await stageMigration(c,d.config,s.proof,opaque());
 await d.admin.query("UPDATE finance.migration_stage SET image=jsonb_set(image,'{accounts,1,balance}','1') WHERE id=$1",[run.id]);
 await assert.rejects(publishMigration(c,d.config,s.proof,run));c.release();
 assert.equal((await d.admin.query("SELECT count(*)::int n FROM finance.accounts")).rows[0].n,0);
 assert.equal((await d.admin.query("SELECT count(*)::int n FROM finance.catalogs")).rows[0].n,0);
 assert.equal((await d.issuer.query("SELECT state FROM finance.migration_stage")).rows[0].state,"staged");
});
test("a second source image cannot merge into an existing target wallet",async t=>{
 const d=await published(t);const before=await moneySnapshot(d),s=await frozenSource(t,1),c=await d.issuer.connect();
 const run=await stageMigration(c,d.config,s.proof,opaque());await assert.rejects(publishMigration(c,d.config,s.proof,run));c.release();
 assert.deepEqual(await moneySnapshot(d),before);
});
