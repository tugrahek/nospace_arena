import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import type { TestContext } from "node:test";
import { localIdentityFixture, register } from "./local_identity_fixtures.js";
import { principal, request, id } from "./identity_contract_fixtures.js";
import { prepareLocalPurchase, LocalPurchaseFlow } from "../src/identity/local/purchase_flow.js";
import { LocalFinancialSession } from "../src/identity/local/financial_session.js";
import { PlayClient } from "../src/play_client.js";
import type { KeyWrapper } from "../src/token_store.js";

/** Additional grants exist ONLY in this fresh owned test fixture, never a shipped migration. */
export async function guestFixture(t: TestContext, restart = false) {
  const f = await localIdentityFixture(t,restart);
  if (!restart) await fixtureAuthority(f);
  const journal = f.makeDatabase("journal"), enroller = f.makeDatabase("enroller");
  const open = async (uid: string, provider = "anonymous", recovery = false) => {
    const p = await principal(provider,uid);
    const session = await prepareLocalPurchase(p,{ ...request(recovery ? 2 : 1),reason: recovery ? "pending_purchase_recovery" : "purchase_preparation" },journal,enroller);
    t.after(() => session.close()); return session;
  };
  return { ...f,journal,enroller,open,register: (uid: string,n: number) => register(f,uid,n) };
}

async function fixtureAuthority(f: Awaited<ReturnType<typeof localIdentityFixture>>): Promise<void> {
  await f.admin.query(`CREATE ROLE p3_purchase_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOREPLICATION NOBYPASSRLS;
    GRANT p1_runtime TO p3_purchase_app;
    GRANT USAGE ON SCHEMA identity_local TO p3_purchase_app;
    SET ROLE p3_identity_owner;
    CREATE FUNCTION identity_local.purchase_guard(u text,g finance.opaque,e finance.opaque,r finance.opaque,marker finance.opaque,writing boolean)
    RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,identity_local,finance,pg_temp AS $$
    DECLARE o jsonb;
    BEGIN
      PERFORM identity_local.assert_target();
      IF NOT EXISTS(SELECT FROM identity_local.deployment WHERE identity=marker)
      THEN RAISE EXCEPTION 'ownership-unverified'; END IF;
      IF writing THEN PERFORM 1 FROM identity_local.owners WHERE uid=u FOR SHARE; END IF;
      o:=identity_local.read_ownership(u);
      IF (o->>'uid',o->>'gameAccountId',o->>'enrollmentId',o->>'ownershipRevision',o->>'financialState')
        IS DISTINCT FROM (u,g::text,e::text,r::text,'enrolled') THEN RAISE EXCEPTION 'ownership-unverified'; END IF;
    END $$;
    REVOKE ALL ON FUNCTION identity_local.purchase_guard(text,finance.opaque,finance.opaque,finance.opaque,finance.opaque,boolean) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION identity_local.purchase_guard(text,finance.opaque,finance.opaque,finance.opaque,finance.opaque,boolean) TO p3_purchase_app;
    RESET ROLE;
    CREATE ROLE p1_admin LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOREPLICATION NOBYPASSRLS;
    GRANT p1_enroller TO p1_admin;`);
}

/** Durable synthetic test keys only; no production KMS, live credential or plaintext purchase token log. */
export function fixtureKeys(file: string): KeyWrapper {
  const stored: Record<string,string> = existsSync(file) ? JSON.parse(readFileSync(file,"utf8")) : {};
  return { async wrap(key) {
    const name = randomBytes(32); stored[name.toString("hex")] = Buffer.from(key).toString("base64");
    writeFileSync(file,JSON.stringify(stored)); return { wrappedKey: name,keyVersion: "synthetic-local-only" };
  }, async unwrap(wrapped,version) {
    assert.equal(version,"synthetic-local-only"); const value = stored[Buffer.from(wrapped).toString("hex")];
    assert.ok(value); return Buffer.from(value,"base64");
  } };
}

/** Real provider validation and financial writes; the provider transport never opens a socket. */
export function provider(session: LocalFinancialSession, keys: KeyWrapper) {
  const state = { posts: 0, gets: 0, consumed: false, loseConsumeReply: false, transient: false,
    beforeGet: async () => {}, beforeConsume: async () => {}, raw: {} as Record<string,unknown> };
  const play = new PlayClient({ async request(r) {
    if (r.method === "GET") {
      state.gets++; await state.beforeGet(); const raw = structuredClone(state.raw);
      if (state.transient) throw { response: { status: 503 } };
      const item = (raw.productLineItem as { productOfferDetails: Record<string,unknown> }[])[0]!;
      item.productOfferDetails.consumptionState = state.consumed ? "CONSUMPTION_STATE_CONSUMED" : "CONSUMPTION_STATE_YET_TO_BE_CONSUMED";
      return raw;
    }
    await state.beforeConsume(); state.posts++; state.consumed = true;
    if (state.loseConsumeReply) throw { response: { status: 503 } };
    return { status: 204,data: "" };
  } });
  const flow = new LocalPurchaseFlow(session,play,keys);
  const offer = async () => {
    const intent = await flow.checkout("coins_500");
    state.raw = { purchaseStateContext: { purchaseState: "PURCHASED" },testPurchaseContext: { fopType: "TEST" },
      obfuscatedExternalAccountId: intent.binding,obfuscatedExternalProfileId: intent.id,
      acknowledgementState: "ACKNOWLEDGEMENT_STATE_PENDING",purchaseCompletionTime: new Date().toISOString(),
      productLineItem: [{ productId: "coins_500",productOfferDetails: { quantity: 1,refundableQuantity: 1 } }] };
    return intent;
  };
  return { state,play,flow,offer };
}

export const opaque = () => randomBytes(32).toString("hex");
export { id, principal, request, LocalFinancialSession };
