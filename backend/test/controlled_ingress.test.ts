import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import type { DecodedIdToken } from "firebase-admin/auth";
import { createBackendApi } from "../src/api.js";
import { ApiError } from "../src/api_contracts.js";
import { assertGooglePrincipal } from "../src/auth.js";
import { closeStandaloneServer } from "../src/http_transport.js";
import { envelope, listen, request, wire } from "./http_transport_fixtures.js";

const CANARY = "SYNTHETIC_IA_SEC_01_BODY_AUTH_URL";
const malformed: readonly [string, Buffer | string][] = [
  ["scalar", CANARY], ["truncated", `{"purchaseToken":"${CANARY}"`],
  ["syntax", `{"x":${CANARY}}`], ["trailing", `{"purchaseToken":"${CANARY}"} trailing`],
  ["escape", `{"purchaseToken":"${CANARY}","x":"\\q"}`],
  ["duplicate", `{"purchaseToken":"${CANARY}","purchaseToken":"other"}`],
  ["UTF8", Buffer.concat([Buffer.from(`{"purchaseToken":"${CANARY}`), Buffer.from([0xc3, 0x28]), Buffer.from('"}')])],
];

/** A fresh actual shipped process: the first request cannot depend on warm-up middleware. */
async function processBoundary(t: TestContext) {
  const reservation = await listen(t); const port = reservation.port;
  await closeStandaloneServer(reservation.server, 100);
  const child = spawn(process.execPath, ["--input-type=module", "-e",
    "import {main} from './dist/src/http_main.js';await main();process.on('message',()=>process.emit('SIGTERM'));"],
    { env: { SystemRoot: process.env.SystemRoot ?? "", PORT: String(port), NODE_ENV: "production" },
      stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true });
  let output = ""; let ready!: () => void; let failed!: (error: Error) => void;
  const startup = new Promise<void>((yes, no) => { ready = yes; failed = no; });
  const append = (bytes: Buffer) => { output += bytes.toString(); if (output.includes("transport-listening\n")) ready(); };
  child.stdout!.on("data", append); child.stderr!.on("data", append); child.on("error", failed);
  const closed = new Promise<number | null>(yes => child.once("close", yes));
  const timer = setTimeout(() => { child.kill(); failed(new Error("controlled-ingress-deadline")); }, 8000);
  t.after(() => { clearTimeout(timer); if (child.exitCode === null) child.kill(); });
  await Promise.race([startup, closed.then(() => { throw new Error("controlled-ingress-startup-failed"); })]);
  return { port, async stop() {
    child.send("stop"); assert.equal(await closed, 0); clearTimeout(timer);
    assert.equal(output, "transport-listening\n"); assert.equal(output.includes(CANARY), false);
  } };
}

for (const [name, body] of malformed) test(`controlled cold ingress rejects ${name} without response or completed-log reflection`, async t => {
  const child = await processBoundary(t);
  const bytes = request(`/v1/purchases/verify?${CANARY}`, body).toString("binary")
    .replace("Bearer good-a", `Bearer ${CANARY}`);
  const raw = await wire(child.port, Buffer.from(bytes, "binary"));
  assert.deepEqual(envelope(raw, 400), { error: "invalid-request" }); assert.equal(raw.includes(CANARY), false);
  envelope(await wire(child.port, request("/healthz", "", "", "GET")), 200);
  await child.stop();
});

test("controlled process owns pre-dispatch Node parser, encoding and size rejection envelopes", async t => {
  const child = await processBoundary(t);
  const samples: readonly [string | Buffer, number][] = [
    [`B@D /${CANARY} HTTP/1.1\r\nHost: localhost\r\n\r\n`, 400],
    [request(undefined, CANARY, "Transfer-Encoding: chunked\r\n"), 400],
    [request(undefined, CANARY, `X-Secret: ${"x".repeat(17000)}${CANARY}\r\n`), 413],
    [request(undefined, CANARY, "Content-Encoding: gzip\r\n"), 415],
    [request(undefined, `{"x":"${CANARY}${"x".repeat(32768)}"}`), 413],
  ];
  for (const [bytes, status] of samples) {
    const raw = await wire(child.port, bytes); envelope(raw, status); assert.equal(raw.includes(CANARY), false);
  }
  await child.stop();
});

