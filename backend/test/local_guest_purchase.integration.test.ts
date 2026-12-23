import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import { guestFixture, fixtureKeys, provider, opaque, id, principal, LocalFinancialSession } from "./local_guest_purchase_fixtures.js";
import { consumeLocalPurchase, recoverLocalCommand } from "../src/identity/local/recovery_flow.js";
import { RelationalPurchases } from "../src/relational/binding.js";
import type { WalletPrincipal } from "../src/auth.js";
import { metrics, transaction } from "../src/relational/connection.js";
import { authorizeRefund, refund } from "../src/relational/refund.js";
import { purchaseIdentity } from "../src/purchase_identity.js";
import { guestFaults } from "./local_guest_purchase_faults.js";

test("isolated guest purchase E2E; synthetic Firebase/Play only",{ skip: !process.env.NOSPACE_IDENTITY_LOCAL_FIXTURE },async t => {
  const f = await guestFixture(t), keys = fixtureKeys(f.root+"/"+f.input.phase+"-synthetic-keys.json");
  await f.register("guest-success",1000); const session = await f.open("guest-success"), p = provider(session,keys);
  const intent = await p.offer(), token = opaque(), purchaseId = purchaseIdentity("com.tugrahek.nospace",token);
  await initialCases(t,f,p,intent.id,token,purchaseId);
  await t.test("Google-only public wrapper rejects anonymous and copied local actors",async () => {
    const google = new RelationalPurchases(session,p.play,keys);
    await assert.rejects(google.intent(session.actor as unknown as WalletPrincipal,"coins_500"),/unauthenticated/u);
    await assert.rejects(google.intent(await principal() as unknown as WalletPrincipal,"coins_500"),/unauthenticated/u);
  });
  await t.test("consume reply loss reconciles durable credit without duplicate POST or credit",async () => {
    p.state.beforeConsume = async () => {
      assert.equal((await f.admin.query("SELECT balance::text FROM finance.accounts WHERE uid='guest-success'")).rows[0].balance,"500");
      await f.admin.query("SELECT finance.audit_all('guest-success')");
    };
    p.state.loseConsumeReply = true;
    assert.equal(await consumeLocalPurchase(session,purchaseId,p.play,keys),"consumed");
    assert.equal(p.state.posts,1); assert.equal(await consumeLocalPurchase(session,purchaseId,p.play,keys),"skipped");
    assert.equal(p.state.posts,1);
  });
  await t.test("same UID Google linking retains binding, wallet and original result",async () => {
    const linked = await f.open("guest-success","google.com"), q = provider(linked,keys); q.state.raw = p.state.raw; q.state.consumed = true;
    assert.equal((await q.flow.deliver(intent.id,token)).credit?.result.walletVersion,1);
    assert.equal((await q.flow.checkout("coins_500")).binding,intent.binding);
  });
  await ownershipCases(t,f,keys,intent.id,purchaseId);
  await refundCases(t,f,session,p,keys,intent.id,token,purchaseId);
  await debtCase(t,f,keys);
  await guestFaults(t,f,keys);
  await t.test("restart preparation retains original owner, intent, envelope and unconsumed credit",async () => {
    await f.register("restart-owner",2000); const s = await f.open("restart-owner"), q = provider(s,keys), i = await q.offer(), tok = opaque();
    const result = await q.flow.deliver(i.id,tok); assert.equal(result.credit?.result.balanceAfter,500);
    writeFileSync(f.root+"/"+f.input.phase+"-guest-restart.json",JSON.stringify({ uid:"restart-owner",intentId:i.id,token:tok,raw:q.state.raw,purchaseId:result.credit?.result.purchaseId }));
  });
});

async function debtCase(t: import("node:test").TestContext,f: Awaited<ReturnType<typeof guestFixture>>,keys: import("../src/token_store.js").KeyWrapper) {
  await t.test("unsupported negative history cannot be repaired by guest credit",async () => {
    await f.register("unsupported-debt",1400); const s = await f.open("unsupported-debt"), q = provider(s,keys), i = await q.offer();
    await f.admin.query("UPDATE finance.accounts SET balance=-300 WHERE uid='unsupported-debt'");
    await assert.rejects(q.flow.deliver(i.id,opaque())); assert.equal(q.state.posts,0);
    assert.equal((await f.admin.query("SELECT balance::text FROM finance.accounts WHERE uid='unsupported-debt'")).rows[0].balance,"-300");
    assert.equal((await f.admin.query("SELECT count(*)::text n FROM finance.purchases WHERE uid='unsupported-debt'")).rows[0].n,"0");
  });
}

