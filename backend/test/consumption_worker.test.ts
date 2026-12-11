import { issueWorkerTarget } from "../src/financial_writer_fence.js";
import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import { ConsumptionWorker } from "../src/consumption_worker.js";
import { ConsumptionOutboxStore, LEASE_MS } from "../src/consumption_outbox.js";
import { PlayClient } from "../src/play_client.js";
import { PurchaseCreditService } from "../src/purchase_credit_service.js";
import { VerificationError } from "../src/verification_contracts.js";
import { auth, clearEmulator, deployment, emulatorDatabase, fakePlay, newIntent, playResponse,
  syntheticToken, testKeys, tokenContext, principal } from "./verification-fixtures.js";

const db = emulatorDatabase();
const id = tokenContext().purchaseId;
const outbox = db.doc(`consumptionOutbox/${id}`);
let now: number;
let target: ReturnType<typeof issueWorkerTarget>;
const targets = (job: string) => job === id ? target : undefined;
beforeEach(async () => { await clearEmulator(); now = Date.now(); target = issueWorkerTarget(db, await principal(), deployment, id); });
after(() => db.terminate());
const clock = () => Timestamp.fromMillis(now);
const store = () => new ConsumptionOutboxStore(db, deployment, clock, () => 0, targets);

async function setup() {
  const intent = await newIntent(db); const raw = playResponse(intent); const keys = testKeys();
  const service = new PurchaseCreditService(db, auth, fakePlay(raw), keys, deployment);
  assert.equal((await service.verifyAndCredit({ authorization: "Bearer good-a", intentId: intent.intentId,
    sku: "coins_500", purchaseToken: syntheticToken })).outcome, "credited");
  now = Date.now();
  const offer = (raw.productLineItem as { productOfferDetails: Record<string, unknown> }[])[0]!.productOfferDetails;
  let gets = 0; let posts = 0;
  const consumed = () => { offer.consumptionState = "CONSUMPTION_STATE_CONSUMED"; };
  const play = (onPost: () => Promise<unknown> = async () => { consumed(); return { status: 204, data: "" }; },
    onGet?: () => Promise<unknown>) => new PlayClient({ async request(options) {
      assert.equal(options.retry, false); assert.equal(options.maxRedirects, 0);
      if (options.method === "GET") { gets++; return onGet ? await onGet() : structuredClone(raw); }
      posts++; return onPost();
    } }, 100);
  const worker = (client = play()) => new ConsumptionWorker(db, deployment, client, keys, clock, () => 0, targets);
  return { intent, raw, offer, keys, play, worker, consumed, counts: () => ({ gets, posts }) };
}

