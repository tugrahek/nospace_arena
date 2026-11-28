import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { after, beforeEach, test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import type { CollectionReference } from "firebase-admin/firestore";
import { createApi } from "../src/api.js";
import { dispatchHttp } from "../src/functions.js";
import { validateApiConfiguration } from "../src/api_contracts.js";
import type { ApiRequest, ApiResponse } from "../src/api_contracts.js";
import { PurchaseCreditService } from "../src/purchase_credit_service.js";
import { PlayClient } from "../src/play_client.js";
import { auth, clearEmulator, deployment, emulatorDatabase, testKeys } from "./verification-fixtures.js";

const db = emulatorDatabase();
beforeEach(clearEmulator);
after(() => db.terminate());
const endpoint = "http://127.0.0.1:5001/demo-nospace-wallet/us-central1/walletApi/v1/purchases/verify";
const configuration = { mode: "local-test" as const, deployment };
const authCanary = "A34D2_AUTH_SYNTHETIC";

/** Capture all emulator fixture documents and revisions, including nested collections. */
async function applicationSnapshot(): Promise<string> {
  const rows: unknown[] = [];
  async function visit(collection: CollectionReference): Promise<void> {
    for (const doc of (await collection.get()).docs) {
      rows.push([doc.ref.path, doc.data(), doc.updateTime.toMillis()]);
      for (const child of await doc.ref.listCollections()) await visit(child);
    }
  }
  for (const collection of await db.listCollections()) await visit(collection);
  return JSON.stringify(rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
}

/** Only the application's fixed public error envelope is accepted here. */
function assertApplicationError(result: ApiResponse, status: number): void {
  assert.equal(result.status, status);
  assert.equal(result.headers["Cache-Control"], "no-store");
  assert.match(result.headers["Content-Type"]!, /^application\/json/u);
  const encoded = JSON.stringify(result.body);
  assert.deepEqual(Object.keys(result.body as object), ["error"]);
  for (const forbidden of [authCanary, "B34D2", "private-url", "stack", "cause", "Bearer"]) {
    assert.equal(encoded.includes(forbidden), false);
  }
  assert.doesNotThrow(() => JSON.parse(encoded));
}

test("installed parser precedes HTTP dispatch and public HTTPS options expose no parser hook", async () => {
  const runtime = await readFile("node_modules/firebase-tools/lib/emulator/functionsEmulatorRuntime.js", "utf8");
  const parser = runtime.indexOf("app.use(bodyParser.json({");
  const route = runtime.indexOf("app.all(`/*`");
  const dispatch = runtime.indexOf("await runHTTPS(trigger, [req, res])");
  assert.ok(parser > 0 && route > parser && dispatch > route);
  const declarations = await readFile("node_modules/firebase-functions/lib/v2/providers/https.d.ts", "utf8");
  const options = declarations.slice(declarations.indexOf("export interface HttpsOptions"), declarations.indexOf("export interface CallableOptions"));
  assert.doesNotMatch(options, /(?:bodyParser|rawBody|disableParser)\??\s*:/u);
});

test("malformed framework inputs characterize canary exposure and leave all application data unchanged", async () => {
  await db.doc("wallets/owner-a").set({ schemaVersion: 1, uid: "owner-a", paidBalance: 321,
    version: 4, status: "active", updatedAt: Timestamp.now() });
  const before = await applicationSnapshot();
  const ready = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(ready.status, 503);
  assert.deepEqual(await ready.json(), { error: "service-not-configured" });
  const samples = ["B34D2A", '{"purchaseToken":"B34D2B"', '{"x":B34D2C}',
    '{"purchaseToken":"B34D2D"} trailing', '{"purchaseToken":"B34D2E","x":"\\q"}'];
  const findings: Record<string, unknown>[] = [];
  for (const [index, rawBody] of samples.entries()) {
    const marker = `B34D2${String.fromCharCode(65 + index)}`;
    const result = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json",
      authorization: `Bearer ${authCanary}` }, body: rawBody });
    const body = await result.text();
    assert.equal(result.status, 400);
    assert.equal(result.headers.get("cache-control"), null);
    assert.match(result.headers.get("content-type")!, /text\/html/u);
    findings.push({ sample: index, status: result.status, json: false, noStore: false,
      bodyMarkerInResponse: body.includes(marker), authMarkerInResponse: body.includes(authCanary) });
  }
  assert.equal(await applicationSnapshot(), before);
  // Framework stderr is asynchronously forwarded to the ignored parent emulator log.
  await new Promise((resolve) => setTimeout(resolve, 500));
  const logPath = process.env.NOSPACE_TRANSPORT_REVIEW_LOG;
  if (logPath !== undefined) assert.ok(logPath.startsWith(".cache/"));
  const log = logPath === undefined ? null : await readFile(logPath, "utf8");
  for (const [index, row] of findings.entries()) {
    const marker = `B34D2${String.fromCharCode(65 + index)}`;
    row.bodyMarkerInLog = log?.includes(marker) ?? null;
    row.bodyPrefixInLog = log?.includes("B34D2") ?? null;
    row.authMarkerInLog = log?.includes(authCanary) ?? null;
    row.logObservation = log === null ? "not captured: inspect completed emulator log separately" : "live parent log: confirm after emulator exit";
  }
  const findingsPath = process.env.NODE_ENV === "production" ? ".cache/step34d2-transport-findings-production.json" :
    ".cache/step34d2-transport-findings.json";
  await writeFile(findingsPath, JSON.stringify(findings, null, 2));
  // Exposure is characterized, not silently accepted as a fixed transport contract.
  assert.equal(findings.length, 5);
});

