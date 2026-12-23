import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { guestFixture, fixtureKeys, provider } from "./local_guest_purchase_fixtures.js";
import { consumeLocalPurchase } from "../src/identity/local/recovery_flow.js";

test("fresh Node and restarted owned PostgreSQL guest delivery recovery",{ skip: !process.env.NOSPACE_IDENTITY_LOCAL_FIXTURE },async t => {
  const f = await guestFixture(t,true), saved = JSON.parse(readFileSync(f.root+"/"+f.input.phase+"-guest-restart.json","utf8"));
  const keys = fixtureKeys(f.root+"/"+f.input.phase+"-synthetic-keys.json"), s = await f.open(saved.uid,"anonymous",true), q = provider(s,keys);
  q.state.raw = saved.raw;
  await t.test("process restart restores original credit without a new account or request owner",async () => {
    assert.equal((await q.flow.deliver(saved.intentId,saved.token)).credit?.result.walletVersion,1);
    assert.equal((await f.admin.query("SELECT count(*)::text n FROM finance.accounts WHERE uid=$1",[saved.uid])).rows[0].n,"1");
  });
  await t.test("encrypted original pending token can be consumed only after durable credit",async () => {
    q.state.beforeConsume = async () => { await f.admin.query("SELECT finance.audit_all($1)",[saved.uid]); };
    assert.equal(await consumeLocalPurchase(s,saved.purchaseId,q.play,keys),"consumed"); assert.equal(q.state.posts,1);
  });
  await t.test("revoked previous guest journal remains durable and inaccessible after restart",async () => {
    await assert.rejects(f.open("revoked-await"));
    assert.equal((await f.admin.query("SELECT count(*)::text n FROM identity_local.requests WHERE uid='revoked-await'")).rows[0].n,"1");
  });
});
