import {test} from "node:test";
import assert from "node:assert/strict";
import {frozenSource,target,opaque} from "./relational_migration_fixtures.js";
import {createCheckoutIntent,getOrCreateAccountBinding} from "../src/account_binding.js";
import {request,financeSnapshot} from "./paid_unlock_fixtures.js";
import {deployment} from "./verification-fixtures.js";
import {revalidateSource,captureFrozenSource} from "../src/relational/migration_source.js";
import {stageMigration,publishMigration} from "../src/relational/migration_staging.js";
test("actual frozen source writers cannot commit credit, debit, zero-debit receipt, binding or intent",async t=>{
 const s=await frozenSource(t,2,true),before=await financeSnapshot(s.db);
 for(const f of [()=>s.credit(99),()=>s.service.purchase(s.owner,request(91,"halt")),
 ()=>s.service.purchase(s.owner,request(92)),()=>createCheckoutIntent(s.db,s.owner,"coins_500",deployment),
 ()=>getOrCreateAccountBinding(s.db,s.owner,deployment)])await assert.rejects(f());
 assert.deepEqual(await financeSnapshot(s.db),before);await revalidateSource(s.proof);
});
test("missing freeze sentinel and unfreezing invalidate source proof before any target publication",async t=>{
 const s=await frozenSource(t),d=await target(t),c=await d.issuer.connect();const run=await stageMigration(c,d.config,s.proof,opaque());
 await s.policy.change(await s.current(),{kind:"policy-mode",mode:"v1",requestId:opaque()});
 await assert.rejects(publishMigration(c,d.config,s.proof,run));c.release();
 assert.equal((await d.admin.query("SELECT count(*)::int n FROM finance.accounts")).rows[0].n,0);
 await assert.rejects(captureFrozenSource(s.db,s.owner,deployment,s.enrollment));
});
