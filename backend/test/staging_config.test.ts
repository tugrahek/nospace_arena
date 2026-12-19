import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { assertStagingConfig, assertStagingEnvironment, parseStagingConfig, stagingConfigDigest } from "../src/staging/config.js";

function sample() {
  const c = JSON.parse(readFileSync("ops/staging-config.example.json", "utf8"));
  c.deploymentIdentity = "a".repeat(64); c.schemaDigest = "b".repeat(64);
  c.image = c.image.replace("REPLACE_WITH_REVIEWED_IMAGE_DIGEST", "c".repeat(64));
  c.proxyImage = c.proxyImage.replace("REPLACE_WITH_REVIEWED_PROXY_DIGEST", "d".repeat(64));
  c.sessionExpiresAt = new Date(Date.now() + 3600000).toISOString(); c.invokerExceptionApproved = true; return c;
}

function renderFixture() {
  const base = resolve("../.godot/p2-infrastructure-implementation-20261218-01", "config-" + randomBytes(6).toString("hex"));
  mkdirSync(base, { recursive: true }); const c = sample();
  c.schemaDigest = execFileSync(process.execPath, ["tools/staging_acceptance.mjs", "schema-digest"], { encoding: "utf8" }).trim();
  const config = resolve(base, "configuration.json"); writeFileSync(config, JSON.stringify(c));
  const run = (file: string, extra: string[]) => execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-File", "ops/" + file,
    "-ConfigPath", config, ...extra], { encoding: "utf8", windowsHide: true, timeout: 30000 });
  const rendered = resolve(base, "definitions"); assert.match(run("staging-infrastructure.ps1", ["-OutputDirectory", rendered]), /no cloud resources/u);
  return { base, rendered, run };
}

