import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { connect } from "node:net";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { response, MAX_BODY_BYTES } from "../src/api_contracts.js";
import { configuredPort } from "../src/http_main.js";
import { closeStandaloneServer, TRANSPORT_LIMITS } from "../src/http_transport.js";
import { abortAfterDispatch, controlledHandlers, envelope, listen, request, wire } from "./http_transport_fixtures.js";
const CANARY = "SYNTHETIC_34F1A_NEVER_REFLECT";

const malformedHeaders: readonly [string, string][] = [
  ["duplicate authorization", "Authorization: Bearer other\r\n"], ["duplicate same authorization", "authorization: Bearer good-a\r\n"],
  ["duplicate host", "Host: second.invalid\r\n"], ["duplicate content type", "Content-Type: application/json\r\n"],
  ["duplicate content length", "Content-Length: 2\r\n"], ["conflicting content length", "Content-Length: 3\r\n"],
  ["CL plus TE", "Transfer-Encoding: chunked\r\n"], ["duplicate content encoding", "Content-Encoding: gzip\r\nContent-Encoding: identity\r\n"],
  ["duplicate connection", "Connection: close\r\nConnection: keep-alive\r\n"], ["trailer declaration", "Trailer: Authorization\r\n"],
  ["upgrade", "Connection: Upgrade\r\nUpgrade: websocket\r\n"], ["expect continue", "Expect: 100-continue\r\n"],
  ["unknown expectation", "Expect: future\r\n"],
];
for (const [name, header] of malformedHeaders) test(`raw headers reject ${name} before dispatch`, async (t) => {
  let calls = 0; const { port } = await listen(t, async () => { calls++; return response(200, {}); });
  envelope(await wire(port, request(undefined, "{}", header)), 400); assert.equal(calls, 0);
});

const badBodies: readonly [string, Buffer | string][] = [
  ["invalid UTF8", Buffer.from([0x7b, 0x22, 0xc3, 0x28, 0x22, 0x3a, 0x31, 0x7d])],
  ["malformed JSON", `{"purchaseToken":"${CANARY}"`], ["trailing JSON", `{} ${CANARY}`],
  ["duplicate key", '{"x":1,"x":2}'], ["decoded duplicate key", '{"x":1,"\\u0078":2}'],
  ["nested duplicate", '{"a":{"x":1,"x":2}}'], ["BOM", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("{}")])],
  ["nonfinite numeric literal", '{"n":1e999}'], ["excess nesting", `${"[".repeat(66)}0${"]".repeat(66)}`],
  ["node budget", `[${"0,".repeat(10000)}0]`],
];
for (const [name, body] of badBodies) test(`raw body rejects ${name} without side effects or reflection`, async (t) => {
  let calls = 0; const { port } = await listen(t, async () => { calls++; return response(200, {}); });
  const raw = await wire(port, request(undefined, body)); envelope(raw, 400);
  assert.equal(raw.includes(CANARY), false); assert.equal(calls, 0);
});

test("actual multibyte UTF8 and exact 32KiB boundary survive raw-byte transport", async (t) => {
  let calls = 0;
  const json = Buffer.from('{"value":"\u011f\u6f22\u{1f600}"}'); assert.ok(json.length > json.toString().length);
  assert.ok(json.includes(Buffer.from([0xc4, 0x9f, 0xe6, 0xbc, 0xa2, 0xf0, 0x9f, 0x98, 0x80])));
  const exact = Buffer.concat([json, Buffer.alloc(MAX_BODY_BYTES - json.length, 0x20)]);
  const { port } = await listen(t, async (req) => { calls++; assert.deepEqual(req.rawBody, exact); return response(200, { ok: true }); });
  assert.deepEqual(envelope(await wire(port, request(undefined, exact)), 200), { ok: true });
  envelope(await wire(port, request(undefined, Buffer.concat([exact, Buffer.from(" ")]))), 413); assert.equal(calls, 1);
});

