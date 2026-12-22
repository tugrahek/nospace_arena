import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { Pool } from "pg";
import { metrics, transaction } from "../src/relational/connection.js";
import { TransactionFault } from "../src/relational/contracts.js";
import { NeonDatabase } from "../src/neon/connection.js";
import { parseNeonConfig } from "../src/neon/config.js";
import { connectedNeon, rawNeonConfig } from "./neon_fixtures.js";

test("Neon uses the unchanged shared SERIALIZABLE transaction, budgets and successful release", async () => {
  const f = connectedNeon(); const m = metrics(); let body = 0;
  assert.equal(await transaction(f.db, m, async client => { body++; return (await client.query("SELECT 1")).rows[0].value; }, true), 1);
  assert.equal(body, 1); assert.equal(m.disposition, "confirmed");
  assert.ok(f.calls.includes("BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY"));
  assert.ok(f.calls.some(q => /25s.*5s.*jit=off.*enable_seqscan=off.*force_custom_plan/u.test(q)));
  assert.equal(f.calls.filter(q => q === "COMMIT").length, 1); assert.deepEqual(f.releases, [false]); await f.db.close();
});

test("a failed body is rolled back without callback retry or provider fallback", async () => {
  const f = connectedNeon(); f.state.queryFailure = "SELECT body"; let body = 0; const m = metrics();
  await assert.rejects(transaction(f.db, m, async client => { body++; await client.query("SELECT body"); }));
  assert.equal(body, 1); assert.equal(m.disposition, "aborted"); assert.ok(f.calls.includes("ROLLBACK"));
  assert.equal(f.calls.includes("COMMIT"), false); assert.equal(f.connects(), 1); await f.db.close();
});

test("COMMIT transport loss stays UNKNOWN, destroys connection and never rolls back or repeats the body", async () => {
  const f = connectedNeon(); f.state.queryFailure = "COMMIT"; let body = 0; const m = metrics();
  await assert.rejects(transaction(f.db, m, async client => { body++; await client.query("SELECT 1"); }), error =>
    error instanceof TransactionFault && error.disposition === "uncertain" && error.reason === "unavailable");
  assert.equal(body, 1); assert.equal(m.disposition, "uncertain"); assert.equal(f.connects(), 1);
  assert.equal(f.calls.filter(q => q === "COMMIT").length, 1); assert.equal(f.calls.includes("ROLLBACK"), false);
  assert.deepEqual(f.releases, [true]); await f.db.close();
});

test("read-only qualification profile never creates a financial deployment identity or second backend", async () => {
  const f = connectedNeon(); assert.equal("deployment" in f.db, false);
  assert.equal("execute" in f.db, false); assert.equal("publish" in f.db, false); await f.db.close();
});

test("real pg refuses a loopback test server that declines TLS before credentials or SQL are sent", async t => {
  const sockets = new Set<Socket>(); let bytes = Buffer.alloc(0);
  const server = createServer(socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket));
    socket.once("data", data => { bytes = Buffer.concat([bytes, data]); socket.end("N"); }); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  t.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>(resolve => server.close(() => resolve())); });
  let passwordCalls = 0;
  const db = new NeonDatabase(parseNeonConfig(rawNeonConfig()), async () => { passwordCalls++; return "synthetic"; }, options =>
    new Pool({ ...options, host: "127.0.0.1", port }));
  try {
    await assert.rejects(db.connect(metrics()), error => error instanceof TransactionFault && error.disposition === "aborted");
    assert.equal(bytes.toString("hex"), "0000000804d2162f"); assert.equal(passwordCalls, 0);
  } finally { await db.close(); }
});
