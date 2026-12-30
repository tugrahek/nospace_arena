import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { ApiError, MAX_AUTH_BYTES, MAX_BODY_BYTES, response } from "./api_contracts.js";
import type { ApiRequest, ApiResponse } from "./api_contracts.js";
import { strictJson } from "./strict_json.js";

export type HttpHandler = (request: ApiRequest) => Promise<ApiResponse>;
export type ReadinessProbe = () => Promise<boolean>;
export const TRANSPORT_LIMITS = Object.freeze({ headerBytes: 16 * 1024, headerCount: 100,
  headersMs: 5000, bodyMs: 15000, handlerMs: 30000, idleMs: 5000, shutdownMs: 8000, connections: 128, handlers: 128 });
export interface TransportTiming { readonly headersMs: number; readonly bodyMs: number; readonly handlerMs: number }
interface Connection { timer: NodeJS.Timeout; blocked: boolean; dispatched: boolean; response?: ServerResponse }
const SINGLE_HEADERS = new Set(["authorization", "host", "content-type", "content-encoding", "content-length",
  "transfer-encoding", "expect", "connection", "upgrade", "trailer"]);
const invalid = () => response(400, { error: "invalid-request" });

interface HandlerSlot { readonly owner: Server; readonly settled: Promise<void>; release(): void }
// One admission pool for every standalone listener in this Node process; never reset on close.
const handlerSlots = new Set<HandlerSlot>();
const shutdowns = new WeakMap<Server, Promise<void>>();

/** Synchronous admission with no waiting queue. Only actual handler settlement releases it. */
function acquireHandler(owner: Server): HandlerSlot | undefined {
  if (shutdowns.has(owner) || handlerSlots.size >= TRANSPORT_LIMITS.handlers) return undefined;
  let complete!: () => void;
  const settled = new Promise<void>((resolve) => { complete = resolve; });
  const slot: HandlerSlot = { owner, settled, release() {
    if (handlerSlots.delete(slot)) complete(); // Idempotent even if future cleanup callers repeat.
  } };
  handlerSlots.add(slot); return slot;
}


