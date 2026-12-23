import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import type { Pool } from "pg";
import type { WalletPrincipal } from "../src/auth.js";
import { requireGooglePrincipal } from "../src/auth.js";
import { principal, id, claims } from "./identity_contract_fixtures.js";
import { assertPurchaseActor } from "../src/relational/purchase_authority.js";
import { LocalFinancialSession } from "../src/identity/local/financial_session.js";
import type { LocalPurchaseActor } from "../src/identity/local/financial_session.js";
import { debtOffset } from "../src/relational/lifecycle_contracts.js";
import { FinancialDatabase } from "../src/relational/connection.js";

const config = { host:"127.0.0.1",port:54321,database:"p2_staging_c3local_abcdef",projectId:"demo-nospace-wallet",identity:id(1),purpose:"journal" };
const owner = { uid:"guest-a",requestId:id(1),gameAccountId:id(2),enrollmentId:id(3),ownershipRevision:id(4),outcome:"enrolled" as const };
function fakePool() {
  const pool = Object.assign(new EventEmitter(),{ end:async () => {} }) as unknown as Pool;
  return () => pool;
}

test("local capability is bound to exact issued identity and session; copies are rejected",async () => {
  const p = await principal(), a = new LocalFinancialSession(config,p,owner,fakePool()), b = new LocalFinancialSession(config,p,owner,fakePool());
  assertPurchaseActor(a,a.actor);
  assert.throws(() => assertPurchaseActor(a,{ ...a.actor }),/unauthenticated/u);
  assert.throws(() => assertPurchaseActor(b,a.actor),/unauthenticated/u);
  assert.throws(() => new LocalFinancialSession(config,{ ...p },owner,fakePool()),/unauthenticated/u);
  await a.close(); assert.throws(() => assertPurchaseActor(a,a.actor),/unauthenticated/u); await b.close();
});

test("Google-only verification still rejects anonymous claims; real Google provenance remains usable",async () => {
  await assert.rejects(requireGooglePrincipal("Bearer synthetic",{ verifyIdToken:async () => claims() }),/unauthenticated/u);
  const google = await requireGooglePrincipal("Bearer synthetic",{ verifyIdToken:async () => claims("google.com") });
  const s = new LocalFinancialSession(config,await principal(),owner,fakePool());
  const db = new FinancialDatabase({ host:"127.0.0.1",port:54321,database:"p1_local_authority",projectId:"demo-test",identity:id(1),user:"p1_app" });
  assertPurchaseActor(db,google); assert.throws(() => assertPurchaseActor(db,{ ...google } as WalletPrincipal),/unauthenticated/u);
  assert.throws(() => assertPurchaseActor(s,google),/unauthenticated/u); await db.close(); await s.close();
});

test("production/provider targets and mismatched UID reject before local pool creation",async () => {
  const p = await principal(); let calls = 0; const factory = () => { calls++; throw new Error("unexpected"); };
  for (const change of [{ host:"provider.example" },{ database:"p1_lifecycle_existing" },{ projectId:"production" },{ user:"postgres" }])
    assert.throws(() => new LocalFinancialSession({ ...config,...change },p,owner,factory));
  assert.throws(() => new LocalFinancialSession(config,p,{ ...owner,uid:"other" },factory)); assert.equal(calls,0);
  assert.throws(() => new FinancialDatabase({ host:"127.0.0.1",port:54321,database:config.database,projectId:config.projectId,identity:config.identity,user:"p1_app" }));
});

test("local capability expiry and debt conservation retain existing policies",async t => {
  const p = await principal(), s = new LocalFinancialSession(config,p,owner,fakePool());
  t.mock.timers.enable({ apis:["Date"],now:p.expiresAtMs+1 });
  assert.throws(() => assertPurchaseActor(s,s.actor as LocalPurchaseActor),/unauthenticated/u); await s.close();
  for (const balance of [-1000,-500,-1,0,500]) for (const incoming of [500,1500,4000]) {
    const r = debtOffset(balance,incoming); assert.equal(r.balanceAfter,balance+incoming); assert.equal(r.offset+r.available,incoming);
  }
});
