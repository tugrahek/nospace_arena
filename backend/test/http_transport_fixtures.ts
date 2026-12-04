import assert from "node:assert/strict";
import { connect } from "node:net";
import type { Server } from "node:http";
import type { TestContext } from "node:test";
import { closeStandaloneServer, createStandaloneServer } from "../src/http_transport.js";
import type { HttpHandler, TransportTiming } from "../src/http_transport.js";

/** Real loopback TCP only; listeners and clients always have bounded cleanup. */
export async function listen(t: TestContext, handler?: HttpHandler, timing?: TransportTiming): Promise<{ server: Server; port: number }> {
  const server = createStandaloneServer(handler, timing);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => closeStandaloneServer(server, 100));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  return { server, port: address.port };
}

/** Preserve bytes verbatim: fetch/HTTP clients must not normalize malformed test requests. */
export async function wire(port: number, bytes: Buffer | string, halfClose = false, timeoutMs = 3000): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = []; const socket = connect({ host: "127.0.0.1", port });
    const timer = setTimeout(() => { socket.destroy(); reject(new Error("raw-wire-test-timeout")); }, timeoutMs);
    socket.on("connect", () => { if (halfClose) socket.end(bytes); else socket.write(bytes); });
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("error", (error: NodeJS.ErrnoException) => { if (error.code !== "ECONNRESET") { clearTimeout(timer); reject(error); } });
    socket.on("close", () => { clearTimeout(timer); resolve(Buffer.concat(chunks).toString("utf8")); });
  });
}

/** Exact application request framing; explicitly supplied headers are never merged by a client. */
export function request(path = "/v1/account-binding", body: Buffer | string = "{}", extra = "", method = "POST"): Buffer {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body);
  return Buffer.concat([Buffer.from(`${method} ${path} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer good-a\r\n` +
    `Content-Type: application/json\r\nContent-Length: ${bytes.length}\r\n${extra}\r\n`), bytes]);
}

/** Assert actual wire envelope, byte length and exactly one response. */
export function envelope(raw: string, status: number): unknown {
  assert.match(raw, new RegExp(`^HTTP/1.1 ${status} `, "u"));
  const at = raw.indexOf("\r\n\r\n"); assert.ok(at > 0);
  const head = raw.slice(0, at).toLowerCase(); const body = raw.slice(at + 4);
  assert.match(head, /\r\ncontent-type: application\/json; charset=utf-8/u);
  assert.match(head, /\r\ncache-control: no-store/u); assert.match(head, /\r\nconnection: close/u);
  assert.match(head, new RegExp(`\\r\\ncontent-length: ${Buffer.byteLength(body)}(?:\\r\\n|$)`, "u"));
  assert.equal(raw.match(/HTTP\/1\.1 /gu)?.length, 1);
  return JSON.parse(body) as unknown;
}


/** Explicit dispatch/settlement barriers; no sleep establishes admission correctness. */
export function deferred(): { promise: Promise<void>; resolve: () => void; reject: (reason: unknown) => void } {
  let resolve!: () => void; let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

/** A real TCP abort after confirmed dispatch and confirmed server-side socket closure. */
export async function abortAfterDispatch(server: Server, port: number, entered: Promise<void>): Promise<void> {
  const closed = deferred(); server.once("connection", (s) => s.once("close", closed.resolve));
  const socket = connect(port, "127.0.0.1"); socket.on("error", () => {});
  await new Promise<void>((resolve) => socket.once("connect", resolve));
  socket.write(request()); await entered; socket.destroy(); await closed.promise;
}

/** Controlled handlers expose actual entry and actual settlement independently of responses. */
export function controlledHandlers(t: TestContext, limit: number) {
  const gates = Array.from({ length: limit + 4 }, () => ({ entered: deferred(), finish: deferred(), settled: deferred() }));
  const state = { calls: 0, held: 0, active: 0, peak: 0 };
  const handler: HttpHandler = (req) => {
    state.calls++;
    if (req.path === "/throw") throw new Error("SYNTHETIC_ADMISSION_SECRET");
    if (req.path === "/reject") return Promise.reject(new Error("SYNTHETIC_ADMISSION_SECRET"));
    if (req.path === "/success" || req.path === "/overflow") return Promise.resolve({ status: 200, headers: {}, body: { ok: true } });
    const gate = gates[state.held++]!; state.active++; state.peak = Math.max(state.peak, state.active); gate.entered.resolve();
    return gate.finish.promise.then(() => ({ status: 200, headers: {}, body: { ok: true } })).finally(() => {
      state.active--; gate.settled.resolve();
    });
  };
  const settleAll = async (): Promise<void> => {
    for (const gate of gates) gate.finish.resolve();
    await Promise.all(gates.slice(0, state.held).map((g) => g.settled.promise));
  };
  t.after(settleAll);
  return { handler, state, gates, settleAll };
}
