import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { envelope, wire } from "./http_transport_fixtures.js";
import { rawQualificationConfig } from "./qualification_fixtures.js";

/** Run an actual entry with a scrubbed environment; collect fixed output and bound child lifetime. */
function child(t: TestContext, entry: string, env: NodeJS.ProcessEnv, args: string[] = []) {
  const processChild = spawn(process.execPath, [entry, ...args], { env: { SystemRoot: process.env.SystemRoot, ...env }, windowsHide: true });
  let out = ""; let err = "";
  processChild.stdout.on("data", chunk => { out += String(chunk); });
  processChild.stderr.on("data", chunk => { err += String(chunk); });
  const timer = setTimeout(() => processChild.kill(), 10000);
  const exited = new Promise<number | null>((resolve, reject) => {
    processChild.on("error", reject); processChild.on("exit", code => { clearTimeout(timer); resolve(code); });
  });
  t.after(async () => { processChild.kill(); await exited; });
  const listening = new Promise<void>((resolve, reject) => {
    processChild.stdout.on("data", () => { if (out.includes("transport-listening")) resolve(); });
    void exited.then(() => reject(new Error("entry-exited-before-listening")), reject);
  });
  void listening.catch(() => {});
  return { processChild, exited, listening, output: () => ({ out, err }) };
}

test("qualification entry refuses missing/invalid/ambient configuration without SDK logs or a listener", async t => {
  const entry = fileURLToPath(new URL("../src/qualification/main.js", import.meta.url));
  const c = rawQualificationConfig();
  for (const env of [{}, { NOSPACE_QUALIFICATION_CONFIG: "PRIVATE_CANARY" },
    { NOSPACE_QUALIFICATION_CONFIG: JSON.stringify({ ...c, projectId: "nospace-qual-example" }),
      K_SERVICE: c.service, GOOGLE_CLOUD_PROJECT: c.projectId },
    { NOSPACE_QUALIFICATION_CONFIG: JSON.stringify(c), K_SERVICE: c.service, GOOGLE_CLOUD_PROJECT: c.projectId,
      GOOGLE_APPLICATION_CREDENTIALS: "PRIVATE_CANARY" }]) {
    const p = child(t, entry, env); assert.equal(await p.exited, 1);
    assert.deepEqual(p.output(), { out: "", err: "qualification-startup-unavailable\n" });
  }
});

test("qualification process serves liveness while readiness and every domain/probe route stay closed with no provider work", async t => {
  const reservation = createServer(); await new Promise<void>(resolve => reservation.listen(0, "127.0.0.1", resolve));
  const address = reservation.address(); assert.ok(address && typeof address !== "string");
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  const c = rawQualificationConfig();
  const p = child(t, fileURLToPath(new URL("../src/qualification/main.js", import.meta.url)), {
    PORT: String(address.port), K_SERVICE: c.service, GOOGLE_CLOUD_PROJECT: c.projectId,
    NOSPACE_QUALIFICATION_CONFIG: JSON.stringify(c),
  });
  await p.listening;
  assert.deepEqual(envelope(await wire(address.port, "GET /healthz HTTP/1.1\r\nHost: localhost\r\n\r\n"), 200), { status: "ok" });
  for (const path of ["/readyz", "/qualification/probe", "/v1/progress", "/v1/account-binding", "/v1/purchases", "/v1/entitlements"]) {
    assert.deepEqual(envelope(await wire(address.port, `GET ${path} HTTP/1.1\r\nHost: localhost\r\n\r\n`), 503),
      { error: "service-not-configured" });
  }
  assert.deepEqual(p.output(), { out: "transport-listening\n", err: "" });
});

test("offline CLI emits only service/inventory JSON and fails closed without reflecting invalid configuration", async t => {
  const tool = fileURLToPath(new URL("../../tools/qualification_prepare.mjs", import.meta.url));
  const dir = await mkdtemp(".cache/qualification-prepare-"); const input = `${dir}/input.json`;
  await writeFile(input, JSON.stringify(rawQualificationConfig()));
  for (const kind of ["service", "inventory"]) {
    const p = child(t, tool, {}, [kind, input]); assert.equal(await p.exited, 0); assert.equal(p.output().err, "");
    const output = JSON.parse(p.output().out);
    if (kind === "service") {
      assert.equal(output.invokerIamDisabled, false);
      assert.equal(output.name, "projects/nospace-stg-arena/locations/europe-west3/services/nospace-qual-example");
    }
    else assert.equal(output.executable, false);
  }
  await writeFile(input, JSON.stringify({ ...rawQualificationConfig(), projectId: "nospace-qual-example" }));
  const rejectedTarget = child(t, tool, {}, ["service", input]); assert.equal(await rejectedTarget.exited, 1);
  assert.deepEqual(rejectedTarget.output(), { out: "", err: "qualification-prepare-failed\n" });
  await writeFile(input, "PRIVATE_CANARY");
  const p = child(t, tool, {}, ["service", input]); assert.equal(await p.exited, 1);
  assert.deepEqual(p.output(), { out: "", err: "qualification-prepare-failed\n" });
});