test("chunked body counts decoded bytes, rejects trailers, overflow and duplicate TE", async (t) => {
  let calls = 0; const { port } = await listen(t, async () => { calls++; return response(200, {}); });
  const head = "POST /v1/account-binding HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n";
  envelope(await wire(port, `${head}\r\n2\r\n{}\r\n0\r\n\r\n`), 200);
  envelope(await wire(port, `${head}\r\n2\r\n{}\r\n0\r\nAuthorization: ${CANARY}\r\n\r\n`), 400);
  envelope(await wire(port, `${head}Transfer-Encoding: chunked\r\n\r\n0\r\n\r\n`), 400);
  envelope(await wire(port, `${head}\r\n8001\r\n${" ".repeat(32769)}\r\n0\r\n\r\n`), 413);
  assert.equal(calls, 1);
});

test("bounded headers, missing host, invalid method and tunnel requests reject safely", async (t) => {
  let calls = 0; const { port } = await listen(t, async () => { calls++; return response(200, {}); });
  envelope(await wire(port, `GET / HTTP/1.1\r\nHost: localhost\r\nX: ${"x".repeat(17000)}\r\n\r\n`), 413);
  envelope(await wire(port, request(undefined, "{}", "X: 1\r\n".repeat(100))), 413);
  envelope(await wire(port, "GET /healthz HTTP/1.1\r\n\r\n"), 400);
  envelope(await wire(port, `B@D /${CANARY} HTTP/1.1\r\nHost: localhost\r\n\r\n`), 400);
  envelope(await wire(port, "CONNECT localhost:443 HTTP/1.1\r\nHost: localhost\r\n\r\n"), 400);
  assert.equal(calls, 0);
});

test("compression, GET payload, declared huge body and oversized auth reject before dispatch", async (t) => {
  let calls = 0; const { port } = await listen(t, async () => { calls++; return response(200, {}); });
  envelope(await wire(port, request(undefined, "{}", "Content-Encoding: gzip\r\n")), 415);
  envelope(await wire(port, request(undefined, "{}", "", "GET")), 400);
  envelope(await wire(port, "POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: 999999999999999\r\n\r\n"), 413);
  envelope(await wire(port, `GET / HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${"x".repeat(8192)}\r\n\r\n`), 401);
  assert.equal(calls, 0);
});

test("header and body absolute timeouts reject slow clients without dispatch", async (t) => {
  let calls = 0; const { port } = await listen(t, async () => { calls++; return response(200, {}); }, { headersMs: 100, bodyMs: 120, handlerMs: 500 });
  envelope(await wire(port, `POST /${CANARY} HTTP/1.1\r\nHost: local`), 400);
  envelope(await wire(port, "POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: 9\r\n\r\n{"), 400);
  assert.equal(calls, 0);
});

test("truncated EOF and hard abort never dispatch incomplete requests", async (t) => {
  let calls = 0; const { port, server } = await listen(t, async () => { calls++; return response(200, {}); });
  const truncated = "POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: 50\r\n\r\n{";
  envelope(await wire(port, truncated, true), 400);
  await new Promise<void>((resolve) => {
    server.once("connection", (accepted) => accepted.once("close", resolve));
    const socket = connect(port, "127.0.0.1", () => { socket.write(truncated); socket.destroy(); });
    socket.on("error", () => {});
  });
  assert.equal(calls, 0);
});

test("pipelined framing errors cannot dispatch buffered financial work", async (t) => {
  let calls = 0; const { port } = await listen(t, async () => { calls++; return response(200, {}); });
  const bytes = Buffer.concat([request(), Buffer.from(`B@D /${CANARY} HTTP/1.1\r\n\r\n`)]);
  envelope(await wire(port, bytes), 400); assert.equal(calls, 0);
});