/** Fixed socket envelope only; never inspect/log parser messages, rawPacket or request data. */
function socketFailure(socket: Duplex, state: Connection | undefined, result = invalid()): void {
  if (state?.blocked) return;
  if (state) { state.blocked = true; clearTimeout(state.timer); }
  if (!socket.writable || state?.response?.headersSent) { socket.destroy(); return; }
  const body = JSON.stringify(result.body);
  socket.end(`HTTP/1.1 ${result.status} Error\r\nContent-Type: application/json; charset=utf-8\r\n` +
    `Cache-Control: no-store\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  const timer = setTimeout(() => socket.destroy(), TRANSPORT_LIMITS.idleMs);
  timer.unref(); socket.once("close", () => clearTimeout(timer));
}

/** Raw headers precede Node's duplicate-discard/join normalization and every handler invocation. */
function validateHeaders(req: IncomingMessage): void {
  const seen = new Set<string>();
  if (req.rawHeaders.length > TRANSPORT_LIMITS.headerCount * 2) throw new ApiError(413, "request-too-large");
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i]!.toLowerCase();
    if (seen.has(name) && SINGLE_HEADERS.has(name)) throw new ApiError(400, "invalid-request");
    seen.add(name);
  }
  if (req.httpVersion !== "1.1" || !req.headers.host || req.headers.host.includes(",") ||
    req.headers.upgrade !== undefined || req.headers.expect !== undefined || req.headers.trailer !== undefined) {
    throw new ApiError(400, "invalid-request");
  }
  if (req.headers["content-length"] !== undefined && req.headers["transfer-encoding"] !== undefined) throw new ApiError(400, "invalid-request");
  if (req.headers["transfer-encoding"] !== undefined && req.headers["transfer-encoding"] !== "chunked") throw new ApiError(400, "invalid-request");
  const length = req.headers["content-length"];
  if (length !== undefined && (!/^\d+$/u.test(length) || !Number.isSafeInteger(Number(length)))) throw new ApiError(400, "invalid-request");
  if (length !== undefined && Number(length) > MAX_BODY_BYTES) throw new ApiError(413, "request-too-large");
  if (req.headers.authorization !== undefined && Buffer.byteLength(req.headers.authorization) > MAX_AUTH_BYTES) throw new ApiError(401, "unauthenticated");
}

/** Preserve the original URL without URL-decoding, query stripping or path normalization. */
function validateBody(req: IncomingMessage, body: Buffer): void {
  if (req.headers["content-encoding"] !== undefined) throw new ApiError(415, "unsupported-media-type");
  if (req.method === "GET" && body.length) throw new ApiError(400, "invalid-request");
  if (req.method === "POST") {
    const type = req.headers["content-type"];
    if (typeof type !== "string" || !/^application\/json(?:;\s*charset=utf-8)?$/iu.test(type)) throw new ApiError(415, "unsupported-media-type");
    try { strictJson(body); } catch { throw new ApiError(400, "invalid-request"); }
  }
  if (req.rawTrailers.length) throw new ApiError(400, "invalid-request");
}

/** Transport failures use only closed identifiers; SDK/handler exceptions are never reflected. */
function failure(error: unknown): ApiResponse {
  if (error instanceof ApiError) return response(error.status, { error: error.code });
  return response(503, { error: "temporarily-unavailable" }, 5);
}

/** One response per connection; a vanished client never authorizes replay or rollback. */
function reply(res: ServerResponse, state: Connection, result: ApiResponse): void {
  if (state.blocked || res.destroyed || res.headersSent) return;
  const bytes = JSON.stringify(result.body);
  clearTimeout(state.timer); state.blocked = true;
  res.writeHead(result.status, { ...result.headers, "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store", "Connection": "close", "Content-Length": Buffer.byteLength(bytes) });
  res.end(bytes);
}

/** Read at most 32KiB, enforce an absolute deadline and require a complete framed message. */
function receive(req: IncomingMessage, res: ServerResponse, state: Connection, timing: TransportTiming, owner: Server, handler?: HttpHandler, readiness?: ReadinessProbe): void {
  clearTimeout(state.timer); state.response = res;
  const reject = (result: ApiResponse): void => { req.pause(); reply(res, state, result); };
  state.timer = setTimeout(() => reject(invalid()), timing.bodyMs);
  let size = 0; const chunks: Buffer[] = [];
  req.on("error", () => reject(invalid()));
  req.on("aborted", () => { state.blocked = true; clearTimeout(state.timer); });
  res.on("close", () => { state.blocked = true; clearTimeout(state.timer); });
  try { validateHeaders(req); } catch (error) { reject(failure(error)); return; }
  req.on("data", (chunk: Buffer) => {
    if (state.blocked) return;
    size += chunk.length;
    if (size > MAX_BODY_BYTES) { chunks.length = 0; reject(response(413, { error: "request-too-large" })); return; }
    chunks.push(chunk);
  });
  req.on("end", () => {
    if (state.blocked || !req.complete) { reject(invalid()); return; }
    const body = Buffer.concat(chunks, size); chunks.length = 0;
    try { validateBody(req, body); } catch (error) { reject(failure(error)); return; }
    clearTimeout(state.timer);
    state.timer = setTimeout(() => reply(res, state, response(503, { error: "temporarily-unavailable" }, 5)), timing.handlerMs);
    // Yield past parser processing of this packet: malformed pipelined framing cannot dispatch.
    setImmediate(() => { void dispatch(req, res, body, state, owner, handler, readiness).catch(() => reject(failure(undefined))); });
  });
}

/** Reuse the injected createApi handler; the shipped entry never installs production adapters. */
async function dispatch(req: IncomingMessage, res: ServerResponse, body: Buffer, state: Connection, owner: Server, handler?: HttpHandler, readiness?: ReadinessProbe): Promise<void> {
  if (state.blocked || req.destroyed && !req.complete || res.destroyed) return;
  if (req.method === "GET" && (req.url === "/health" || req.url === "/healthz")) { reply(res, state, response(200, { status: "ok" })); return; }
  const probing = req.method === "GET" && (req.url === "/ready" || req.url === "/readyz");
  if (probing ? !readiness : !handler) { reply(res, state, response(503, { error: "service-not-configured" }, 5)); return; }
  const slot = acquireHandler(owner);
  if (!slot) { reply(res, state, response(503, { error: "temporarily-unavailable" }, 5)); return; }
  state.dispatched = true;
  try {
    if (probing) {
      const ready = await readiness!().catch(() => false);
      reply(res, state, ready ? response(200, { status: "isolated-staging-ready" }) : response(503, { error: "service-not-configured" }, 5)); return;
    }
    const result = await handler!({ method: req.method ?? "", path: req.url ?? "", headers: req.headers, rawBody: body });
    reply(res, state, result);
  } finally { slot.release(); }
}

/** Strict Node parser, independent of Functions Framework; optional timings are for deterministic tests. */
export function createStandaloneServer(handler?: HttpHandler, timing: TransportTiming = TRANSPORT_LIMITS, readiness?: ReadinessProbe): Server {
  for (const n of [timing.headersMs, timing.bodyMs, timing.handlerMs]) if (!Number.isSafeInteger(n) || n <= 0) throw new Error("invalid-transport-timing");
  if (!Number.isSafeInteger(TRANSPORT_LIMITS.handlers) || TRANSPORT_LIMITS.handlers <= 0) throw new Error("invalid-handler-limit");
  const states = new WeakMap<Duplex, Connection>();
  const server = createServer({ insecureHTTPParser: false, maxHeaderSize: TRANSPORT_LIMITS.headerBytes,
    // Host is enforced manually before dispatch, avoiding Node's uncustomizable automatic empty400.
    requireHostHeader: false, headersTimeout: timing.headersMs, requestTimeout: timing.headersMs + timing.bodyMs,
    connectionsCheckingInterval: Math.min(timing.headersMs, 1000), keepAliveTimeout: TRANSPORT_LIMITS.idleMs }, (req, res) => {
    const state = states.get(req.socket)!;
    if (state.blocked || state.response) { socketFailure(req.socket, state); return; }
    receive(req, res, state, timing, server, handler, readiness);
  });
  server.maxHeadersCount = 0; // Byte/count checks must see every raw header; never silently truncate.
  server.maxConnections = TRANSPORT_LIMITS.connections;
  server.maxRequestsPerSocket = 1;
  server.on("connection", (socket) => {
    const state: Connection = { blocked: false, dispatched: false,
      timer: setTimeout(() => socketFailure(socket, states.get(socket)), timing.headersMs) };
    states.set(socket, state);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => clearTimeout(state.timer));
  });
  server.on("clientError", (error: Error & { code?: string }, socket) => {
    const state = states.get(socket);
    if (state?.dispatched) { state.blocked = true; clearTimeout(state.timer); socket.destroy(); return; }
    socketFailure(socket, state, error.code === "HPE_HEADER_OVERFLOW" ? response(413, { error: "request-too-large" }) : invalid());
  });
  server.on("checkContinue", (req, res) => reply(res, states.get(req.socket)!, invalid()));
  server.on("checkExpectation", (req, res) => reply(res, states.get(req.socket)!, invalid()));
  server.on("connect", (req, socket) => socketFailure(socket, states.get(req.socket)));
  server.on("upgrade", (req, socket) => socketFailure(socket, states.get(req.socket)));
  server.on("dropRequest", (req, socket) => {
    const state = states.get(req.socket);
    if (state?.dispatched) { state.blocked = true; clearTimeout(state.timer); socket.destroy(); }
    else socketFailure(socket, state);
  });
  return server;
}

/** Stop admission, drain within Cloud Run's SIGTERM window, then close sockets without replay. */
export function closeStandaloneServer(server: Server, timeoutMs: number = TRANSPORT_LIMITS.shutdownMs): Promise<void> {
  const existing = shutdowns.get(server); if (existing) return existing;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > TRANSPORT_LIMITS.shutdownMs) throw new Error("invalid-shutdown-timing");
  let finish!: () => void;
  const closing = new Promise<void>((resolve) => { finish = resolve; });
  shutdowns.set(server, closing); // Stop admission before taking a complete settlement snapshot.
  const pending = [...handlerSlots].filter((s) => s.owner === server).map((s) => s.settled);
  const timer = setTimeout(() => { server.closeAllConnections(); finish(); }, timeoutMs);
  const socketsClosed = new Promise<void>((resolve) => server.close(() => resolve()));
  void Promise.all([socketsClosed, ...pending]).then(() => { clearTimeout(timer); finish(); });
  // Expiry only bounds drain: pending slots remain held until their handlers actually settle.
  return closing;
}