test("controlled parser rejects before Auth; admitted requests retain Google Auth and UID limiter ordering", async t => {
  const counts = { auth: 0, limit: 0, financial: 0 }; let deny = false;
  const api = createBackendApi({ async verifyIdToken(token, revoked) {
    counts.auth++; assert.equal(revoked, true); if (token !== "good-a") throw new Error(CANARY);
    return { uid: "owner-a", firebase: { sign_in_provider: "google.com" } } as DecodedIdToken;
  } }, { async execute(principal) { assertGooglePrincipal(principal); counts.financial++; return { ok: true }; } },
  async principal => { assert.equal(principal.uid, "owner-a"); counts.limit++; if (deny) throw new ApiError(429, "rate-limited", 60); });
  const { port } = await listen(t, api);
  envelope(await wire(port, request(undefined, malformed[0]![1])), 400);
  assert.deepEqual(counts, { auth: 0, limit: 0, financial: 0 });
  const get = request("/v1/paid-wallet", "", "", "GET");
  envelope(await wire(port, get.toString().replace("Bearer good-a", `Bearer ${CANARY}`)), 401);
  assert.deepEqual(counts, { auth: 1, limit: 0, financial: 0 });
  envelope(await wire(port, get), 200); deny = true; envelope(await wire(port, get), 429);
  envelope(await wire(port, request("/v1/account-binding", '{"backend":"legacy"}')), 400);
  assert.deepEqual(counts, { auth: 4, limit: 2, financial: 1 });
});

interface Manifest { endpoints: Record<string, { omit?: boolean; ingressSettings?: string; httpsTrigger?: { invoker?: string[] } }> }
/** Run the installed Firebase CLI discovery parser/backend resolver offline, with no emulation or deployment. */
function resolveManifest(manifest: Manifest): { endpoints: Record<string, unknown> } {
  const require = createRequire(import.meta.url);
  const discovery = require(resolve("node_modules/firebase-tools/lib/deploy/functions/runtimes/discovery/v1alpha1.js")) as {
    buildFromV1Alpha1(value: unknown, project: string, region: string, runtime: string): unknown };
  const cli = require(resolve("node_modules/firebase-tools/lib/deploy/functions/build.js")) as {
    toBackend(build: unknown, params: object): { endpoints: Record<string, unknown> } };
  return cli.toBackend(discovery.buildFromV1Alpha1(manifest, "demo-nospace-wallet", "us-central1", "nodejs24"), {});
}

test("actual SDK discovery and installed CLI resolution exclude the legacy HTTP target", () => {
  const directory = mkdtempSync(join(process.env.NOSPACE_INGRESS_EVIDENCE ?? tmpdir(), "nospace-discovery-"));
  const path = join(directory, "functions-manifest.json");
  const result = spawnSync(process.execPath, ["node_modules/firebase-functions/lib/bin/firebase-functions.js", "."], {
    env: { SystemRoot: process.env.SystemRoot ?? "", NODE_ENV: "production", GCLOUD_PROJECT: "demo-nospace-wallet",
      FUNCTIONS_MANIFEST_OUTPUT_PATH: path }, encoding: "utf8", timeout: 10000, windowsHide: true,
  });
  writeFileSync(join(directory, "discovery.log"), result.stdout + result.stderr);
  assert.equal(result.status, 0, result.stderr); assert.equal(result.error, undefined);
  const manifest = JSON.parse(readFileSync(path, "utf8")) as Manifest;
  assert.deepEqual(Object.keys(manifest.endpoints), ["walletApi"]);
  assert.equal(manifest.endpoints.walletApi!.omit, true);
  assert.equal(manifest.endpoints.walletApi!.ingressSettings, "ALLOW_INTERNAL_ONLY");
  assert.deepEqual(manifest.endpoints.walletApi!.httpsTrigger?.invoker, ["private"]);
  const resolved = resolveManifest(manifest); assert.deepEqual(resolved.endpoints, {});
  writeFileSync(join(directory, "resolved-backend.json"), JSON.stringify(resolved));
  const control = structuredClone(manifest); control.endpoints.walletApi!.omit = false;
  assert.deepEqual(Object.keys(resolveManifest(control).endpoints), ["us-central1"]);
  // The control is resolved only in memory. No legacy listener, provider, cloud call or deployment is started.
});
