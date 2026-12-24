import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { ANDROID_PACKAGE } from "../src/catalog.js";
import { purchaseIdentity } from "../src/purchase_identity.js";
import { LocalRemoveAdsSession } from "../src/remove_ads/session.js";
import { LocalRemoveAdsService } from "../src/remove_ads/service.js";
import { LocalRemoveAdsWorker } from "../src/remove_ads/worker.js";
import { adsFixture,adsProvider,token } from "./remove_ads_fixtures.js";
import { adsFaultCases } from "./remove_ads_faults.js";
import { principal } from "./identity_contract_fixtures.js";

type Fixture = Awaited<ReturnType<typeof adsFixture>>;
type Make = () => Promise<Awaited<ReturnType<Fixture["open"]>> & ReturnType<typeof adsProvider>>;

test("local Remove Ads entitlement lifecycle",async t => {
  const f = await adsFixture(t);
  let n = 0;
  const make: Make = async () => {
    const actor = await f.open("ads-owner-"+(++n)); return { ...actor,...adsProvider(actor.session) };
  };
  await cases1(t,f,make);
  await cases2(t,f,make);
  await cases3(t,f,make);
  await cases4(t,f,make);
  await cases5(t,f,make);
  await adsFaultCases(t,f);
});

async function cases1(t: TestContext, f: Fixture, make: Make) {
  await t.test("grant is durable before server acknowledge; replay grants once",async () => {
    const a = await make(), i = await a.offer(), tok = token(), id = purchaseIdentity(ANDROID_PACKAGE,tok);
    assert.deepEqual(await a.service.verify(i.id,tok),{ uid: a.session.uid,status: "active",version: 1 });
    assert.equal(a.state.posts,0); await a.service.verify(i.id,tok);
    assert.equal((await a.service.snapshot()).version,1);
    assert.equal(await a.worker.acknowledge(id),"done"); assert.equal(a.state.posts,1);
    assert.equal(await a.worker.acknowledge(id),"idle");
    const s = (await f.admin.query("SELECT * FROM remove_ads.sources WHERE id=$1",[id])).rows[0];
    assert.equal(s.acknowledgement,"done"); assert.ok(!JSON.stringify(s.envelope).includes(tok));
    assert.equal((await f.admin.query("SELECT count(*) n FROM remove_ads.events WHERE source=$1",[id])).rows[0].n,"2");
  });
  await t.test("acknowledged owned restore and fresh process-local session recover exact entitlement",async () => {
    const a = await make(), i = await a.offer(), tok = token(); await a.service.verify(i.id,tok);
    const id = purchaseIdentity(ANDROID_PACKAGE,tok); await a.worker.acknowledge(id); await a.session.close();
    const session = new LocalRemoveAdsSession(f.journal.config,a.principal,a.owner); t.after(() => session.close());
    const restored = new LocalRemoveAdsService(session,a.play,a.keys);
    assert.equal((await restored.restore(tok)).status,"active"); assert.equal((await restored.snapshot()).version,1);
    assert.equal(a.state.posts,1);
  });
  await t.test("purchase completed before disconnect restores without original client callback",async () => {
    const a = await make(); await a.offer(); a.state.acknowledged = true;
    assert.equal((await a.service.restore(token())).status,"active"); assert.equal(a.state.posts,0);
  });
  await t.test("pending and cancelled purchases never grant or acknowledge",async () => {
    const a = await make(), i = await a.offer(), tok = token();
    for (const state of ["PENDING","CANCELLED"]) {
      a.state.raw = { purchaseStateContext: { purchaseState: state } };
      assert.equal((await a.service.verify(i.id,tok)).status,state.toLowerCase());
    }
    assert.equal((await a.service.snapshot()).status,"unknown"); assert.equal(a.state.posts,0);
  });
}

async function cases2(t: TestContext, f: Fixture, make: Make) {
  await t.test("other owner cannot restore token or use original intent",async () => {
    const a = await make(), b = await make(), i = await a.offer(), tok = token(); await a.service.verify(i.id,tok);
    b.state.raw = structuredClone(a.state.raw);
    await assert.rejects(b.service.restore(tok)); await assert.rejects(b.service.verify(i.id,tok));
    assert.equal((await b.service.snapshot()).status,"unknown");
  });
  await t.test("lost acknowledge reply uses durable retry then GET without second POST",async () => {
    const a = await make(), i = await a.offer(), tok = token(), id = purchaseIdentity(ANDROID_PACKAGE,tok);
    await a.service.verify(i.id,tok); a.state.loseReply = true;
    assert.equal(await a.worker.acknowledge(id),"retry"); assert.equal(a.state.posts,1);
    await f.admin.query("UPDATE remove_ads.sources SET next_attempt=0 WHERE id=$1",[id]);
    assert.equal(await a.worker.acknowledge(id),"done"); assert.equal(a.state.posts,1);
  });
  await t.test("refund revocation is idempotent and historical restore cannot reactivate",async () => {
    const a = await make(), i = await a.offer(), tok = token(); await a.service.verify(i.id,tok);
    a.state.raw.purchaseStateContext = { purchaseState: "CANCELLED" };
    assert.equal((await a.worker.reconcile(tok)).status,"revoked"); await a.worker.reconcile(tok);
    assert.equal((await a.service.snapshot()).version,2);
    await a.offer(); // Save a later intent while old-source replay still uses its original intent.
    a.state.raw.obfuscatedExternalProfileId = i.id;
    a.state.raw.obfuscatedExternalAccountId = i.binding;
    assert.equal((await a.service.restore(tok)).status,"revoked");
  });
  await t.test("old-source notification cannot revoke later repurchase",async () => {
    const a = await make(), i = await a.offer(), first = token(); await a.service.verify(i.id,first);
    a.state.raw.purchaseStateContext = { purchaseState: "CANCELLED" }; await a.worker.reconcile(first);
    const next = await a.offer(), second = token(); await a.service.verify(next.id,second);
    a.state.raw.purchaseStateContext = { purchaseState: "CANCELLED" }; await a.worker.reconcile(first);
    assert.equal((await a.service.snapshot()).status,"active"); assert.equal((await a.service.snapshot()).version,3);
  });
}

