import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { Pool } from "pg";
import type { PoolConfig, PoolClient } from "pg";
import { LocalRemoveAdsSession } from "../src/remove_ads/session.js";
import { adsProvider, token } from "./remove_ads_fixtures.js";
import type { adsFixture } from "./remove_ads_fixtures.js";
import { ANDROID_PACKAGE } from "../src/catalog.js";
import { purchaseIdentity } from "../src/purchase_identity.js";
import { prepareLocalRemoveAds } from "../src/remove_ads/preparation.js";
import { lostCommitFactory } from "./local_identity_faults.js";
import { principal,request } from "./identity_contract_fixtures.js";
import { register } from "./local_identity_fixtures.js";

/** Commit really reaches PostgreSQL before its synthetic reply is lost. Never a rollback simulation. */
function lostCommit(operation: string, trace: string[]): (config: PoolConfig) => Pool {
  let armed = false, dropped = false;
  return config => {
    const pool = new Pool(config);
    return new Proxy(pool,{ get(target,key) {
      if (key !== "connect") { const v = Reflect.get(target,key); return typeof v === "function" ? v.bind(target) : v; }
      return async () => wrap(await target.connect());
    } });
  };
  function wrap(client: PoolClient): PoolClient {
    return new Proxy(client,{ get(target,key) {
      if (key === "query") return async (...args: unknown[]) => {
        const q = args[0] as string | { text: string; values?: unknown[] },text = typeof q === "string" ? q : q.text;
        const values = (typeof q === "string" ? args[1] : q.values) as unknown[] | undefined;
        if (text.includes("remove_ads.api") && values?.[2] === operation) armed = true;
        const result = await Reflect.apply(target.query,target,args);
        if (text === "COMMIT" && armed && !dropped) { dropped = true; throw new Error("synthetic commit reply loss"); }
        return result;
      };
      if (key === "release") return (broken?: boolean) => { trace.push(String(broken)); target.release(broken); };
      const value = Reflect.get(target,key); return typeof value === "function" ? value.bind(target) : value;
    } });
  }
}

export async function adsFaultCases(t: TestContext, f: Awaited<ReturnType<typeof adsFixture>>) {
  await t.test("enrollment COMMIT UNKNOWN cannot issue a Remove Ads session",async () => {
    await register(f,"ads-enrollment-unknown",900);
    const p = await principal("anonymous","ads-enrollment-unknown"), trace: string[] = [];
    await assert.rejects(prepareLocalRemoveAds(p,request(900),f.journal,f.makeDatabase("enroller",lostCommitFactory(trace))));
    const session = await prepareLocalRemoveAds(p,request(900),f.journal,f.enroller); t.after(() => session.close());
    assert.equal((await adsProvider(session).service.snapshot()).status,"unknown");
  });
  await t.test("grant COMMIT UNKNOWN retains one durable source and no premature acknowledge",async () => {
    const actor = await f.open("ads-commit-unknown"), trace: string[] = [];
    const session = new LocalRemoveAdsSession(f.journal.config,actor.principal,actor.owner,lostCommit("grant",trace));
    t.after(() => session.close()); const a = adsProvider(session),i = await a.offer(),tok = token();
    await assert.rejects(a.service.verify(i.id,tok)); assert.ok(trace.includes("true")); assert.equal(a.state.posts,0);
    assert.equal((await a.service.restore(tok)).status,"active"); assert.equal((await a.service.snapshot()).version,1);
    assert.equal(await a.worker.acknowledge(purchaseIdentity(ANDROID_PACKAGE,tok)),"done");
  });
  await t.test("claim COMMIT UNKNOWN dispatches no POST until exact durable claim can be recovered",async () => {
    const actor = await f.open("ads-claim-unknown"),trace: string[] = [];
    const session = new LocalRemoveAdsSession(f.journal.config,actor.principal,actor.owner,lostCommit("claim",trace));
    t.after(() => session.close()); const a = adsProvider(session),i = await a.offer(),tok = token(),id = purchaseIdentity(ANDROID_PACKAGE,tok);
    await a.service.verify(i.id,tok); await assert.rejects(a.worker.acknowledge(id));
    assert.equal(a.state.posts,0); assert.equal(await a.worker.acknowledge(id),"idle");
    await f.admin.query("UPDATE remove_ads.sources SET lease_until=0 WHERE id=$1",[id]);
    assert.equal(await a.worker.acknowledge(id),"done"); assert.equal(a.state.posts,1);
  });
  await t.test("concurrent identical deliveries settle to one source without implicit retries",async () => {
    const actor = await f.open("ads-concurrent"),a = adsProvider(actor.session),i = await a.offer(),tok = token();
    const replies = await Promise.allSettled([a.service.verify(i.id,tok),a.service.verify(i.id,tok)]);
    assert.ok(replies.some(r => r.status === "fulfilled"));
    assert.equal((await a.service.restore(tok)).status,"active");
    assert.equal((await f.admin.query("SELECT count(*) n FROM remove_ads.sources WHERE uid=$1",[actor.session.uid])).rows[0].n,"1");
    assert.equal((await a.service.snapshot()).version,1);
  });
  await deadlineAndCorruption(t,f);
}

async function deadlineAndCorruption(t: TestContext,f: Awaited<ReturnType<typeof adsFixture>>) {
  await t.test("expired acknowledge job enters operational review without consuming or regranting",async () => {
    const actor = await f.open("ads-expired"),a = adsProvider(actor.session),i = await a.offer(),tok = token(),id = purchaseIdentity(ANDROID_PACKAGE,tok);
    await a.service.verify(i.id,tok);
    await f.admin.query("UPDATE remove_ads.sources SET completed=completed-200000,deadline=deadline-200000 WHERE id=$1",[id]);
    assert.equal(await a.worker.acknowledge(id),"idle"); assert.equal(a.state.posts,0);
    assert.equal((await f.admin.query("SELECT acknowledgement FROM remove_ads.sources WHERE id=$1",[id])).rows[0].acknowledgement,"review");
  });
  await t.test("token envelope loss never falls back to a client token or alternate owner",async () => {
    const actor = await f.open("ads-envelope-loss"),a = adsProvider(actor.session),i = await a.offer(),tok = token(),id = purchaseIdentity(ANDROID_PACKAGE,tok);
    await a.service.verify(i.id,tok); await f.admin.query("UPDATE remove_ads.sources SET envelope='{}' WHERE id=$1",[id]);
    assert.equal(await a.worker.acknowledge(id),"retry"); assert.equal(a.state.posts,0);
  });
}
