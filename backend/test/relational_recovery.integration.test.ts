import {test,after} from "node:test";
import assert from "node:assert/strict";
import {fixture,admin,db,close,commitProxy,config,opaque} from "./relational_fixtures.js";
import {reserve,execute} from "../src/relational/repository.js";
import {recover} from "../src/relational/recovery.js";
import {metrics,transaction,FinancialDatabase} from "../src/relational/connection.js";
import {spendIdentity} from "../src/spending_contracts.js";
import {spend,lookup} from "../src/relational/spend.js";
after(close);
test('recovery atomically revokes an old executor before permitting an explicit same-id invocation',async()=>{
 const f=await fixture();const m=metrics();const id=spendIdentity(f.uid,f.request.requestId);const r=await reserve(db,m,f.uid,'spend',id,f.request);
 const recovered=await recover(db,r.command);assert.equal(recovered.result,'aborted');
 assert.ok(recovered.metrics.totalMs>0&&recovered.metrics.writeMs>0&&recovered.metrics.totalMs>=recovered.metrics.writeMs);
 await assert.rejects(execute(db,metrics(),r.command,c=>c.query("SELECT finance.complete_audit($1,$2,$3)",[f.uid,id,r.command.token])));
 assert.equal((await lookup(db,f.principal,f.request.requestId)).status,'absent');
 assert.equal((await spend(db,f.principal,f.request)).result.historicalOutcome.outcome,'purchased');
 assert.equal((await recover(db,r.command)).result,'complete');
 assert.equal((await admin.query("SELECT count(*)::int n FROM finance.receipts WHERE uid=$1",[f.uid])).rows[0].n,1);
});
test('an executing transaction excludes recovery; receipt absence never authorizes a racing release',async()=>{
 const f=await fixture();const id=spendIdentity(f.uid,f.request.requestId);const r=await reserve(db,metrics(),f.uid,'spend',id,f.request);
 const c=await db.connect(metrics());try{
  await c.query('BEGIN ISOLATION LEVEL SERIALIZABLE');await c.query("SELECT finance.lock_command($1,$2,$3,$4)",[f.uid,'spend',id,r.command.token]);
  await assert.rejects(recover(db,r.command),{disposition:'aborted',reason:'serialization'});
  assert.equal((await lookup(db,f.principal,f.request.requestId)).status,'uncertain');
 }finally{await c.query('ROLLBACK');c.release();}
 assert.equal((await recover(db,r.command)).result,'aborted');
});
test('commands without lifecycle birth evidence cannot be recovered or inferred aborted',async()=>{
 const f=await fixture();const id=spendIdentity(f.uid,f.request.requestId);const r=await reserve(db,metrics(),f.uid,'spend',id,f.request);
 // Synthetic historical analogue only. Sealed historical databases are never connected by these tests.
 await admin.query("DELETE FROM finance.command_births WHERE uid=$1 AND id=$2",[f.uid,id]);
 await assert.rejects(recover(db,r.command));
 assert.equal((await lookup(db,f.principal,f.request.requestId)).status,'uncertain');
 assert.equal((await admin.query("SELECT token FROM finance.commands WHERE uid=$1 AND id=$2",[f.uid,id])).rows[0].token,r.command.token);
});
test('uncertain commit is reconciled without executing a second debit',async()=>{
 const f=await fixture();const proxy=await commitProxy(2);const isolated=new FinancialDatabase({...config,port:proxy.port});
 try{await assert.rejects(spend(isolated,f.principal,f.request),{disposition:'uncertain'});}finally{await isolated.close();await proxy.close();}
 assert.equal((await lookup(db,f.principal,f.request.requestId)).status,'committed');
 const again=await spend(db,f.principal,f.request);assert.equal(again.result.historicalOutcome.debit,1000);
 assert.equal((await admin.query("SELECT count(*)::int n FROM finance.ledger WHERE uid=$1 AND kind='unlock_debit'",[f.uid])).rows[0].n,1);
});
test('same-wallet explicit reconciliation progresses without retry loops or cross-wallet serialization',async()=>{
 const other=await fixture();const f=await fixture();const id=spendIdentity(f.uid,f.request.requestId);const r=await reserve(db,metrics(),f.uid,'spend',id,f.request);
 await assert.rejects(spend(db,f.principal,f.request),{disposition:'uncertain'});await recover(db,r.command);
 const results=await Promise.all([spend(db,f.principal,f.request),spend(db,other.principal,{...other.request,catalogVersion:f.request.catalogVersion})]);
 assert.equal(results.length,2);assert.ok(results.every(v=>v.result.historicalOutcome.outcome==='purchased'));
 await transaction(db,metrics(),c=>c.query("SELECT finance.audit_projection($1)",[f.uid]),true);
});
test('runtime writer functions reject a READ COMMITTED bypass before creating any reservation',async()=>{
 const f=await fixture();const id=spendIdentity(f.uid,f.request.requestId);const c=await db.connect(metrics());
 try{
  await c.query('BEGIN ISOLATION LEVEL READ COMMITTED');
  await assert.rejects(c.query("SELECT finance.reserve($1,'spend',$2,$3,$4)",[f.uid,id,JSON.stringify(f.request),opaque()]),{message:'serializable-required'});
 }finally{await c.query('ROLLBACK');c.release();}
 assert.equal((await admin.query("SELECT count(*)::int n FROM finance.commands WHERE uid=$1 AND kind='spend'",[f.uid])).rows[0].n,0);
});
test('lost recovery COMMIT ACK retains fencing and reconciles the durable event without re-execution',async()=>{
 const f=await fixture();const id=spendIdentity(f.uid,f.request.requestId);const r=await reserve(db,metrics(),f.uid,'spend',id,f.request);
 const proxy=await commitProxy(1);const isolated=new FinancialDatabase({...config,port:proxy.port});
 try{await assert.rejects(recover(isolated,r.command),{disposition:'uncertain'});}finally{await isolated.close();await proxy.close();}
 await assert.rejects(execute(db,metrics(),r.command,c=>c.query("SELECT finance.complete_audit($1,$2,$3)",[f.uid,id,r.command.token])));
 assert.equal((await recover(db,r.command)).result,'aborted');
 assert.equal((await admin.query("SELECT count(*)::int n FROM finance.recovery_events WHERE uid=$1 AND id=$2",[f.uid,id])).rows[0].n,1);
 assert.equal((await admin.query("SELECT count(*)::int n FROM finance.receipts WHERE uid=$1",[f.uid])).rows[0].n,0);
});
