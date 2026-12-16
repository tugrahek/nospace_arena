import {test,after} from "node:test";
import assert from "node:assert/strict";
import {fixture,db,admin,opaque,close,lifecyclePurchase,lifecycleKeys} from "./relational_fixtures.js";
import {RelationalPurchases} from "../src/relational/binding.js";
import {PlayClient} from "../src/play_client.js";
import {metrics,transaction} from "../src/relational/connection.js";
after(close);
test('binding and exact intent remain stable and distinct without cross-UID adoption',async()=>{
 const f=await fixture(0);const g=await fixture(0);const play=new PlayClient({async request(){throw new Error('no provider call');}});
 const service=new RelationalPurchases(db,play,lifecycleKeys());
 const b=await service.binding(f.principal);assert.equal(await service.binding(f.principal),b);assert.notEqual(await service.binding(g.principal),b);
 const a=await service.intent(f.principal,'coins_500');const c=await service.intent(f.principal,'coins_500');assert.notEqual(a.id,c.id);assert.equal(a.binding,c.binding);
 await assert.rejects(service.verifyAndCredit(g.principal,a.id,opaque()));
});
test('verified exact intent persists only authenticated encrypted token and credits once',async()=>{
 const s=await lifecyclePurchase();const before=(await admin.query("SELECT balance::text,wallet_version::text FROM finance.accounts WHERE uid=$1",[s.f.uid])).rows[0];
 assert.equal((await s.service.verifyAndCredit(s.f.principal,s.intent.id,s.token)).outcome,'already_credited');
 assert.deepEqual((await admin.query("SELECT balance::text,wallet_version::text FROM finance.accounts WHERE uid=$1",[s.f.uid])).rows[0],before);
 const row=(await admin.query("SELECT envelope,intent_id FROM finance.protected_tokens WHERE id=$1",[s.id])).rows[0];
 assert.equal(row.intent_id,s.intent.id);assert.ok(!JSON.stringify(row).includes(s.token));
 await assert.rejects(transaction(db,metrics(),c=>c.query("DELETE FROM finance.protected_tokens WHERE id=$1",[s.id])));
});
test('provider profile mismatch, token loss and key loss grant no replacement credit',async()=>{
 const s=await lifecyclePurchase();const before=(await admin.query("SELECT wallet_version::text FROM finance.accounts WHERE uid=$1",[s.f.uid])).rows[0];
 s.raw.obfuscatedExternalProfileId=opaque();await assert.rejects(s.service.verifyAndCredit(s.f.principal,s.intent.id,s.token));
 s.raw.obfuscatedExternalProfileId=s.intent.id;
 const lost=new RelationalPurchases(db,s.play,lifecycleKeys());await assert.rejects(lost.verifyAndCredit(s.f.principal,s.intent.id,s.token));
 await admin.query("DELETE FROM finance.protected_tokens WHERE id=$1",[s.id]);await assert.rejects(s.service.verifyAndCredit(s.f.principal,s.intent.id,s.token));
 assert.deepEqual((await admin.query("SELECT wallet_version::text FROM finance.accounts WHERE uid=$1",[s.f.uid])).rows[0],before);
});