test("handler error, late completion and timeout are sanitized uncertainty without retries", async (t) => {
  let calls = 0;
  const { port } = await listen(t, async () => { calls++; throw new Error(CANARY); });
  const failed = await wire(port, request()); envelope(failed, 503); assert.equal(failed.includes(CANARY), false); assert.equal(calls, 1);
  let finish!: () => void;
  const blocked = await listen(t, async () => { calls++; await new Promise<void>((resolve) => { finish = resolve; }); return response(200, {}); },
    { headersMs: 100, bodyMs: 100, handlerMs: 100 });
  envelope(await wire(blocked.port, request()), 503); finish(); await delay(10); assert.equal(calls, 2);
});

test("health is side-effect-free and readiness/financial entry remain closed", async (t) => {
  const { port } = await listen(t);
  assert.deepEqual(envelope(await wire(port, request("/healthz", "", "", "GET")), 200), { status: "ok" });
  envelope(await wire(port, request("/readyz", "", "", "GET")), 503);
  envelope(await wire(port, request()), 503);
  const source = await readFile("src/functions.ts", "utf8");
  assert.match(source, /dispatchHttp\(normalizeNativeRequest/u); assert.doesNotMatch(source, /createApi\(/u);
});

test("shutdown drains completed work and bounds unfinished sockets", async (t) => {
  const { port, server } = await listen(t);
  const socket = connect(port, "127.0.0.1"); const closed = new Promise<void>((resolve) => socket.on("close", resolve));
  await new Promise<void>((resolve) => socket.once("connect", resolve));
  await closeStandaloneServer(server, 30); await closed; assert.equal(server.listening, false);
});

test("PORT validation never accepts coercion and default uses Cloud Run convention", () => {
  assert.equal(configuredPort(undefined), 8080); assert.equal(configuredPort("8081"), 8081);
  for (const port of ["", "0", "65536", "-1", " 80", "80x", CANARY]) assert.throws(() => configuredPort(port), /invalid-port/u);
});

/** Child output is scanned after exit, not a potentially buffered live log. */
async function childOutput(args: readonly string[], port: string): Promise<{ code: number | null; text: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...args], { env: { SystemRoot: process.env.SystemRoot ?? "", PORT: port, NODE_ENV: "production" }, windowsHide: true });
    let text = ""; child.stdout.on("data", (b: Buffer) => { text += b.toString(); }); child.stderr.on("data", (b: Buffer) => { text += b.toString(); });
    const timer = setTimeout(() => { child.kill(); reject(new Error("process-test-timeout")); }, 4000);
    child.on("error", reject); child.on("exit", (code) => { clearTimeout(timer); resolve({ code, text }); });
  });
}

test("startup and uncaught/rejected process failures print only fixed identifiers", async (t) => {
  const available = await listen(t); await closeStandaloneServer(available.server, 100);
  const bad = await childOutput(["dist/src/http_main.js"], CANARY);
  assert.equal(bad.code, 1); assert.equal(bad.text, "transport-process-failed\n");
  for (const action of [`throw new Error('${CANARY}')`, `void Promise.reject(new Error('${CANARY}'))`]) {
    const script = `import { main } from './dist/src/http_main.js'; await main(); setTimeout(()=>{${action}},100);`;
    const result = await childOutput(["--input-type=module", "-e", script], String(available.port));
    assert.equal(result.code, 1); assert.equal(result.text, "transport-listening\ntransport-process-failed\n");
    assert.equal(result.text.includes(CANARY), false);
    assert.match(result.text, /transport-process-failed/u); assert.doesNotMatch(result.text, /Error:| at |stack|Bearer/u);
  }
});

test("production defaults stay bounded independently of test timing injection", () => {
  assert.equal(TRANSPORT_LIMITS.headerBytes, 16384); assert.equal(TRANSPORT_LIMITS.connections, 128);
  assert.ok(TRANSPORT_LIMITS.shutdownMs < 10000);
});