/** Every standard worker invocation proves all non-outbox records stay byte/revision identical. */
async function savedDocuments() {
  const paths = ["purchases", "purchaseTokens", "wallets", "accountBindings", "bindingOwners", "checkoutIntents", "tokenTombstones"];
  const docs = (await Promise.all(paths.map((path) => db.collection(path).get()))).flatMap((snap) => snap.docs);
  docs.push(...(await db.collectionGroup("ledger").get()).docs);
  docs.push(...(await db.collectionGroup("fundingLots").get()).docs);
  return docs.map((doc) => [doc.ref.path, doc.data(), doc.updateTime]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
}
async function run(worker: ConsumptionWorker) {
  const before = await savedDocuments();
  try { return await worker.processConsumption(id); }
  finally {
    assert.deepEqual(await savedDocuments(), before);
    assert.equal(JSON.stringify((await db.collection("consumptionOutbox").get()).docs.map((doc) => doc.data())).includes(syntheticToken), false);
  }
}

test("successful consume follows committed credit and V2, clearing lease without financial writes", async () => {
  const f = await setup();
  assert.equal(await run(f.worker()), "consumed");
  assert.deepEqual(f.counts(), { gets: 1, posts: 1 });
  const work = (await outbox.get()).data()!;
  assert.equal(work.state, "consumed"); assert.equal(work.attempts, 1);
  assert.equal(work.leaseToken, undefined); assert.equal(work.leaseExpiresAt, undefined);
  const before = await outbox.get();
  assert.equal(await run(f.worker()), "skipped");
  assert.ok(before.updateTime!.isEqual((await outbox.get()).updateTime!));
});

test("competing workers issue only one POST for one active lease", async () => {
  const f = await setup(); const client = f.play();
  const results = await Promise.all([run(f.worker(client)), run(f.worker(client)), run(f.worker(client))]);
  assert.equal(results.filter((x) => x === "consumed").length, 1);
  assert.equal(f.counts().posts, 1);
});

test("crash before POST is recovered after lease expiry", async () => {
  const f = await setup(); await store().claim(id);
  assert.equal(await run(f.worker()), "skipped");
  now += LEASE_MS;
  // Test purchase has 60 seconds left: still enough for bounded POST.
  assert.equal(await run(f.worker()), "consumed");
  assert.equal((await outbox.get()).data()!.attempts, 2);
  assert.equal(f.counts().posts, 1);
});

test("crash after accepted POST but before local success reconciles without another POST", async () => {
  const f = await setup(); await store().claim(id); f.consumed();
  now += LEASE_MS;
  assert.equal(await run(f.worker()), "consumed");
  assert.deepEqual(f.counts(), { gets: 1, posts: 0 });
});

test("timeout after Google accepts is resolved by authoritative V2", async () => {
  const f = await setup();
  const client = f.play(async () => { f.consumed(); throw new Error("PRIVATE-token-authorization"); });
  assert.equal(await run(f.worker(client)), "consumed");
  assert.deepEqual(f.counts(), { gets: 2, posts: 1 });
});

test("ambiguous unaccepted POST retries only after V2, then succeeds once", async () => {
  const f = await setup(); let calls = 0;
  const client = f.play(async () => {
    if (++calls === 1) throw { response: { status: 503 }, message: "PRIVATE" };
    f.consumed(); return { status: 200, data: "" };
  });
  assert.equal(await run(f.worker(client)), "retry");
  assert.deepEqual(f.counts(), { gets: 2, posts: 1 });
  assert.equal((await outbox.get()).data()!.nextAttemptAt.toMillis(), now + 5_000);
  now += 5_000;
  assert.equal(await run(f.worker(client)), "consumed");
  assert.deepEqual(f.counts(), { gets: 3, posts: 2 });
});

test("eighth failed POST performs final reconciliation before review", async () => {
  const f = await setup(); await outbox.update({ attempts: 7 });
  const client = f.play(async () => { throw { response: { status: 503 } }; });
  assert.equal(await run(f.worker(client)), "review_required");
  assert.deepEqual(f.counts(), { gets: 2, posts: 1 });
  assert.equal((await outbox.get()).data()!.attempts, 8);
});

for (const consumed of [false, true]) {
  test(`attempt exhaustion permits final V2 only: consumed=${consumed}`, async () => {
    const f = await setup(); await outbox.update({ attempts: 8 }); if (consumed) f.consumed();
    assert.equal(await run(f.worker()), consumed ? "consumed" : "review_required");
    assert.deepEqual(f.counts(), { gets: 1, posts: 0 });
    assert.equal((await outbox.get()).data()!.attempts, 8);
  });
  test(`expired deadline permits authoritative reconciliation: consumed=${consumed}`, async () => {
    const f = await setup(); if (consumed) f.consumed(); now += 24 * 60 * 60_000;
    assert.equal(await run(f.worker()), consumed ? "consumed" : "review_required");
    assert.deepEqual(f.counts(), { gets: 1, posts: 0 });
  });
}

test("last normal attempt initial GET failure allows final read-only recovery claim", async () => {
  const f = await setup(); await outbox.update({ attempts: 7 });
  const failed = f.play(undefined, async () => { throw { response: { status: 503 } }; });
  assert.equal(await run(f.worker(failed)), "retry");
  now = (await outbox.get()).data()!.nextAttemptAt.toMillis(); f.consumed();
  assert.equal(await run(f.worker()), "consumed");
  assert.equal(f.counts().posts, 0);
});

test("unresolved final reconciliation enters review, never success", async () => {
  const f = await setup(); await outbox.update({ attempts: 8 });
  assert.equal(await run(f.worker(f.play(undefined, async () => { throw { response: { status: 503 } }; }))), "review_required");
  assert.equal(f.counts().posts, 0);
});

test("already consumed and acknowledged are distinct", async () => {
  const f = await setup(); f.raw.acknowledgementState = "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED";
  assert.equal(await run(f.worker()), "consumed");
  assert.equal(f.counts().posts, 1);
});

test("near deadline defers to final reconciliation, never dispatching an over-budget POST", async () => {
  const f = await setup(); now = (await outbox.get()).data()!.acknowledgementDeadlineAt.toMillis() - 30_000;
  assert.equal(await run(f.worker()), "retry");
  assert.equal(f.counts().posts, 0);
  now += 30_000;
  assert.equal(await run(f.worker()), "review_required");
});

test("slow KMS exhausting lease prevents any new Google dispatch", async () => {
  const f = await setup(); const keys = { ...f.keys, async unwrap(bytes: Uint8Array, version: string) {
    now += LEASE_MS; return f.keys.unwrap(bytes, version);
  } };
  assert.equal(await run(new ConsumptionWorker(db, deployment, f.play(), keys, clock, () => 0, targets)), "stale");
  assert.deepEqual(f.counts(), { gets: 0, posts: 0 });
});

test("lease expires during V2: stale worker cannot start POST", async () => {
  const f = await setup();
  const client = f.play(undefined, async () => { now += LEASE_MS; return structuredClone(f.raw); });
  assert.equal(await run(f.worker(client)), "stale");
  assert.equal(f.counts().posts, 0);
});

test("old in-flight POST cannot overwrite a reclaimed worker's terminal result", async () => {
  const f = await setup(); let entered!: () => void; let release!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const oldClient = f.play(async () => { entered(); await gate; return { status: 204, data: "" }; });
  const old = run(f.worker(oldClient)); await started;
  now += LEASE_MS; f.consumed();
  assert.equal(await run(f.worker()), "consumed");
  const before = await outbox.get(); release();
  assert.equal(await old, "stale");
  assert.ok(before.updateTime!.isEqual((await outbox.get()).updateTime!));
});

for (const [name, mutate] of [
  ["cancelled", (raw: Record<string, unknown>) => { raw.purchaseStateContext = { purchaseState: "CANCELLED" }; }],
  ["pending", (raw: Record<string, unknown>) => { raw.purchaseStateContext = { purchaseState: "PENDING" }; }],
  ["refunded", (raw: Record<string, unknown>) => { (raw.productLineItem as any[])[0].productOfferDetails.refundableQuantity = 0; }],
  ["coerced enum", (raw: Record<string, unknown>) => { (raw.productLineItem as any[])[0].productOfferDetails.consumptionState = ["CONSUMPTION_STATE_CONSUMED"]; }],
  ["account mismatch", (raw: Record<string, unknown>) => { raw.obfuscatedExternalAccountId = "x"; }],
  ["intent mismatch", (raw: Record<string, unknown>) => { raw.obfuscatedExternalProfileId = "x"; }],
  ["environment mismatch", (raw: Record<string, unknown>) => { delete raw.testPurchaseContext; }],
  ["completion/deadline mismatch", (raw: Record<string, unknown>) => { raw.purchaseCompletionTime = new Date(Date.now() - 1000).toISOString(); }],
] as const) {
  test(`authoritative ${name} routes to review without POST`, async () => {
    const f = await setup(); mutate(f.raw);
    assert.equal(await run(f.worker()), "review_required"); assert.equal(f.counts().posts, 0);
  });
}

for (const [name, path, fields] of [
  ["purchase owner", `purchases/${id}`, { uid: "another" }],
  ["purchase refund", `purchases/${id}`, { status: "refunded" }],
  ["purchase enum", `purchases/${id}`, { status: ["credited"] }],
  ["outbox owner", `consumptionOutbox/${id}`, { uid: "another" }],
  ["purchase catalog", `purchases/${id}`, { coins: 9999 }],
  ["ledger cause", `wallets/owner-a/ledger/purchase_credit_${id}`, { cause: { kind: "purchase_credit", purchaseId: "x" } }],
  ["ledger delta", `wallets/owner-a/ledger/purchase_credit_${id}`, { delta: 1 }],
  ["ledger version", `wallets/owner-a/ledger/purchase_credit_${id}`, { walletVersion: Number.MAX_SAFE_INTEGER + 1 }],
  ["wallet version", "wallets/owner-a", { version: 0 }],
  ["token binding", `purchaseTokens/${id}`, { environment: "production" }],
  ["token ciphertext", `purchaseTokens/${id}`, { ciphertext: "broken" }],
  ["token hash", `purchaseTokens/${id}`, { nonce: Buffer.alloc(12).toString("base64") }],
  ["tombstone", `tokenTombstones/${id}`, { retained: true }],
  ["binding owner", "accountBindings/owner-a", { uid: "another" }],
] as const) {
  test(`malformed ${name} rejects before Google and leaves financial records untouched`, async () => {
    const f = await setup(); await db.doc(path).set(fields, { merge: true });
    assert.equal(await run(f.worker()), "review_required"); assert.deepEqual(f.counts(), { gets: 0, posts: 0 });
  });
}

test("missing credit ledger never consumes", async () => {
  const f = await setup(); await db.doc(`wallets/owner-a/ledger/purchase_credit_${id}`).delete();
  assert.equal(await run(f.worker()), "review_required"); assert.equal(f.counts().posts, 0);
});

test("missing/duplicate/malformed committed intents reject, historical expiry alone does not", async () => {
  const f = await setup(); const ref = db.doc(`checkoutIntents/${f.intent.intentId}`); const saved = (await ref.get()).data()!;
  for (const fields of [{ status: "open" }, { status: ["claimed"] }, { uid: "another" },
    { accountBinding: "x" }, { sku: "coins_1500" }, { packageName: "x" }, { environment: "production" }]) {
    await ref.set({ ...saved, ...fields });
    await outbox.update({ state: "pending", nextAttemptAt: clock() });
    assert.equal(await run(f.worker()), "review_required");
  }
  await ref.set(saved); await db.doc(`checkoutIntents/${"c".repeat(64)}`).create({ ...saved, intentId: "c".repeat(64) });
  await outbox.update({ state: "pending", nextAttemptAt: clock() });
  assert.equal(await run(f.worker()), "review_required");
  await ref.delete(); await db.doc(`checkoutIntents/${"c".repeat(64)}`).delete();
  await outbox.update({ state: "pending", nextAttemptAt: clock() });
  assert.equal(await run(f.worker()), "review_required");
  assert.equal(f.counts().gets, 0);
});

test("critical state change during V2 is rechecked before POST", async () => {
  const f = await setup(); const before = (await db.doc("wallets/owner-a").get()).updateTime!;
  const client = f.play(undefined, async () => {
    await db.doc(`purchases/${id}`).update({ status: "refunded" }); return structuredClone(f.raw);
  });
  assert.equal(await f.worker(client).processConsumption(id), "review_required");
  assert.equal(f.counts().posts, 0);
  assert.ok(before.isEqual((await db.doc("wallets/owner-a").get()).updateTime!));
});

test("KMS errors never leak token/credential details or start Play calls", async () => {
  const f = await setup();
  const keys = { ...f.keys, async unwrap(): Promise<Uint8Array> { throw new Error(syntheticToken + "PRIVATE-authorization"); } };
  assert.equal(await run(new ConsumptionWorker(db, deployment, f.play(), keys, clock, () => 0, targets)), "review_required");
  assert.equal(JSON.stringify((await outbox.get()).data()).includes("PRIVATE"), false);
  assert.deepEqual(f.counts(), { gets: 0, posts: 0 });
});

for (const status of [400, 401, 403, 404, 410, 429, 500]) {
  test(`V2 HTTP ${status} is sanitized, with bounded retry or review`, async () => {
    const f = await setup();
    const client = f.play(undefined, async () => { throw { response: { status }, message: syntheticToken + "PRIVATE-OAUTH" }; });
    assert.equal(await run(f.worker(client)), status >= 429 ? "retry" : "review_required");
    assert.equal(f.counts().posts, 0);
    assert.equal(JSON.stringify((await outbox.get()).data()).includes("PRIVATE"), false);
  });
}

test("bounded batch processes due jobs only; invalid identifiers do not leak raw errors", async () => {
  const f = await setup();
  assert.deepEqual(await f.worker().processDueBatch(1), ["consumed"]);
  assert.deepEqual(await f.worker().processDueBatch(1), []);
  await assert.rejects(f.worker().processConsumption("bad/path"), (error: unknown) => {
    assert.ok(error instanceof VerificationError); assert.equal(error.code, "invalid-request"); return true;
  });
});

test("POST errors cannot imply consumed: invalid/auth/already-owned-like errors require V2 proof", async () => {
  const f = await setup();
  for (const status of [400, 401, 403, 404, 409, 410]) {
    await outbox.update({ state: "pending", nextAttemptAt: clock(), attempts: 0 });
    const client = f.play(async () => { throw { response: { status }, message: syntheticToken + "PRIVATE" }; });
    const before = f.counts();
    // 409 has no documented success meaning: reconcile, then bounded retry, never success.
    assert.equal(await run(f.worker(client)), status === 409 ? "retry" : "review_required");
    assert.equal(f.counts().gets - before.gets, 2); assert.equal(f.counts().posts - before.posts, 1);
  }
});

test("accepted POST followed by a failed local transaction remains recoverable after crash", async () => {
  const f = await setup(); const original = db.runTransaction.bind(db);
  let rejectWrites = false; let businessReached = 0;
  // Keep the real Firestore transaction; abort its callback after queued writes.
  db.runTransaction = ((body: (tx: any) => Promise<unknown>, options: any) => original(async (tx) => {
    const result = await body(tx);
    if (rejectWrites && !options?.readOnly) { businessReached++; throw new Error(syntheticToken + "PRIVATE-commit-error"); }
    return result;
  }, options)) as typeof db.runTransaction;
  try {
    const client = f.play(async () => { f.consumed(); rejectWrites = true; return { status: 204, data: "" }; });
    await assert.rejects(run(f.worker(client)), (error: unknown) => {
      assert.ok(error instanceof VerificationError); assert.equal(error.code, "review-required");
      assert.equal(error.stack?.includes(syntheticToken), false); return true;
    });
    assert.ok(businessReached > 0);
    assert.equal((await outbox.get()).data()!.state, "pending");
  } finally { db.runTransaction = original; }
  now += LEASE_MS;
  assert.equal(await run(f.worker()), "consumed");
  assert.equal(f.counts().posts, 1);
});

test("missing protected token or reverse owner never consumes", async () => {
  const f = await setup(); const tokenRef = db.doc(`purchaseTokens/${id}`); const saved = (await tokenRef.get()).data()!;
  await tokenRef.delete();
  assert.equal(await run(f.worker()), "review_required");
  await tokenRef.create(saved); await db.doc(`bindingOwners/${f.intent.accountBinding}`).delete();
  await outbox.update({ state: "pending", nextAttemptAt: clock() });
  assert.equal(await run(f.worker()), "review_required"); assert.equal(f.counts().gets, 0);
});

test("repeated crashed reconciliation leases exhaust durable budget with zero subsequent Google/KMS calls", async () => {
  const f = await setup(); await outbox.update({ attempts: 8 });
  const financialBefore = await savedDocuments();
  for (let attempt = 1; attempt <= 3; attempt++) {
    const lease = (await store().claim(id))!;
    assert.equal(lease.reconciliationOnly, true);
    assert.equal((await outbox.get()).data()!.reconciliationAttempts, attempt);
    now += LEASE_MS;
  }
  let kmsCalls = 0;
  const keys = { ...f.keys, async unwrap(bytes: Uint8Array, version: string) {
    kmsCalls++; return f.keys.unwrap(bytes, version);
  } };
  for (let restart = 0; restart < 3; restart++) {
    const worker = new ConsumptionWorker(db, deployment, f.play(), keys, clock, () => 0, targets);
    assert.equal(await run(worker), "skipped");
  }
  assert.equal((await outbox.get()).data()!.state, "review_required");
  assert.equal((await outbox.get()).data()!.reconciliationAttempts, 3);
  assert.equal(kmsCalls, 0); assert.deepEqual(f.counts(), { gets: 0, posts: 0 });
  assert.deepEqual(await savedDocuments(), financialBefore);
});

test("third and last reconciliation can succeed without consume or financial writes", async () => {
  const f = await setup(); await outbox.update({ attempts: 8, reconciliationAttempts: 2 }); f.consumed();
  assert.equal(await run(f.worker()), "consumed");
  assert.equal((await outbox.get()).data()!.reconciliationAttempts, 3);
  assert.equal((await outbox.get()).data()!.attempts, 8);
  assert.deepEqual(f.counts(), { gets: 1, posts: 0 });
  const terminal = await outbox.get();
  assert.equal(await run(f.worker()), "skipped");
  assert.ok(terminal.updateTime!.isEqual((await outbox.get()).updateTime!));
});

test("exhausted/invalid counters stop before KMS or Google, legacy counter starts at zero", async () => {
  const f = await setup(); let kmsCalls = 0;
  const keys = { ...f.keys, async unwrap(bytes: Uint8Array, version: string) {
    kmsCalls++; return f.keys.unwrap(bytes, version);
  } };
  for (const counter of [3, -1, "0", null, [0]]) {
    await outbox.update({ state: "pending", nextAttemptAt: clock(), reconciliationAttempts: counter });
    assert.equal(await run(new ConsumptionWorker(db, deployment, f.play(), keys, clock, () => 0, targets)), "skipped");
    assert.equal((await outbox.get()).data()!.state, "review_required");
  }
  assert.equal(kmsCalls, 0); assert.deepEqual(f.counts(), { gets: 0, posts: 0 });
  // Existing 34B/34C records omit the counter entirely.
  const saved = (await outbox.get()).data()!;
  delete saved.reconciliationAttempts;
  await outbox.set({ ...saved, state: "pending", attempts: 8 }); f.consumed();
  assert.equal(await run(f.worker()), "consumed");
  assert.equal((await outbox.get()).data()!.reconciliationAttempts, 1);
  assert.deepEqual(f.counts(), { gets: 1, posts: 0 });
});