test("malformed application bodies cannot reach credit, Play or KMS services", async () => {
  let creditCalls = 0; let playCalls = 0; let keyCalls = 0;
  const keys = testKeys();
  const play = new PlayClient({ async request() { playCalls++; throw new Error("B34D2-private-url"); } });
  const service = new PurchaseCreditService(db, auth, play, {
    async wrap(key) { keyCalls++; return keys.wrap(key); },
    async unwrap(key, version) { keyCalls++; return keys.unwrap(key, version); },
  }, deployment);
  service.verifyAndCredit = async () => { creditCalls++; throw new Error("B34D2-private-url"); };
  const api = createApi({ db, auth, purchases: service, configuration });
  const before = await applicationSnapshot();
  for (const body of ["B34D2A", '{"purchaseToken":"B34D2B"', "[]", '{"uid":"B34D2C"}']) {
    assertApplicationError(await api({ method: "POST", path: "/v1/purchases/verify",
      headers: { authorization: "Bearer good-a", "content-type": "application/json" }, rawBody: Buffer.from(body) }), 400);
  }
  assert.deepEqual([creditCalls, playCalls, keyCalls], [0, 0, 0]);
  assert.equal(await applicationSnapshot(), before);
});

test("all application error status families enforce JSON no-store and redaction", async () => {
  const service = new PurchaseCreditService(db, auth, new PlayClient({ async request() { throw new Error("B34D2-private-url"); } }), testKeys(), deployment);
  const api = createApi({ db, auth, purchases: service, configuration, clock: () => 1_800_000_010_000 });
  const base: ApiRequest = { method: "POST", path: "/v1/account-binding", rawBody: Buffer.from("{}"),
    headers: { authorization: "Bearer good-a", "content-type": "application/json" } };
  const cases: [ApiRequest, number][] = [
    [{ ...base, rawBody: Buffer.from("B34D2") }, 400],
    [{ ...base, headers: { ...base.headers, authorization: `Bearer ${authCanary}` } }, 401],
    [{ ...base, path: "/v1/unknown" }, 404],
    [{ ...base, method: "DELETE" }, 405],
    [{ ...base, rawBody: Buffer.alloc(32769) }, 413],
    [{ ...base, headers: { ...base.headers, "content-type": "text/plain" } }, 415],
  ];
  for (const [req, expected] of cases) assertApplicationError(await api(req), expected);
  for (let index = 0; index < 10; index++) assert.equal((await api(base)).status, 200);
  assertApplicationError(await api(base), 429);
  const unavailable = createApi({ db, configuration, purchases: service, auth: {
    async verifyIdToken() { throw { code: "auth/network-request-failed", message: authCanary }; },
  } });
  assertApplicationError(await unavailable(base), 503);
  assertApplicationError(await dispatchHttp(base, async () => { throw new Error(`B34D2-private-url-${authCanary}`); }), 503);
  assertApplicationError(await dispatchHttp(base), 503);
  assert.throws(() => validateApiConfiguration(db, { mode: "production", deployment }), /production-adapters-unavailable/u);
});