test("real process malformed-request URL/body/auth canaries never reach completed stdout/stderr", async (t) => {
  const temporary = await listen(t); const port = temporary.port; await closeStandaloneServer(temporary.server, 100);
  const child = spawn(process.execPath, ["--input-type=module", "-e",
    "import { main } from './dist/src/http_main.js'; await main(); process.on('message',()=>process.emit('SIGTERM'));"],
    { env: { SystemRoot: process.env.SystemRoot ?? "", PORT: String(port), NODE_ENV: "production" },
      stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true });
  let output = ""; let ready!: () => void;
  const startup = new Promise<void>((resolve) => { ready = resolve; });
  child.stdout!.on("data", (bytes: Buffer) => { output += bytes.toString(); if (output.includes("transport-listening")) ready(); });
  child.stderr!.on("data", (bytes: Buffer) => { output += bytes.toString(); });
  const deadline = setTimeout(() => child.kill(), 4000);
  t.after(() => { clearTimeout(deadline); if (child.exitCode === null) child.kill(); });
  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
  await Promise.race([startup, exited.then(() => { throw new Error("child-startup-failed"); })]);
  for (const bytes of [request(`/v1/purchases/verify?${CANARY}`, `{"purchaseToken":"${CANARY}"`).toString().replace("Bearer good-a", `Bearer ${CANARY}`),
    Buffer.from(`B@D /${CANARY} HTTP/1.1\r\nHost: localhost\r\n\r\n`)]) {
    const raw = await wire(port, bytes); envelope(raw, 400); assert.equal(raw.includes(CANARY), false);
  }
  child.send("stop"); assert.equal(await exited, 0); clearTimeout(deadline);
  assert.equal(output, "transport-listening\n"); assert.equal(output.includes(CANARY), false);
});


const ADMISSION_LIMIT = 128;
const ADMISSION_TIMING = { headersMs: 1000, bodyMs: 1000, handlerMs: 10 };

test("admission: dispatch-then-abort stays capped and actual settlement recovers exactly one slot", { timeout: 15000 }, async (t) => {
  const c = controlledHandlers(t, ADMISSION_LIMIT); const { server, port } = await listen(t, c.handler);
  for (let n = 0; n < ADMISSION_LIMIT; n++) await abortAfterDispatch(server, port, c.gates[n]!.entered.promise);
  const calls = c.state.calls;
  for (let n = 0; n < 4; n++) {
    const raw = await wire(port, request("/overflow", "{}", "X-Canary: SYNTHETIC_ADMISSION_SECRET\r\n"));
    envelope(raw, 503); assert.equal(raw.includes("SYNTHETIC_ADMISSION_SECRET"), false);
  }
  assert.equal(c.state.calls, calls); assert.equal(c.state.peak, ADMISSION_LIMIT);
  envelope(await wire(port, request("/healthz", "", "", "GET")), 200);
  c.gates[0]!.finish.resolve(); await c.gates[0]!.settled.promise;
  await abortAfterDispatch(server, port, c.gates[ADMISSION_LIMIT]!.entered.promise);
  c.gates[0]!.finish.resolve(); // An already settled/closed request cannot return another slot.
  envelope(await wire(port, request("/overflow")), 503); assert.equal(c.state.active, ADMISSION_LIMIT);
  await c.settleAll(); envelope(await wire(port, request("/success")), 200);
});

