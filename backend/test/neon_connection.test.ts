import { test } from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { metrics, transaction } from "../src/relational/connection.js";
import { TransactionFault } from "../src/relational/contracts.js";
import { MARKER_QUERY, SESSION_QUERY, UNSAFE_FLAGS, validateNeonMarker, validateNeonSession } from "../src/neon/session.js";
import { connectedNeon, neonFixture } from "./neon_fixtures.js";

test("every Neon checkout inspects actual TLS/login/version/role and exact diagnostic lineage before a body", async () => {
  const f = connectedNeon();
  assert.equal(await f.db.connect(metrics()), f.client); f.client.release();
  assert.equal(await f.db.connect(metrics()), f.client); f.client.release();
  assert.deepEqual(f.calls, [SESSION_QUERY, MARKER_QUERY, SESSION_QUERY, MARKER_QUERY]);
  assert.deepEqual(f.releases, [false, false]); await f.db.close();
});

test("all privileged, inherited, writable, missing and ambiguous sessions fail before transaction work", async () => {
  for (const flag of [...UNSAFE_FLAGS, "tls", "read_only", "can_login", "db", "role", "login", "postgres_version"]) {
    const f = connectedNeon(); f.state.session = { ...f.session, [flag]: UNSAFE_FLAGS.includes(flag) ? true : null };
    let calls = 0; await assert.rejects(transaction(f.db, metrics(), async () => { calls++; }));
    assert.equal(calls, 0); assert.deepEqual(f.releases, [true]); assert.equal(f.calls.length, 1); await f.db.close();
  }
  const f = neonFixture();
  for (const count of [0, 2, null]) {
    assert.throws(() => validateNeonSession(f.config, [f.session], count));
    assert.throws(() => validateNeonMarker(f.config, [f.marker], count));
  }
  assert.throws(() => validateNeonSession(f.config, [f.session, f.session], 1));
  assert.throws(() => validateNeonMarker(f.config, [], 1));
});

test("every wrong marker field rejects and destroys the checkout without enrollment or publication", async () => {
  for (const field of Object.keys(neonFixture().marker)) {
    const f = connectedNeon(); f.state.marker = { ...f.marker, [field]: null };
    await assert.rejects(f.db.connect(metrics()), error => error instanceof TransactionFault && error.disposition === "aborted");
    assert.deepEqual(f.releases, [true]); assert.equal(f.connects(), 1); await f.db.close();
  }
});

test("pool and inspection failures expose no driver data; each failed checkout is destroyed once", async () => {
  for (const failure of ["pool", SESSION_QUERY, MARKER_QUERY]) {
    const f = connectedNeon(); f.state.connectionFailure = failure === "pool"; f.state.queryFailure = failure;
    await assert.rejects(f.db.connect(metrics()), error => {
      assert.ok(error instanceof TransactionFault); assert.equal(error.message, "spending-unavailable"); return true;
    });
    assert.deepEqual(f.releases, failure === "pool" ? [] : [true]); await f.db.close();
  }
});

test("expiry before checkout or during inspection closes admission, while close remains available", async t => {
  const f = connectedNeon(); const now = Date.now();
  t.mock.method(Date, "now", () => now + 7200000);
  await assert.rejects(f.db.connect(metrics())); assert.equal(f.connects(), 0); await f.db.close();
  t.mock.restoreAll();
  const g = connectedNeon(); g.state.beforeQuery = () => { t.mock.method(Date, "now", () => now + 7200000); };
  await assert.rejects(g.db.connect(metrics())); assert.deepEqual(g.releases, [true]); await g.db.close();
});

test("cold pool wait and inspection share the original fixed qualification budget without retries", async t => {
  let clock = 0; t.mock.method(performance, "now", () => clock);
  const f = connectedNeon(); f.state.beforeConnect = async () => { clock = 5001; };
  const m = metrics(); await assert.rejects(f.db.connect(m));
  assert.equal(m.poolWaitMs, 5001); assert.equal(f.calls.length, 0); assert.equal(f.connects(), 1);
  assert.deepEqual(f.releases, [true]); await f.db.close();
  clock = 0; const g = connectedNeon(); g.state.beforeQuery = () => { clock = 5001; };
  await assert.rejects(g.db.connect(metrics())); assert.equal(g.calls.length, 1); await g.db.close();
});

test("close is idempotent and fences a pending checkout without leaking or reopening a pool", async () => {
  const f = connectedNeon(); let resume!: () => void;
  f.state.beforeConnect = () => new Promise<void>(resolve => { resume = resolve; });
  const pending = f.db.connect(metrics()); const rejected = assert.rejects(pending);
  const closing = f.db.close(); assert.equal(f.db.close(), closing); resume();
  await rejected; await closing; assert.equal(f.closes(), 1); assert.deepEqual(f.releases, [true]);
  await assert.rejects(f.db.connect(metrics())); assert.equal(f.connects(), 1);
});

test("close failure is sanitized and never retries pool shutdown", async () => {
  const f = connectedNeon(); f.state.closeFailure = true;
  await assert.rejects(f.db.close(), error => error instanceof TransactionFault && !String(error).includes("CANARY"));
  await assert.rejects(f.db.close()); assert.equal(f.closes(), 1);
});
