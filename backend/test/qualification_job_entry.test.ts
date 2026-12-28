import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { a3Config, jobEnvironment } from "./qualification_a3_fixtures.js";

/** Scrub ambient credentials; never launch a valid live-provider Job in an offline test. */
async function child(entry: string, env: NodeJS.ProcessEnv, args: string[] = []) {
  const p = spawn(process.execPath, [entry, ...args], { env: { SystemRoot: process.env.SystemRoot, ...env }, windowsHide: true });
  let out = ""; let err = "";
  p.stdout.on("data", b => { out += String(b); }); p.stderr.on("data", b => { err += String(b); });
  const timer = setTimeout(() => p.kill(), 10000);
  const code = await new Promise<number | null>((resolve, reject) => {
    p.on("error", reject); p.on("close", resolve);
  }).finally(() => clearTimeout(timer));
  return { code, out, err };
}

test("actual Job entry rejects invalid/service/retry/ambient profiles with fixed failure and no provider request or server", async () => {
  const entry = fileURLToPath(new URL("../src/qualification/job_main.js", import.meta.url));
  const c = a3Config(); const valid = { ...jobEnvironment(), NOSPACE_QUALIFICATION_CONFIG: JSON.stringify(c) };
  const wrongTarget = { ...c, neon: { ...c.neon, database: "p2_neon_other" } };
  for (const env of [{}, { NOSPACE_QUALIFICATION_CONFIG: "PRIVATE_CANARY" },
    { ...valid, K_SERVICE: c.service }, { ...valid, CLOUD_RUN_TASK_ATTEMPT: "1" },
    { ...valid, NOSPACE_QUALIFICATION_CONFIG: JSON.stringify(wrongTarget) },
    { ...valid, GOOGLE_APPLICATION_CREDENTIALS: "PRIVATE_CANARY" }]) {
    assert.deepEqual(await child(entry, env), { code: 1, out: "", err: "qualification-job-unavailable\n" });
  }
});

test("offline A3 CLI emits Job/bootstrap review candidates, never runs SQL, and refuses non-approved names or extra arguments", async () => {
  const tool = fileURLToPath(new URL("../../tools/qualification_prepare.mjs", import.meta.url));
  const dir = await mkdtemp(".cache/qualification-a3-prepare-"); const input = `${dir}/input.json`;
  await writeFile(input, JSON.stringify(a3Config()));
  for (const kind of ["job", "bootstrap"]) {
    const p = await child(tool, {}, [kind, input]); assert.equal(p.code, 0); assert.equal(p.err, "");
    const result = JSON.parse(p.out);
    if (kind === "job") assert.equal(result.template.template.maxRetries, 0);
    else { assert.equal(result.executable, false); assert.ok(result.activation.startsWith("BLOCKED")); }
  }
  assert.deepEqual(await child(tool, {}, ["bootstrap", input, "--execute"]),
    { code: 1, out: "", err: "qualification-prepare-failed\n" });
  const c = a3Config(); await writeFile(input, JSON.stringify({ ...c, service: "nospace-qual-other" }));
  assert.deepEqual(await child(tool, {}, ["job", input]), { code: 1, out: "", err: "qualification-prepare-failed\n" });
});