async function initialCases(t: import("node:test").TestContext,f: Awaited<ReturnType<typeof guestFixture>>,p: ReturnType<typeof provider>,intentId: string,token: string,purchaseId: string) {
  await t.test("lazy enrollment creates one zero wallet; checkout does not credit or consume",async () => {
    assert.equal((await f.admin.query("SELECT balance::text FROM finance.accounts WHERE uid='guest-success'")).rows[0].balance,"0");
    assert.equal((await f.admin.query("SELECT count(*)::text n FROM finance.purchases")).rows[0].n,"0"); assert.equal(p.state.posts,0);
  });
  await t.test("purchase commits credit/ledger/source/outbox before any consume",async () => {
    const result = await p.flow.deliver(intentId,token); assert.equal(result.outcome,"credited");
    assert.equal(result.credit?.result.balanceAfter,500); assert.equal(p.state.posts,0);
    for (const table of ["purchases","sources","outboxes"]) assert.equal((await f.admin.query(`SELECT count(*)::text n FROM finance.${table} WHERE uid='guest-success' AND id=$1`,[purchaseId])).rows[0].n,"1");
    await f.admin.query("SELECT finance.audit_all('guest-success')");
  });
  await t.test("duplicate and concurrent deliveries retain one original credit",async () => {
    const results = await Promise.allSettled([p.flow.deliver(intentId,token),p.flow.deliver(intentId,token)]);
    assert.ok(results.some(r => r.status === "fulfilled"));
    assert.equal((await p.flow.deliver(intentId,token)).credit?.result.walletVersion,1);
    assert.equal((await f.admin.query("SELECT count(*)::text n FROM finance.ledger WHERE uid='guest-success'")).rows[0].n,"1");
  });
}

async function ownershipCases(t: import("node:test").TestContext,f: Awaited<ReturnType<typeof guestFixture>>,keys: import("../src/token_store.js").KeyWrapper,intentId: string,purchaseId: string) {
  await t.test("other UID cannot deliver/consume/recover original owner's records",async () => {
    await f.register("other-owner",1100); const s = await f.open("other-owner"), q = provider(s,keys);
    await assert.rejects(q.flow.deliver(intentId,opaque()),/spending-unavailable/u);
    await assert.rejects(consumeLocalPurchase(s,purchaseId,q.play,keys),/ownership-conflict/u);
    await assert.rejects(recoverLocalCommand(s,{ uid:"guest-success",kind:"credit",id:purchaseId,token:id(1) }),/ownership-conflict/u);
    assert.equal(q.state.posts,0); assert.equal(q.state.gets,0);
  });
  await t.test("revocation during provider await fences credit and retains preparation",async () => {
    await f.register("revoked-await",1200); const s = await f.open("revoked-await"), q = provider(s,keys), i = await q.offer();
    q.state.beforeGet = async () => { await f.registrar.query("SELECT identity_local.block_ownership($1,$2,$3)",["revoked-await",id(1202),id(1299)]); };
    await assert.rejects(q.flow.deliver(i.id,opaque()));
    assert.equal((await f.admin.query("SELECT balance::text FROM finance.accounts WHERE uid='revoked-await'")).rows[0].balance,"0");
    assert.equal((await f.admin.query("SELECT count(*)::text n FROM identity_local.requests WHERE uid='revoked-await'")).rows[0].n,"1");
  });
  await t.test("closed identity session rejects stale callback after provider await",async () => {
    await f.register("stale-session",1300); const s = await f.open("stale-session"), q = provider(s,keys), i = await q.offer();
    q.state.beforeGet = async () => s.close(); await assert.rejects(q.flow.deliver(i.id,opaque())); assert.equal(q.state.posts,0);
    assert.equal((await f.admin.query("SELECT balance::text FROM finance.accounts WHERE uid='stale-session'")).rows[0].balance,"0");
  });
}

async function refundCases(t: import("node:test").TestContext,f: Awaited<ReturnType<typeof guestFixture>>,s: LocalFinancialSession,p: ReturnType<typeof provider>,keys: import("../src/token_store.js").KeyWrapper,intentId: string,token: string,purchaseId: string) {
  await t.test("trusted refund remains idempotent and replay never regrants refunded credit",async () => {
    const issuer = await f.pool("p1_admin").connect();
    try {
      const auth = await authorizeRefund(issuer,{ uid:s.actor.uid,purchaseId,proofDigest:opaque() });
      const a = await refund(s,s.actor.uid,auth); assert.equal(a.result.balanceAfter,0);
      assert.deepEqual((await refund(s,s.actor.uid,auth)).result,a.result);
      assert.equal((await p.flow.deliver(intentId,token)).credit?.result.balanceAfter,500);
      assert.equal((await f.admin.query("SELECT balance::text FROM finance.accounts WHERE uid=$1",[s.actor.uid])).rows[0].balance,"0");
      assert.equal(await consumeLocalPurchase(s,purchaseId,p.play,keys),"skipped");
    } finally { issuer.release(); }
  });
  await t.test("runtime cannot manufacture debt or rewrite the original balance",async () => {
    await assert.rejects(transaction(s,metrics(),c => c.query("UPDATE finance.accounts SET balance=-500 WHERE uid=$1",[s.actor.uid])));
    const next = provider(s,keys), i = await next.offer(); const r = await next.flow.deliver(i.id,opaque());
    assert.equal(r.credit?.result.balanceAfter,500); await f.admin.query("SELECT finance.audit_all($1)",[s.actor.uid]);
  });
}