function changeField(value: unknown, field: string, next: unknown): unknown {
  const changed = structuredClone(value) as Record<string, unknown>; const keys = field.split("."); let cursor = changed;
  for (const key of keys.slice(0, -1)) cursor = cursor[key] as Record<string, unknown>;
  if (next === undefined) delete cursor[keys.at(-1)!]; else cursor[keys.at(-1)!] = next;
  return changed;
}
test("staging configuration rejects production, unpinned artifacts, open ingress, long sessions and unknown fields", () => {
  const c = parseStagingConfig(sample()); assert.ok(Object.isFrozen(c)); assert.ok(Object.isFrozen(c.syntheticUids));
  for (const patch of [{ projectId: "nospace-production" }, { mode: "production" }, { testerCidrs: ["0.0.0.0/0"] },
    { sqlInstance: "other-project:europe-west1:nospace-stg-sql" }, { image: "backend:latest" }, { invokerExceptionApproved: false },
    { runtimeServiceAccount: "owner@other.iam.gserviceaccount.com" }, { sessionExpiresAt: "2099-01-01T00:00:00Z" },
    { unexpected: true }, { kmsDecryptVersions: [] }, { syntheticUids: ["../owner"] }, { database: "p1_lifecycle_preserved" }]) {
    assert.throws(() => parseStagingConfig({ ...sample(), ...patch }), /invalid-staging/u);
  }
  assert.throws(() => assertStagingConfig({ ...c }), /unavailable/u);
  assert.throws(() => assertStagingConfig(c, Date.parse(c.sessionExpiresAt)), /unavailable/u);
  assert.notEqual(stagingConfigDigest(c), stagingConfigDigest({ ...c, hostname: "staging.changed.invalid" }));
});
test("staging environment rejects emulator, key file, wrong service and cloud project before credentials", () => {
  const c = parseStagingConfig(sample()); assertStagingEnvironment(c, { K_SERVICE: c.service });
  for (const env of [{ K_SERVICE: "other" }, { K_SERVICE: c.service, FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" },
    { K_SERVICE: c.service, FIREBASE_AUTH_EMULATOR_HOST: "localhost:9099" },
    { K_SERVICE: c.service, GOOGLE_APPLICATION_CREDENTIALS: "CANARY.json" }, { K_SERVICE: c.service, GOOGLE_CLOUD_PROJECT: "other" }]) {
    assert.throws(() => assertStagingEnvironment(c, env), /rejected/u);
  }
});

test("dedicated staging project contract rejects coherently rebound existing test projects", () => {
  assert.match(parseStagingConfig(sample()).projectId, /^nospace-stg-/u);
  for (const project of ["nospace-legacy-test", "demo-nospace-wallet"]) {
    const existing = JSON.parse(JSON.stringify(sample()).replaceAll("nospace-stg-example", project));
    assert.throws(() => parseStagingConfig(existing), /invalid-staging/u);
  }
});
test("offline infrastructure renderer and recovery preparations are local, stopped-by-default and security constrained", () => {
  const { base, rendered, run } = renderFixture();
  const report = JSON.parse(execFileSync(process.execPath, ["tools/staging_acceptance.mjs", "bundle", "--directory", rendered], { encoding: "utf8" }));
  assert.equal(report.localDefinitions, "PASS"); assert.equal(report.p1, "OPEN");
  assert.match(run("dense-environment.ps1", ["-OutputDirectory", resolve(base, "dense")]), /no benchmark/u);
  const dense = JSON.parse(readFileSync(resolve(base, "dense/dense-preparation.json"), "utf8"));
  assert.equal(dense.acceptance.fencedReservations, 97); assert.equal(dense.acceptance.lifetimeMiB, 512);
  assert.match(run("restore-drill.ps1", ["-OutputDirectory", resolve(base, "restore"), "-RestoreInstance", "nospace-stg-restore-test",
    "-RestoreTimeUtc", new Date(Date.now() - 60000).toISOString()]), /no cloud action/u);
  const restore = JSON.parse(readFileSync(resolve(base, "restore/restore-plan.json"), "utf8"));
  assert.equal(restore.overwrite, false); assert.equal(restore.financialServing, "DISABLED");
});

test("offline Gen2 bundle rejects resource, billing, scaling and private-ingress drift", async t => {
  const { rendered } = renderFixture(); const file = resolve(rendered, "run-service.json");
  const original = JSON.parse(readFileSync(file, "utf8"));
  const cases: [string, unknown][] = [
    ["template.executionEnvironment", "EXECUTION_ENVIRONMENT_GEN1"],
    ["template.containers.0.resources.limits.cpu", "0.5"], ["template.containers.1.resources.limits.cpu", "0.25"],
    ["template.containers.0.resources.limits.cpu", "2"], ["template.containers.1.resources.limits.cpu", "2"],
    ["template.containers.0.resources.limits.memory", "2Gi"], ["template.containers.1.resources.limits.memory", "512Mi"],
    ["template.containers.0.resources.cpuIdle", false], ["template.containers.0.resources.cpuIdle", undefined],
    ["template.containers.1.resources.cpuIdle", false], ["template.containers.1.resources.cpuIdle", undefined],
    ["scaling.minInstanceCount", 1], ["scaling.maxInstanceCount", 2],
    ["template.scaling.minInstanceCount", 1], ["template.scaling.maxInstanceCount", 2],
    ["ingress", "INGRESS_TRAFFIC_ALL"], ["defaultUriDisabled", false], ["invokerIamDisabled", false],
    ["template.vpcAccess.egress", "ALL_TRAFFIC"],
    ["template.containers.1.args", original.template.containers[1].args.filter((arg: string) => arg !== "--private-ip")],
  ];
  const validate = () => execFileSync(process.execPath, ["tools/staging_acceptance.mjs", "bundle", "--directory", rendered], { encoding: "utf8" });
  try {
    for (const [field, next] of cases) await t.test(`${field}=${String(next)}`, () => {
      writeFileSync(file, JSON.stringify(changeField(original, field, next)));
      assert.throws(validate, /staging-offline-validation-failed/u);
    });
  } finally { writeFileSync(file, JSON.stringify(original)); }
  assert.equal(JSON.parse(validate()).localDefinitions, "PASS");
});
