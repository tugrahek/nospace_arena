import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { Pool } from "pg";
import type { PoolClient, PoolConfig } from "pg";
import { guestFixture, provider, opaque, principal, id, LocalFinancialSession } from "./local_guest_purchase_fixtures.js";
import type { KeyWrapper } from "../src/token_store.js";
import { enrollLocalIdentity } from "../src/identity/local/enrollment.js";
import { recoverLocalCommand } from "../src/identity/local/recovery_flow.js";
import { prepareLocalPurchase } from "../src/identity/local/purchase_flow.js";
import { lostCommitFactory } from "./local_identity_faults.js";
import { metrics, transaction } from "../src/relational/connection.js";
import { purchaseIdentity } from "../src/purchase_identity.js";

/** Real PostgreSQL COMMIT first, then a synthetic acknowledgement loss, exactly once. */
function dropCommit(fragment: string, trace: string[]): (o: PoolConfig) => Pool {
  let armed = false, dropped = false;
  return o => {
    const pool = new Pool(o);
    return new Proxy(pool,{ get(target,key) {
      if (key !== "connect") { const v = Reflect.get(target,key); return typeof v === "function" ? v.bind(target) : v; }
      return async () => faultClient(await target.connect(),fragment,trace,() => armed,() => { armed=true; },() => dropped,() => { dropped=true; });
    } });
  };
}
function faultClient(c: PoolClient,fragment: string,trace: string[],armed: () => boolean,arm: () => void,dropped: () => boolean,drop: () => void): PoolClient {
  return new Proxy(c,{ get(target,key) {
    if (key === "query") return async (...args: unknown[]) => {
      const q = args[0] as string | { text: string }, text = typeof q === "string" ? q : q.text;
      trace.push(text); if (text.includes(fragment)) arm();
      const result = await Reflect.apply(target.query,target,args);
      if (text === "COMMIT" && armed() && !dropped()) { drop(); throw Object.assign(new Error("synthetic-ack-loss"),{ code:"ECONNRESET" }); }
      return result;
    };
    if (key === "release") return (broken?: boolean) => { trace.push("release:"+broken); target.release(broken); };
    const v = Reflect.get(target,key); return typeof v === "function" ? v.bind(target) : v;
  } });
}

export async function guestFaults(t: TestContext,f: Awaited<ReturnType<typeof guestFixture>>,keys: KeyWrapper): Promise<void> {
  await t.test("request mutation across preparation await cannot change enrollment identity",async () => {
    await f.register("snapshot-request",2900); const p = await principal("anonymous","snapshot-request");
    const input = { requestId:id(1),reason:"purchase_preparation" as const };
    const pending = prepareLocalPurchase(p,input,f.journal,f.enroller); input.requestId = id(99);
    const s = await pending; t.after(() => s.close()); assert.equal(s.actor.uid,p.uid);
    const rows = await f.admin.query("SELECT request_id FROM identity_local.requests WHERE uid=$1",[p.uid]);
    assert.deepEqual(rows.rows,[{ request_id:id(1) }]);
  });
  await t.test("enrollment UNKNOWN cannot issue checkout authority; same request reconciles one wallet",async () => {
    await f.register("enroll-flow-unknown",3000); const p = await principal("anonymous","enroll-flow-unknown"), trace: string[] = [];
    await assert.rejects(prepareLocalPurchase(p,{ requestId:id(1),reason:"purchase_preparation" },f.journal,f.makeDatabase("enroller",lostCommitFactory(trace))),/outcome-unknown/u);
    const s = await f.open(p.uid); assert.equal((await provider(s,keys).offer()).uid,p.uid);
    assert.equal((await f.admin.query("SELECT count(*)::text n FROM finance.accounts WHERE uid=$1",[p.uid])).rows[0].n,"1");
  });
  for (const fragment of ["finance.reserve(","finance.apply_credit("]) await t.test("UNKNOWN after "+fragment+" preserves original command and explicit recovery",async () => {
    const uid = fragment.includes("reserve") ? "reservation-unknown" : "credit-unknown";
    await f.register(uid,fragment.includes("reserve") ? 3100 : 3200); const normal = await f.open(uid), base = provider(normal,keys), intent = await base.offer();
    const p = await principal("anonymous",uid), owner = await enrollLocalIdentity(p,id(1),f.enroller), trace: string[] = [];
    const fault = new LocalFinancialSession(f.journal.config,p,owner,dropCommit(fragment,trace)); t.after(() => fault.close());
    const q = provider(fault,keys); q.state.raw = base.state.raw; const token = opaque(), pid = purchaseIdentity("com.tugrahek.nospace",token);
    await assert.rejects(q.flow.deliver(intent.id,token),/spending-unavailable/u); assert.equal(q.state.posts,0);
    assert.equal(trace.filter(s => s.includes(fragment)).length,1); assert.ok(trace.includes("release:true"));
    const command = (await f.admin.query("SELECT uid,kind,id,token,state FROM finance.commands WHERE uid=$1 AND id=$2",[uid,pid])).rows[0];
    if (fragment.includes("reserve")) { assert.equal(command.state,"reserved"); await assert.rejects(base.flow.deliver(intent.id,token)); }
    assert.equal((await recoverLocalCommand(normal,{ uid,kind:"credit",id:pid,token:command.token })).result,fragment.includes("reserve") ? "aborted" : "complete");
    const replay = await base.flow.deliver(intent.id,token); assert.equal(replay.credit?.result.balanceAfter,500);
    assert.equal((await f.admin.query("SELECT count(*)::text n FROM finance.ledger WHERE uid=$1",[uid])).rows[0].n,"1");
  });
  await stateCases(t,f,keys); await permissionCases(t,f);
}

