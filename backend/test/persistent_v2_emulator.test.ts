import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import type { Transaction, ReadWriteTransactionOptions } from "firebase-admin/firestore";
import { PersistentV2, Session } from "../src/persistent_v2_emulator.js";
import { walletMirror } from "../src/persistent_v2_transitions.js";
import { traceRefund } from "../src/persistent_v2_trace.js";
import { V2Error, V2_LIMIT, bytes, commandId, digest, pin, sequenceKey } from "../src/persistent_v2_contracts.js";
import type { Command, Source } from "../src/persistent_v2_contracts.js";
import { clearEmulator, deployment, emulatorDatabase, principal } from "./verification-fixtures.js";
import { financeSnapshot, fixtureCatalog, request, seedFunding } from "./paid_unlock_fixtures.js";
const db = emulatorDatabase(); beforeEach(clearEmulator); after(() => db.terminate());
const source = (n: number, version: number, seconds = 1700000000): Source => ({ purchaseId: digest(["synthetic-v2", n]), seconds,
  nanos: n, original: 500, available: 500, creditVersion: version, catalogVersion: 1 });
async function prepare(price = 300) {
  const p = await principal(); const service = new PersistentV2(db, p, deployment); let head = await service.initialize(fixtureCatalog(price));
  const send = async (command: Command) => { const r = await service.execute(pin(head), command); head = r.head; return r; };
  return { p, service, send, head: () => head };
}
async function shadowSnapshot(path: string) {
  const collections = ["roots", "events", "receipts", "nodes", "wallet", "ledger", "grants", "entitlementState"];
  const all = await Promise.all(collections.map(async (c) => (await db.collection(`${path}/${c}`).get()).docs.map((d) => [d.ref.path, d.data()])));
  return { head: (await db.doc(path).get()).data(), records: all.flat() };
}
test("persistent emulator atomic financial mirrors, V1 preservation, restart and cross-generation trace", async (t) => {
  await seedFunding(db, 1); const v1 = (await financeSnapshot(db)).flat().filter((r) => !String(r[0]).startsWith("shadow"));
  const f = await prepare(); const c = source(1, 1); await f.send({ kind: "credit", source: c });
  const first = await f.send({ kind: "spend", request: request() });
  await f.send({ kind: "handover", id: digest(["epoch-2"]) });
  await f.send({ kind: "credit", source: source(2, 3, 1600000000) });
  const second = await f.send({ kind: "spend", request: request(2, "halt") });
  assert.equal(second.head.root!.available, 300); assert.equal(second.head.root!.original, 1000);
  const restart = new PersistentV2(db, f.p, deployment); const replay = await restart.execute(pin(f.head()), { kind: "spend", request: request() });
  assert.deepEqual(replay.receipt, first.receipt); assert.equal(replay.costs.writes, 0); assert.equal(replay.head.epoch, 1);
  const traced = await traceRefund(db, f.p, deployment, pin(f.head()), c.purchaseId, 1);
  assert.deepEqual(traced.matches.map((m) => m.coins), [300]); assert.equal(traced.events, 5);
  const v1after = (await financeSnapshot(db)).flat().filter((r) => !String(r[0]).startsWith("shadow")); assert.deepEqual(v1after, v1);
  t.diagnostic(JSON.stringify({ costs: second.costs, receiptBytes: bytes(second.receipt), headBytes: bytes(second.head), traceReads: traced.reads, traceBytes: traced.bytes }));
});
test("persistent emulator all four outcomes and zero-debit replay survive epoch changes", async () => {
  const f = await prepare(); const noFunds = await f.send({ kind: "spend", request: request(1) });
  const catalog = await f.send({ kind: "spend", request: { ...request(2), catalogVersion: 2 } });
  await f.send({ kind: "credit", source: source(1, 1) }); const bought = await f.send({ kind: "spend", request: request(3) });
  const owned = await f.send({ kind: "spend", request: request(4) }); await f.send({ kind: "handover", id: digest([2]) });
  assert.deepEqual([noFunds, catalog, bought, owned].map((v) => v.receipt.outcome), ["insufficient-balance", "catalog-changed", "purchased", "already-owned"]);
  for (const saved of [noFunds, catalog, bought, owned]) {
    const replay = await f.service.execute(pin(f.head()), saved.receipt.command); assert.deepEqual(replay.receipt, saved.receipt); assert.equal(replay.costs.writes, 0);
  }
  await assert.rejects(f.service.execute(pin(f.head()), { kind: "spend", request: { ...request(1), catalogVersion: 2 } }), V2Error);
});
test("persistent emulator global purchase identity rejects another owner, timestamp and epoch rebasing", async () => {
  const f = await prepare(); const c = source(1, 1); const first = await f.send({ kind: "credit", source: c });
  await f.send({ kind: "handover", id: digest([2]) }); assert.deepEqual((await f.send({ kind: "credit", source: c })).receipt, first.receipt);
  await assert.rejects(f.service.execute(pin(f.head()), { kind: "credit", source: { ...c, seconds: c.seconds - 1 } }), V2Error);
  const other = new PersistentV2(db, await principal("good-b"), deployment); const origin = await other.initialize(fixtureCatalog());
  await assert.rejects(other.execute(pin(origin), { kind: "credit", source: c }), V2Error);
  assert.equal((await db.collection(`${other.path}/receipts`).get()).size, 0);
});
test("persistent emulator simultaneous credits and same-request spends cannot duplicate capacity or grants", async () => {
  const f = await prepare(); const expected = pin(f.head());
  const credits = await Promise.allSettled([1, 2].map((n) => f.service.execute(expected, { kind: "credit", source: source(n, 1) })));
  const successes = credits.filter((r) => r.status === "fulfilled"); assert.ok(successes.length <= 1);
  let h = (await f.service.lookup(commandId(f.service.scope, { kind: "credit", source: source(1, 1) }))).head;
  if (!successes.length) h = (await f.service.execute(pin(h), { kind: "credit", source: source(3, 1) })).head;
  const commands = await Promise.allSettled([1, 1, 2].map((n) => f.service.execute(pin(h), { kind: "spend", request: request(n) })));
  assert.ok(commands.every((r) => r.status === "fulfilled" || r.reason instanceof V2Error));
  assert.equal((await db.collection(`${f.service.path}/grants`).get()).size, commands.some((r) => r.status === "fulfilled") ? 1 : 0);
  assert.equal((await db.doc(f.service.path).get()).get("root.original"), 500);
});
test("persistent emulator stale CAS and partial root rollback fail without mutations or fallback", async () => {
  const f = await prepare(); const zero = f.head(); await f.send({ kind: "credit", source: source(1, 1) });
  const before = await shadowSnapshot(f.service.path);
  await assert.rejects(f.service.execute(pin(zero), { kind: "spend", request: request() }), V2Error); assert.deepEqual(await shadowSnapshot(f.service.path), before);
  await db.doc(f.service.path).set(zero);
  await assert.rejects(f.service.execute(pin(zero), { kind: "credit", source: source(2, 1) }), V2Error);
  await assert.rejects(f.service.initialize(fixtureCatalog()), V2Error);
  assert.equal((await db.collection(`${f.service.path}/receipts`).get()).size, 1);
});
for (const fault of ["node", "missing-node", "wallet", "ledger", "receipt", "grant", "root", "event", "identity", "state"]) {
  test(`persistent emulator corruption ${fault} blocks new authorization and refund completion`, async () => {
    const f = await prepare(); const c = source(1, 1); await f.send({ kind: "credit", source: c });
    const bought = fault === "identity" ? null : await f.send({ kind: "spend", request: request() }); const n = sequenceKey(2); const path = f.service.path;
    const target = ({ node: `nodes/${f.head().root!.id}`, "missing-node": `nodes/${f.head().root!.id}`, wallet: "wallet/current", ledger: `ledger/${n}`,
      receipt: `receipts/${bought?.receipt.id}`, grant: "grants/character_drag", root: `roots/${n}`, event: `events/${n}`, identity: "", state: "entitlementState/current" })[fault]!;
    const ref = db.doc(fault === "identity" ? `shadowV2Purchases/${c.purchaseId}` : `${path}/${target}`);
    if (fault === "missing-node") await ref.delete(); else await ref.set({ corrupted: true });
    const before = await shadowSnapshot(path);
    await assert.rejects(f.service.execute(pin(f.head()), { kind: "spend", request: request(2, "halt") }), V2Error);
    await assert.rejects(traceRefund(db, f.p, deployment, pin(f.head()), c.purchaseId), V2Error);
    assert.deepEqual(await shadowSnapshot(path), before);
  });
}
test("persistent emulator create failure cannot leave partial wallet ledger root receipt grant", async () => {
  const f = await prepare(); await f.send({ kind: "credit", source: source(1, 1) });
  await db.doc(`${f.service.path}/grants/character_drag`).set({ obstruction: true }); const before = await shadowSnapshot(f.service.path);
  await assert.rejects(f.send({ kind: "spend", request: request() }), V2Error); assert.deepEqual(await shadowSnapshot(f.service.path), before);
});
test("persistent emulator lost post-commit response requires explicit read-only receipt reconciliation", async () => {
  const f = await prepare(); const command: Command = { kind: "credit", source: source(1, 1) };
  const original = db.runTransaction.bind(db); let calls = 0;
  Object.defineProperty(db, "runTransaction", { configurable: true, value: async (body: (tx: Transaction) => Promise<unknown>, options: ReadWriteTransactionOptions) => {
    calls++; assert.equal(options.maxAttempts, 1); await original(body, options); throw new Error("synthetic-lost-response");
  } });
  try { await assert.rejects(f.service.execute(pin(f.head()), command), V2Error); }
  finally { Object.defineProperty(db, "runTransaction", { configurable: true, value: original }); }
  assert.equal(calls, 1); const before = await shadowSnapshot(f.service.path);
  const recovered = await new PersistentV2(db, f.p, deployment).lookup(commandId(f.service.scope, command));
  assert.equal(recovered.receipt!.credit, 500); assert.equal(recovered.head.sequence, 1); assert.deepEqual(await shadowSnapshot(f.service.path), before);
});
test("persistent emulator refund pages reject stale versions, missing pages and incomplete old-generation evidence", async () => {
  const f = await prepare(); const c = source(1, 1); await f.send({ kind: "credit", source: c });
  await f.send({ kind: "spend", request: request() }); const old = pin(f.head());
  await f.send({ kind: "handover", id: digest([3]) });
  await assert.rejects(traceRefund(db, f.p, deployment, old, c.purchaseId, 1), V2Error);
  assert.deepEqual((await traceRefund(db, f.p, deployment, pin(f.head()), c.purchaseId, 1)).matches.map((m) => m.coins), [300]);
  await db.doc(`${f.service.path}/events/${sequenceKey(1)}`).delete();
  await assert.rejects(traceRefund(db, f.p, deployment, pin(f.head()), c.purchaseId, 1), V2Error);
});
for (const fault of ["read", "write", "document", "request"]) {
  test(`persistent emulator budget ${fault} boundary+1 stages no writes`, async () => {
    const f = await prepare(); const before = await shadowSnapshot(f.service.path);
    await assert.rejects(db.runTransaction(async (tx) => {
      const s = new Session(db, tx, f.service.path, f.p, deployment);
      if (fault === "read") { for (let i = 0; i <= V2_LIMIT.reads; i++) await s.get(`${f.service.path}/absent/${i}`); }
      else if (fault === "write") s.stage(Array.from({ length: V2_LIMIT.writes + 1 }, (_, i) => ({ path: `${f.service.path}/absent/${i}`, value: { n: i }, create: true })));
      else if (fault === "document") s.stage([{ path: `${f.service.path}/absent/1`, value: { text: "x".repeat(V2_LIMIT.documentBytes + 1) }, create: true }]);
      else { s.costs.readBytes = V2_LIMIT.requestBytes; s.stage([{ path: `${f.service.path}/absent/1`, value: { n: 1 }, create: true }]); }
    }, { maxAttempts: 1 }), V2Error);
    assert.deepEqual(await shadowSnapshot(f.service.path), before);
  });
}
test("persistent emulator resolves actual SDK transport before exposing a production-looking model", async () => {
  assert.throws(() => new PersistentV2(db, {} as never, deployment));
  assert.throws(() => new PersistentV2(db, {} as never, { ...deployment, environment: "production" }));
});
test("persistent emulator >32-source format2 receipt retains complete refund funding", async (t) => {
  const f = await prepare(16001); let last = source(0, 1);
  for (let n = 1; n <= 33; n++) { last = source(n, n); await f.send({ kind: "credit", source: last }); }
  const bought = await f.send({ kind: "spend", request: request() });
  assert.equal(bought.receipt.format, 2); assert.equal(bought.receipt.debit, 16001); assert.equal(bought.head.root!.available, 499);
  assert.equal(Object.hasOwn(bought.receipt, "funding"), false);
  const matches = await traceRefund(db, f.p, deployment, pin(f.head()), last.purchaseId, 1);
  assert.deepEqual(matches.matches.map((m) => m.coins), [1]); t.diagnostic(JSON.stringify({ fragmentedSources: 33, costs: bought.costs, traceReads: matches.reads }));
});
test("persistent emulator actual SDK read/write instrumentation agrees with fourth-grant counters", async (t) => {
  const f = await prepare(); for (let n = 1; n <= 4; n++) await f.send({ kind: "credit", source: source(n, n) });
  for (const [n, id] of (["drag", "halt", "ember"] as const).entries()) await f.send({ kind: "spend", request: request(n + 1, id) });
  const original = db.runTransaction.bind(db); let reads = 0; let writes = 0;
  Object.defineProperty(db, "runTransaction", { configurable: true, value: (body: (tx: Transaction) => Promise<unknown>, options: ReadWriteTransactionOptions) =>
    original((tx) => body(new Proxy(tx, { get(target, key) {
      const value: unknown = Reflect.get(target, key);
      if (key === "get") return (...args: unknown[]) => { reads++; return (value as (...a: unknown[]) => unknown).apply(target, args); };
      if (key === "create" || key === "set") return (...args: unknown[]) => { writes++; return (value as (...a: unknown[]) => unknown).apply(target, args); };
      return typeof value === "function" ? value.bind(target) : value;
    } })), options) });
  try { const result = await f.send({ kind: "spend", request: request(4, "frost") });
    assert.equal(reads, result.costs.reads); assert.equal(writes, result.costs.writes); assert.ok(reads <= V2_LIMIT.reads && writes <= V2_LIMIT.writes);
    t.diagnostic(JSON.stringify({ actualSdkReads: reads, actualSdkWrites: writes, costs: result.costs }));
  } finally { Object.defineProperty(db, "runTransaction", { configurable: true, value: original }); }
});
test("persistent emulator partial restore of mutable projections cannot replay a future receipt", async () => {
  const f = await prepare(); const origin = f.head(); const c: Command = { kind: "credit", source: source(1, 1) };
  const credited = await f.send(c);
  await db.doc(f.service.path).set(origin); await db.doc(`${f.service.path}/wallet/current`).set(walletMirror(origin));
  await db.doc(`${f.service.path}/entitlementState/current`).set({ format: 2, version: 0, owned: [] });
  await assert.rejects(f.service.lookup(credited.receipt.id), V2Error);
  await assert.rejects(f.service.execute(pin(origin), c), V2Error);
  assert.equal((await db.collection(`${f.service.path}/receipts`).get()).size, 1);
});
test("persistent emulator detached accessors are rejected before transaction dispatch", async () => {
  const f = await prepare(); let invoked = false; const c = { kind: "credit", get source() { invoked = true; return source(1, 1); } };
  await assert.rejects(f.service.execute(pin(f.head()), c as Command), V2Error); assert.equal(invoked, false);
  assert.equal((await db.collection(`${f.service.path}/receipts`).get()).size, 0);
});
test("persistent emulator low-level session cannot write V1 or a different scope", async () => {
  const f = await prepare();
  await assert.rejects(db.runTransaction(async (tx) => {
    new Session(db, tx, f.service.path, f.p, deployment).stage([{ path: "wallets/owner-a", value: { damaged: true }, create: false }]);
  }, { maxAttempts: 1 }), V2Error);
  await assert.rejects(db.runTransaction(async (tx) => {
    new Session(db, tx, `shadowV2/${digest(["foreign"])}`, f.p, deployment);
  }, { maxAttempts: 1 }), V2Error);
  assert.equal((await db.doc("wallets/owner-a").get()).exists, false);
});
