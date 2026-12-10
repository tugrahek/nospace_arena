import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import type { Firestore } from "firebase-admin/firestore";
import { claimCheckoutIntent, createCheckoutIntent, getOrCreateAccountBinding } from "../src/account_binding.js";
import { createWalletDatabase, VerificationError } from "../src/verification_contracts.js";
import type { WriterPin } from "../src/financial_writer_fence.js";
import { pinWriter, issueWriterEnrollment, installWriterEnrollment } from "../src/financial_writer_fence.js";
import { clearEmulator, deployment, principal } from "./verification-fixtures.js";
import { registeredWriters, writerId, writerState } from "./financial_writer_fixtures.js";
import { measureWriter } from "./financial_writer_metrics.js";
const databases: Firestore[] = [];
beforeEach(clearEmulator);
afterEach(async () => { for (const db of databases.splice(0)) await db.terminate(); });
async function setup(tokens?: string[]) { const s = await registeredWriters(tokens); databases.push(s.db); return s; }
type Setup = Awaited<ReturnType<typeof setup>>;
const bind = (s: Setup, pin?: Readonly<WriterPin>) => getOrCreateAccountBinding(s.db, s.owner, deployment, pin);
const intent = (s: Setup, pin?: Readonly<WriterPin>) => createCheckoutIntent(s.db, s.owner, "coins_500", deployment, pin);
const claim = (s: Setup, id: string, at: Timestamp, pin?: Readonly<WriterPin>, purchase = writerId(333)) =>
  claimCheckoutIntent(s.db, s.owner, id, "coins_500", deployment, purchase, at, pin);
async function state(s: Setup) {
  return [await writerState(s.db), ...await Promise.all(["accountBindings", "bindingOwners", "checkoutIntents"].map(async (g) =>
    (await s.db.collection(g).get()).docs.map((d) => [d.ref.path, d.data(), d.updateTime])))];
}
async function unchanged(s: Setup, action: () => Promise<unknown>) {
  const before = await state(s); await assert.rejects(action()); assert.deepEqual(await state(s), before);
}
async function measured(t: { diagnostic(message: string): void }, s: Setup, name: string,
  action: (pin: Readonly<WriterPin>) => Promise<unknown>, reads: number, writes: number) {
  const pin = await s.pin(); const m = await measureWriter(s.db, () => action(pin));
  assert.equal(m.metrics.calls, reads); assert.equal(m.metrics.writes, writes); assert.equal(m.metrics.attempts, 1);
  t.diagnostic(JSON.stringify({ writer: name, committedWrites: writes, ...m.metrics })); return m.result;
}

