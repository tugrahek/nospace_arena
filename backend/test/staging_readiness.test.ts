import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createStandaloneServer, closeStandaloneServer } from "../src/http_transport.js";
import { listen, wire, request, envelope } from "./http_transport_fixtures.js";
import { stagingReadiness } from "../src/staging/authority.js";
import type { StagingDatabase } from "../src/staging/connection.js";

test("readiness is opt-in; default production boundary stays 503", async t => {
  const { port } = await listen(t); envelope(await wire(port, request("/readyz", "", "", "GET")), 503);
  assert.equal(await stagingReadiness({ connect: async () => { throw new Error("CANARY"); } } as unknown as StagingDatabase), false);
});
test("custom readiness is framed, sanitized and drained inside shared admission", async t => {
  let calls = 0; let enter!: () => void; let release!: (value: boolean) => void;
  const entered = new Promise<void>(yes => { enter = yes; }); const held = new Promise<boolean>(yes => { release = yes; });
  const server = createStandaloneServer(undefined, undefined, () => { calls++; enter(); return held; });
  await new Promise<void>(yes => server.listen(0, "127.0.0.1", yes));
  t.after(() => { release(false); return closeStandaloneServer(server, 100); });
  const address = server.address(); assert.ok(address && typeof address !== "string");
  envelope(await wire(address.port, request("/healthz", "", "", "GET")), 200); assert.equal(calls, 0);
  envelope(await wire(address.port, request("/readyz", "body", "", "GET")), 400); assert.equal(calls, 0);
  const pending = wire(address.port, request("/readyz", "", "", "GET")); await entered;
  let closed = false; const closing = closeStandaloneServer(server, 1000).then(() => { closed = true; });
  await new Promise<void>(yes => setImmediate(yes)); assert.equal(closed, false);
  release(true); assert.deepEqual(envelope(await pending, 200), { status: "isolated-staging-ready" });
  await closing; assert.equal(calls, 1);
});
test("readiness exceptions never reflect dependency errors", async t => {
  const server = createStandaloneServer(undefined, undefined, async () => { throw new Error("CANARY_DEPENDENCY_SECRET"); });
  await new Promise<void>(yes => server.listen(0, "127.0.0.1", yes)); t.after(() => closeStandaloneServer(server, 100));
  const addr = server.address(); assert.ok(addr && typeof addr !== "string");
  const raw = await wire(addr.port, request("/readyz", "", "", "GET")); envelope(raw, 503); assert.equal(raw.includes("CANARY"), false);
});
test("separate staging process refuses invalid configuration before credential initialization and leaks no canary", () => {
  const child = spawnSync(process.execPath, ["dist/src/staging/main.js"], { encoding: "utf8", timeout: 10000, windowsHide: true,
    env: { SystemRoot: process.env.SystemRoot ?? "", NOSPACE_STAGING_CONFIG: "CANARY_CONFIGURATION_SECRET" } });
  assert.equal(child.status, 1); assert.equal(child.error, undefined);
  assert.ok((child.stdout + child.stderr).includes('"event":"unavailable"')); assert.equal((child.stdout + child.stderr).includes("CANARY"), false);
});