test("admission: repeated response timeouts retain slots until late handlers actually settle", { timeout: 15000 }, async (t) => {
  const c = controlledHandlers(t, ADMISSION_LIMIT); const { port } = await listen(t, c.handler, ADMISSION_TIMING);
  for (let n = 0; n < ADMISSION_LIMIT; n++) {
    const pending = wire(port, request()); await c.gates[n]!.entered.promise; envelope(await pending, 503);
  }
  const calls = c.state.calls;
  for (let n = 0; n < 4; n++) envelope(await wire(port, request("/overflow")), 503);
  assert.equal(c.state.calls, calls); assert.equal(c.state.active, ADMISSION_LIMIT);
  c.gates[0]!.finish.resolve(); await c.gates[0]!.settled.promise;
  const next = wire(port, request()); await c.gates[ADMISSION_LIMIT]!.entered.promise; envelope(await next, 503);
  envelope(await wire(port, request("/overflow")), 503);
  c.gates[ADMISSION_LIMIT]!.finish.reject(new Error("SYNTHETIC_ADMISSION_SECRET"));
  await c.gates[ADMISSION_LIMIT]!.settled.promise;
  envelope(await wire(port, request("/success")), 200); await c.settleAll();
});

test("admission: mixed abort/timeouts share a process budget across listeners and shutdown", { timeout: 15000 }, async (t) => {
  const c = controlledHandlers(t, ADMISSION_LIMIT);
  const a = await listen(t, c.handler, ADMISSION_TIMING); const b = await listen(t, c.handler, ADMISSION_TIMING);
  for (let n = 0; n < ADMISSION_LIMIT; n++) {
    if (n % 2 === 0) await abortAfterDispatch(a.server, a.port, c.gates[n]!.entered.promise);
    else { const pending = wire(b.port, request()); await c.gates[n]!.entered.promise; envelope(await pending, 503); }
  }
  const calls = c.state.calls; envelope(await wire(b.port, request("/overflow")), 503);
  await closeStandaloneServer(a.server, 30);
  const replacement = await listen(t, c.handler);
  envelope(await wire(replacement.port, request("/overflow")), 503);
  assert.equal(c.state.calls, calls); assert.equal(c.state.active, ADMISSION_LIMIT);
  c.gates[0]!.finish.resolve(); await c.gates[0]!.settled.promise;
  envelope(await wire(replacement.port, request("/success")), 200);
  assert.equal(c.state.peak, ADMISSION_LIMIT); await c.settleAll();
});

test("admission: synchronous throw, asynchronous rejection and success release exactly once", { timeout: 15000 }, async (t) => {
  const c = controlledHandlers(t, ADMISSION_LIMIT); const { port, server } = await listen(t, c.handler);
  for (let n = 0; n < ADMISSION_LIMIT - 1; n++) await abortAfterDispatch(server, port, c.gates[n]!.entered.promise);
  for (const path of ["/throw", "/reject", "/success", "/throw", "/reject", "/success"]) {
    const raw = await wire(port, request(path)); envelope(raw, path === "/success" ? 200 : 503);
    assert.equal(raw.includes("SYNTHETIC_ADMISSION_SECRET"), false);
  }
  await abortAfterDispatch(server, port, c.gates[ADMISSION_LIMIT - 1]!.entered.promise);
  envelope(await wire(port, request("/overflow")), 503); assert.equal(c.state.active, ADMISSION_LIMIT);
  await c.settleAll(); envelope(await wire(port, request("/success")), 200);
});


test("admission: shutdown waits for disconnected in-flight settlement within its drain deadline", { timeout: 5000 }, async (t) => {
  const c = controlledHandlers(t, ADMISSION_LIMIT); const a = await listen(t, c.handler); const b = await listen(t);
  await abortAfterDispatch(a.server, a.port, c.gates[0]!.entered.promise);
  const listenerClosed = new Promise<void>((resolve) => a.server.once("close", resolve));
  const drain = closeStandaloneServer(a.server, 1000); assert.equal(closeStandaloneServer(a.server, 1000), drain);
  let drained = false; const observed = drain.then(() => { drained = true; });
  await listenerClosed;
  envelope(await wire(b.port, request("/healthz", "", "", "GET")), 200); // Event-loop barrier after listener close.
  assert.equal(drained, false); assert.equal(c.state.active, 1);
  c.gates[0]!.finish.resolve(); await observed;
  assert.equal(c.state.active, 0); assert.equal(drained, true);
});