test("binding-fence unknown enrollment rejects each writer without effects", async () => {
  const db = createWalletDatabase(deployment); databases.push(db); const p = await principal();
  for (const action of [() => getOrCreateAccountBinding(db, p, deployment),
    () => createCheckoutIntent(db, p, "coins_500", deployment),
    () => claimCheckoutIntent(db, p, writerId(5), "coins_500", deployment, writerId(6), Timestamp.now())]) {
    await assert.rejects(action(), (e: unknown) => e instanceof VerificationError && e.code === "review-required");
  }
  assert.equal((await db.collection("checkoutIntents").get()).size, 0);
  assert.equal((await db.collection("accountBindings").get()).size, 0);
});
for (const field of ["policyControl", "policyRegistration", "policyEnrollment", "scopeControl", "scopeRegistration", "scopeEnrollment"] as const) {
  for (const corrupt of [false, true]) test(`binding-fence ${corrupt ? "corrupt" : "missing"} ${field} closes all three paths`, async () => {
    const s = await setup(); const i = await intent(s); const ref = s.db.doc(s.fence.paths[field]);
    if (corrupt) await ref.update({ mode: "v2" }); else await ref.delete();
    await unchanged(s, () => bind(s)); await unchanged(s, () => intent(s));
    await unchanged(s, () => claim(s, i.intentId, i.createdAt));
  });
}
for (const first of ["binding", "intent"] as const) test(`binding-fence canonical initialization identity via ${first}`, async () => {
  const s = await setup(); const before = await s.current();
  if (first === "binding") await bind(s); else await intent(s);
  const now = await s.current(); assert.equal(now.scope!.control.eligibilityVersion, before.scope!.control.eligibilityVersion + 1);
  const id = createHash("sha256").update(JSON.stringify(["nospace:financial-writer:v1", s.fence.scope, "account-binding", s.owner.uid])).digest("hex");
  const refs = [s.db.doc(`accountBindings/${s.owner.uid}`), s.db.doc(s.fence.paths.scopeControl),
    s.db.doc(s.fence.paths.scopeRegistration), s.db.doc(`${s.fence.paths.scopeControl}/receipts/${id}`)];
  const binding = await refs[0]!.get(); refs.push(s.db.doc(`bindingOwners/${binding.get("binding")}`));
  if (first === "intent") refs.push((await s.db.collection("checkoutIntents").get()).docs[0]!.ref);
  const docs = await s.db.getAll(...refs); assert(docs.every((d) => d.exists && d.updateTime!.isEqual(docs[0]!.updateTime!)));
});
test("binding-fence measured six-read pin and all business transaction budgets", async (t) => {
  const s = await setup(); const pin = await measureWriter(s.db, s.pin);
  assert.equal(pin.metrics.calls, 6); assert.equal(pin.metrics.writes, 0); t.diagnostic(JSON.stringify({ writer: "pin", ...pin.metrics }));
  await measured(t, s, "binding-new", (p) => bind(s, p), 9, 5);
  await measured(t, s, "binding-noop", (p) => bind(s, p), 8, 0);
  const i = await measured(t, s, "intent-existing-binding", (p) => intent(s, p), 9, 4) as Awaited<ReturnType<typeof intent>>;
  await measured(t, s, "claim-new", (p) => claim(s, i.intentId, i.createdAt, p), 11, 4);
  await measured(t, s, "claim-replay", (p) => claim(s, i.intentId, i.createdAt, p), 10, 0);
});
test("binding-fence first binding plus intent measured as one mutation", async (t) => {
  const s = await setup(); await measured(t, s, "binding-first-intent", (p) => intent(s, p), 9, 6);
  assert.equal((await s.current()).scope!.control.eligibilityVersion, 2);
});
for (const target of ["policy", "scope"] as const) test(`binding-fence ${target} frozen permits genuine binding/claim replay only`, async () => {
  const s = await setup(); const i = await intent(s); const open = await intent(s); await claim(s, i.intentId, i.createdAt);
  await s.fence.change(await s.current(), { kind: target === "policy" ? "policy-mode" : "scope-mode", requestId: writerId(80), mode: "frozen" });
  const before = await state(s); assert.equal(await bind(s), i.accountBinding); await claim(s, i.intentId, i.createdAt);
  assert.deepEqual(await state(s), before); await unchanged(s, () => intent(s));
  await unchanged(s, () => claim(s, open.intentId, open.createdAt));
  await unchanged(s, () => claim(s, i.intentId, i.createdAt, undefined, writerId(334)));
});
test("binding-fence frozen rejects first binding and first intent", async () => {
  const s = await setup(); await s.fence.change(await s.current(), { kind: "scope-mode", requestId: writerId(80), mode: "frozen" });
  await unchanged(s, () => bind(s)); await unchanged(s, () => intent(s));
});
test("binding-fence exhausted watermark rejects new issuance while preserving no-op and claim replay", async () => {
  const s = await setup(); const i = await intent(s); const open = await intent(s); await claim(s, i.intentId, i.createdAt);
  const control = { ...(await s.current()).scope!.control, eligibilityVersion: Number.MAX_SAFE_INTEGER };
  const b = s.db.batch(); b.set(s.db.doc(s.fence.paths.scopeControl), control); b.set(s.db.doc(s.fence.paths.scopeRegistration), control); await b.commit();
  const before = await state(s); await bind(s); await claim(s, i.intentId, i.createdAt); assert.deepEqual(await state(s), before);
  await unchanged(s, () => intent(s));
  await unchanged(s, () => claim(s, open.intentId, open.createdAt));
});
test("binding-fence stale, forged, cross-UID and cross-DB pins reject every writer", async () => {
  const s = await setup(["good-a", "good-b"]); const stale = await s.pin(); const i = await intent(s);
  const other = createWalletDatabase(deployment); databases.push(other); installWriterEnrollment(other, issueWriterEnrollment(other, s.owner, deployment, { policy: writerId(101), scope: writerId(102) }));
  for (const p of [stale, await s.pin("owner-b"), await pinWriter(other, s.owner.uid, "test"), { kind: "writer-pin" } as WriterPin]) {
    await unchanged(s, () => bind(s, p)); await unchanged(s, () => intent(s, p)); await unchanged(s, () => claim(s, i.intentId, i.createdAt, p));
  }
  await assert.rejects(pinWriter(s.db, s.owner.uid, "production"));
});
test("binding-fence ABA and restored old control bytes cannot revive retained pins", async () => {
  const s = await setup(); const pin = await s.pin(); const old = await s.current();
  for (const [n, mode] of [[80, "frozen"], [81, "v1"]] as const)
    await s.fence.change(await s.current(), { kind: "scope-mode", requestId: writerId(n), mode });
  await unchanged(s, () => bind(s, pin));
  const batch = s.db.batch(); for (const key of ["scopeControl", "scopeRegistration"] as const) batch.set(s.db.doc(s.fence.paths[key]), old.scope!.control);
  await batch.commit(); await unchanged(s, () => intent(s, pin));
});
for (const path of ["binding", "intent", "claim"] as const) test(`binding-fence ${path} commit abort is durably atomic`, async () => {
  const s = await setup(); const i = path === "claim" ? await intent(s) : undefined; const pin = await s.pin();
  const sentinel = s.db.doc("failureInjection/existing"); await sentinel.create({ unchanged: true }); const run = s.db.runTransaction.bind(s.db);
  let reached = 0; s.db.runTransaction = (body, options) => run(async (tx) => { const value = await body(tx); reached++; tx.create(sentinel, {}); return value; }, options);
  try { await unchanged(s, () => path === "binding" ? bind(s, pin) : path === "intent" ? intent(s, pin) : claim(s, i!.intentId, i!.createdAt, pin)); }
  finally { s.db.runTransaction = run; } assert.equal(reached, 1);
});
test("binding-fence old initialization receipt cannot reconstruct deleted binding and owner", async () => {
  const s = await setup(); const b = await bind(s); await s.db.doc(`accountBindings/${s.owner.uid}`).delete(); await s.db.doc(`bindingOwners/${b}`).delete();
  await unchanged(s, () => bind(s)); await unchanged(s, () => intent(s));
});
test("binding-fence claim receipt cannot repair reverted open business state", async () => {
  const s = await setup(); const i = await intent(s); await claim(s, i.intentId, i.createdAt);
  const { FieldValue } = await import("firebase-admin/firestore");
  await s.db.doc(`checkoutIntents/${i.intentId}`).update({ status: "open", purchaseId: FieldValue.delete() });
  await unchanged(s, () => claim(s, i.intentId, i.createdAt));
});
test("binding-fence historical completion window is retained without a current-time expiry gate", async () => {
  const s = await setup(); const i = await intent(s); const createdAt = Timestamp.fromMillis(Date.now() - 60000);
  const expiresAt = Timestamp.fromMillis(Date.now() - 30000); const completedAt = Timestamp.fromMillis(createdAt.toMillis() + 1000);
  await s.db.doc(`checkoutIntents/${i.intentId}`).update({ createdAt, expiresAt }); await claim(s, i.intentId, completedAt);
  const before = await state(s); await claim(s, i.intentId, completedAt); assert.deepEqual(await state(s), before);
  for (const at of [Timestamp.fromMillis(createdAt.toMillis() - 1), Timestamp.fromMillis(expiresAt.toMillis() + 1)])
    await unchanged(s, () => claim(s, i.intentId, at));
});
test("binding-fence tombstone, cancelled intent and reverse-owner conflict never create effects", async () => {
  const s = await setup(); const i = await intent(s); await s.db.doc(`tokenTombstones/${writerId(333)}`).set({ blocked: true });
  await unchanged(s, () => claim(s, i.intentId, i.createdAt));
  await s.db.doc(`checkoutIntents/${i.intentId}`).update({ status: "cancelled" }); await unchanged(s, () => claim(s, i.intentId, i.createdAt));
  await s.db.doc(`bindingOwners/${i.accountBinding}`).update({ uid: "owner-b" }); await unchanged(s, () => bind(s)); await unchanged(s, () => intent(s));
});
test("binding-fence no new global purchase-to-intent uniqueness semantics", async () => {
  const s = await setup(); const a = await intent(s); const b = await intent(s);
  await claim(s, a.intentId, a.createdAt); await claim(s, b.intentId, b.createdAt);
  assert.equal((await s.db.doc(`checkoutIntents/${a.intentId}`).get()).get("purchaseId"), writerId(333));
  assert.equal((await s.db.doc(`checkoutIntents/${b.intentId}`).get()).get("purchaseId"), writerId(333));
});
test("binding-fence concurrent initialization shared pin commits at most one, with explicit recovery", async () => {
  const s = await setup(); const pin = await s.pin(); const before = await state(s);
  const results = await Promise.allSettled([bind(s, pin), intent(s, pin)]); const successes = results.filter((r) => r.status === "fulfilled").length;
  assert(successes <= 1); if (!successes) assert.deepEqual(await state(s), before);
  const b = await bind(s); assert.equal((await s.db.doc(`accountBindings/${s.owner.uid}`).get()).get("binding"), b);
  assert.equal((await s.current()).scope!.control.eligibilityVersion, 2);
});
test("binding-fence new issuance remains a new mutation; shared-pin conflict has explicit fresh recovery", async () => {
  const s = await setup(); await bind(s); const pin = await s.pin(); const before = await state(s);
  const results = await Promise.allSettled([intent(s, pin), intent(s, pin)]); const successes = results.filter((r) => r.status === "fulfilled").length;
  assert(successes <= 1); if (!successes) assert.deepEqual(await state(s), before);
  for (let n = successes; n < 2; n++) await intent(s);
  const rows = (await s.db.collection("checkoutIntents").get()).docs; assert.equal(rows.length, 2); assert.notEqual(rows[0]!.id, rows[1]!.id);
  assert.equal((await s.current()).scope!.control.eligibilityVersion, 4);
});
test("binding-fence snapshots deployment and completion timestamp before pin await", async () => {
  const s = await setup(); const i = await intent(s); const config = { ...deployment }; const at = new Timestamp(i.createdAt.seconds, i.createdAt.nanoseconds);
  const run = s.db.runTransaction.bind(s.db); let release!: () => void; let entered!: () => void;
  const ready = new Promise<void>((r) => { entered = r; }); const barrier = new Promise<void>((r) => { release = r; });
  s.db.runTransaction = (body, options) => run(async (tx) => { entered(); await barrier; return body(tx); }, options);
  try {
    const pending = claimCheckoutIntent(s.db, s.owner, i.intentId, "coins_500", config, writerId(333), at);
    await ready; Object.assign(config, { projectId: "wrong-project" }); Object.assign(at, { _seconds: 0 }); release(); await pending;
  } finally { release(); s.db.runTransaction = run; }
  assert.equal((await s.db.doc(`checkoutIntents/${i.intentId}`).get()).get("status"), "claimed");
});
for (const path of ["binding", "intent", "claim"] as const) test(`binding-fence ${path} lost ACK preserves its actual recovery contract`, async () => {
  const s = await setup(); const i = path === "claim" ? await intent(s) : undefined; const before = await s.current();
  const run = s.db.runTransaction.bind(s.db); let commits = 0;
  s.db.runTransaction = async (body, options) => { const result = await run(body, options);
    if (!(options && "readOnly" in options && options.readOnly)) { commits++; throw new Error("synthetic-lost-ack"); } return result; };
  try { await assert.rejects(path === "binding" ? bind(s) : path === "intent" ? intent(s) : claim(s, i!.intentId, i!.createdAt)); }
  finally { s.db.runTransaction = run; } assert.equal(commits, 1);
  assert.equal((await s.current()).scope!.control.eligibilityVersion, before.scope!.control.eligibilityVersion + 1);
  const saved = await state(s); if (path === "binding") await bind(s); else if (path === "claim") await claim(s, i!.intentId, i!.createdAt);
  else { await intent(s); assert.equal((await s.db.collection("checkoutIntents").get()).size, 2); return; }
  assert.deepEqual(await state(s), saved);
});
test("binding-fence concurrent claims share one winner and same-purchase recovery is non-mutating", async () => {
  const s = await setup(); const i = await intent(s); const pin = await s.pin(); const before = await state(s);
  const results = await Promise.allSettled([claim(s, i.intentId, i.createdAt, pin), claim(s, i.intentId, i.createdAt, pin, writerId(334))]);
  const successes = results.filter((r) => r.status === "fulfilled").length; assert(successes <= 1);
  if (!successes) { assert.deepEqual(await state(s), before); await claim(s, i.intentId, i.createdAt); }
  const purchase = (await s.db.doc(`checkoutIntents/${i.intentId}`).get()).get("purchaseId") as string;
  const saved = await state(s); await claim(s, i.intentId, i.createdAt, undefined, purchase); assert.deepEqual(await state(s), saved);
  assert.equal((await s.current()).scope!.control.eligibilityVersion, 3);
});