async function stateCases(t: TestContext,f: Awaited<ReturnType<typeof guestFixture>>,keys: KeyWrapper) {
  for (const state of ["PENDING","CANCELLED"]) await t.test("provider "+state+" creates no credit or consume",async () => {
    const uid = "provider-"+state; await f.register(uid,state === "PENDING" ? 3300 : 3400);
    const s = await f.open(uid), q = provider(s,keys), i = await q.offer(); q.state.raw.purchaseStateContext = { purchaseState:state };
    assert.equal((await q.flow.deliver(i.id,opaque())).outcome,state.toLowerCase()); assert.equal(q.state.posts,0);
    assert.equal((await f.admin.query("SELECT count(*)::text n FROM finance.purchases WHERE uid=$1",[uid])).rows[0].n,"0");
  });
  await t.test("transient provider interruption preserves exact checkout for explicit retry",async () => {
    await f.register("provider-interrupt",3500); const s = await f.open("provider-interrupt"), q = provider(s,keys), i = await q.offer(), token = opaque();
    q.state.transient = true; await assert.rejects(q.flow.deliver(i.id,token)); q.state.transient = false;
    assert.equal((await q.flow.deliver(i.id,token)).credit?.result.balanceAfter,500); assert.equal(q.state.posts,0);
  });
}

async function permissionCases(t: TestContext,f: Awaited<ReturnType<typeof guestFixture>>) {
  await t.test("runtime cannot enroll/register/rewrite journal or manufacture refund proof",async () => {
    const pool = f.pool("p3_purchase_app");
    for (const sql of ["SELECT finance.enroll('x',repeat('0',64)::finance.opaque)","DELETE FROM identity_local.requests",
      "UPDATE finance.accounts SET balance=1","SELECT identity_local.register_ownership('x',repeat('0',64)::finance.opaque,repeat('1',64)::finance.opaque,repeat('2',64)::finance.opaque,repeat('3',64)::finance.opaque,'new_guest')",
      "SELECT finance.authorize_refund('x',repeat('0',64)::finance.opaque,repeat('1',64)::finance.opaque,repeat('2',64)::finance.opaque)"])
      await assert.rejects(pool.query(sql),e => (e as { code: string }).code === "42501");
  });
  await t.test("runtime permission drift is rejected before financial execution",async () => {
    const s = await f.open("guest-success"); await f.admin.query("GRANT UPDATE(balance) ON finance.accounts TO p3_purchase_app");
    try { await assert.rejects(transaction(s,metrics(),c => c.query("SELECT 1")),/spending-unavailable/u); }
    finally { await f.admin.query("REVOKE UPDATE(balance) ON finance.accounts FROM p3_purchase_app"); }
    assert.equal((await transaction(s,metrics(),c => c.query("SELECT 1 n"))).rows[0].n,1);
  });
}