async function cases3(t: TestContext, f: Fixture, make: Make) {
  await t.test("voided catch-up handles missed events and checkpoints only complete windows",async () => {
    const a = await make(), i = await a.offer(), tok = token(); await a.service.verify(i.id,tok);
    a.state.voided = [tok,token()]; assert.equal((await a.worker.catchUp()).status,"revoked");
    const checkpoint = await a.session.call<number>("checkpoint"); assert.ok(checkpoint>0);
    a.state.page = "repeating-page"; await assert.rejects(a.worker.catchUp());
    assert.equal(await a.session.call("checkpoint"),checkpoint);
  });
  await t.test("provider outage preserves entitlement and never produces an acknowledge",async () => {
    const a = await make(), i = await a.offer(), tok = token(); await a.service.verify(i.id,tok); a.state.transient = true;
    await assert.rejects(a.service.restore(tok)); await assert.rejects(a.worker.reconcile(tok));
    assert.equal((await a.service.snapshot()).status,"active"); assert.equal(a.state.posts,0);
  });
  await t.test("ownership revocation during provider await fences late delivery",async () => {
    const a = await make(), i = await a.offer();
    a.state.beforeGet = async () => { await f.registrar.query("SELECT identity_local.block_ownership($1,$2,$3)",[a.session.uid,a.owner.ownershipRevision,"f".repeat(64)]); };
    await assert.rejects(a.service.verify(i.id,token()));
    assert.equal((await f.admin.query("SELECT count(*) n FROM remove_ads.sources WHERE uid=$1",[a.session.uid])).rows[0].n,"0");
  });
  await t.test("closed session rejects late callback without changing current owner",async () => {
    const a = await make(), i = await a.offer(); a.state.beforeGet = () => a.session.close();
    await assert.rejects(a.service.verify(i.id,token()));
  });
  await t.test("runtime has no direct writes, financial function access, or role escalation",async () => {
    const runtime = f.pool("p4_ads_app");
    for (const sql of ["SELECT * FROM remove_ads.sources","UPDATE remove_ads.accounts SET version=9",
      "SELECT finance.bind_account('other',repeat('a',64)::finance.opaque)","SET ROLE p4_ads_owner"])
      await assert.rejects(runtime.query(sql));
  });
}

async function cases4(t: TestContext, f: Fixture, make: Make) {
  await t.test("runtime column privilege drift fails admission before entitlement reads",async () => {
    const a = await make(); await f.admin.query("GRANT SELECT(uid) ON remove_ads.accounts TO p4_ads_app");
    await assert.rejects(a.service.snapshot()); await f.admin.query("REVOKE SELECT(uid) ON remove_ads.accounts FROM p4_ads_app");
    assert.equal((await a.service.snapshot()).status,"unknown");
  });
  await t.test("restart worker reuses protected original source rather than client delivery",async () => {
    const a = await make(), i = await a.offer(), tok = token(), id = purchaseIdentity(ANDROID_PACKAGE,tok);
    await a.service.verify(i.id,tok); await a.session.close();
    const session = new LocalRemoveAdsSession(f.journal.config,a.principal,a.owner); t.after(() => session.close());
    assert.equal(await new LocalRemoveAdsWorker(session,a.play,a.keys).acknowledge(id),"done");
  });
  await t.test("same-UID Google linkage retains original entitlement without transferring it",async () => {
    const a = await make(),i = await a.offer(),tok = token(); await a.service.verify(i.id,tok);
    const linked = await principal("google.com",a.session.uid);
    const session = new LocalRemoveAdsSession(f.journal.config,linked,a.owner); t.after(() => session.close());
    const service = new LocalRemoveAdsService(session,a.play,a.keys);
    assert.equal((await service.restore(tok)).status,"active"); assert.equal((await service.snapshot()).version,1);
  });
  await t.test("provider-confirmed cancellation before acknowledge revokes without a POST",async () => {
    const a = await make(),i = await a.offer(),tok = token(); await a.service.verify(i.id,tok);
    a.state.raw.purchaseStateContext = { purchaseState: "CANCELLED" };
    assert.equal(await a.worker.acknowledge(purchaseIdentity(ANDROID_PACKAGE,tok)),"revoked");
    assert.equal(a.state.posts,0); assert.equal((await a.service.snapshot()).status,"revoked");
  });
}

async function cases5(t: TestContext, f: Fixture, make: Make) {
  await t.test("history gaps older than the provider window cannot advance catch-up checkpoint",async () => {
    const a = await make(),i = await a.offer(),tok = token(); await a.service.verify(i.id,tok);
    const old = Date.now()-29*86400000;
    await f.admin.query("UPDATE remove_ads.accounts SET checkpoint=$1 WHERE uid=$2",[old,a.session.uid]);
    await assert.rejects(a.worker.catchUp(),/review-required/u);
    assert.equal(await a.session.call("checkpoint"),old);
    assert.equal((await a.service.snapshot()).status,"active");
  });
}
