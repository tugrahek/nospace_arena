import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { assertQualificationConfig, assertQualificationEnvironment, parseQualificationConfig,
  QUALIFICATION_TARGET, readQualificationConfig } from "../src/qualification/config.js";
import { parseNeonConfig } from "../src/neon/config.js";
import { qualificationInventory, qualificationService } from "../src/qualification/manifest.js";
import { qualificationFixture, rawQualificationConfig } from "./qualification_fixtures.js";

test("qualification example remains inactive; strict parsing freezes both levels and rejects copies", () => {
  assert.throws(() => readQualificationConfig(readFileSync("ops/qualification-config.example.json", "utf8")));
  const c = qualificationFixture(); assertQualificationConfig(c);
  assert.ok(Object.isFrozen(c) && Object.isFrozen(c.neon));
  assert.throws(() => assertQualificationConfig({ ...c }));
  for (const value of [undefined, "{PRIVATE_CANARY", "x".repeat(16385)]) {
    assert.throws(() => readQualificationConfig(value), { message: "qualification-config-invalid" });
  }
  const json = JSON.stringify(rawQualificationConfig());
  assert.throws(() => readQualificationConfig(json.replace('{"mode":', '{"mode":"production","mode":')));
});

test("qualification configuration rejects credentials, public/production modes and unpinned or cross-project resources", () => {
  const raw = rawQualificationConfig();
  const patches = [{ mode: "production" }, { projectId: "production" }, { region: "bad/region" }, { service: "other" },
    { runtimeServiceAccount: "owner@example.invalid" }, { image: "node:24" },
    { image: raw.image.replace("b".repeat(64), "0".repeat(64)) },
    { image: raw.image.replace("b".repeat(64), "extra:" + "b".repeat(64)) },
    { image: raw.image.replace(`${raw.projectId}/qualification`, "other-project/qualification") },
    { passwordVersion: raw.passwordVersion.replace("/7", "/latest") },
    { passwordVersion: raw.passwordVersion.replace(raw.projectId, "nospace-stg-other") },
    { password: "PRIVATE_CANARY" }, { syntheticOnly: false }, { invokerIamDisabled: true }];
  for (const patch of patches) assert.throws(() => parseQualificationConfig({ ...raw, ...patch }));
  for (const value of [null, [], true, {}, "PRIVATE_CANARY"]) assert.throws(() => parseQualificationConfig(value));
});

test("only the exact approved project is accepted even when all related resources are consistently retargeted", () => {
  const raw = rawQualificationConfig(); const c = parseQualificationConfig(raw);
  assert.equal(c.projectId, "nospace-stg-arena"); assert.equal(c.region, "europe-west3");
  assert.ok(Object.isFrozen(QUALIFICATION_TARGET));
  for (const projectId of ["nospace-qual-example", "nospace-qual-other", "nospace-stg-other", "nospace-stg-arena-evil",
    "nospace-stg-arena2", "NOSPACE-STG-ARENA", "nospace-stg-arena\n", "production"]) {
    assert.throws(() => parseQualificationConfig({ ...raw, projectId,
      runtimeServiceAccount: raw.runtimeServiceAccount.replace(raw.projectId, projectId),
      image: raw.image.replace(raw.projectId, projectId), passwordVersion: raw.passwordVersion.replace(raw.projectId, projectId),
    }), { message: "qualification-config-invalid" });
  }
});

test("approved Run region cannot be switched by a consistently retargeted image", () => {
  const raw = rawQualificationConfig();
  for (const region of ["europe-west1", "europe-west4", "us-east1", "EUROPE-WEST3", "europe-west3\n"]) {
    assert.throws(() => parseQualificationConfig({ ...raw, region, image: raw.image.replace(raw.region, region) }),
      { message: "qualification-config-invalid" });
  }
  const c = parseQualificationConfig(raw); const service = qualificationService(c);
  assert.equal(service.name, "projects/nospace-stg-arena/locations/europe-west3/services/nospace-qual-example");
  assert.equal(service.template.serviceAccount, "nospace-qual-runtime@nospace-stg-arena.iam.gserviceaccount.com");
});

test("qualification pins Neon AWS Frankfurt while generic Neon validation and direct-host variants stay intact", () => {
  const raw = rawQualificationConfig();
  for (const suffix of [".us-east-1.aws.neon.tech", ".eu-west-2.aws.neon.tech", ".eastus2.azure.neon.tech"]) {
    const neon = { ...raw.neon, host: raw.neon.endpointId + suffix };
    assert.equal(parseNeonConfig(neon).host, neon.host, "generic Neon profile remains independent of qualification target");
    assert.throws(() => parseQualificationConfig({ ...raw, neon }), { message: "qualification-config-invalid" });
  }
  const host = raw.neon.endpointId + ".c-2.eu-central-1.aws.neon.tech";
  assert.equal(parseQualificationConfig({ ...raw, neon: { ...raw.neon, host } }).neon.host, host);
  assert.throws(() => parseQualificationConfig({ ...raw, neon: { ...raw.neon, host: host + ".evil.invalid" } }));
});

test("qualification retains Neon pooler, TLS, reader, expiry and lineage guards without broadening them", () => {
  const raw = rawQualificationConfig();
  for (const patch of [{ host: "localhost" }, { transport: "pooled" }, { user: "neon_superuser" },
    { database: "production" }, { password: "PRIVATE_CANARY" }, { syntheticOnly: false },
    { sessionExpiresAt: new Date(0).toISOString() }, { deploymentIdentity: "0".repeat(64) }]) {
    assert.throws(() => parseQualificationConfig({ ...raw, neon: { ...raw.neon, ...patch } }));
  }
});

test("qualification environment rejects ambient credentials/emulators/DB/proxy/metadata overrides before provider work", () => {
  const c = qualificationFixture(); const env = { K_SERVICE: c.service, GOOGLE_CLOUD_PROJECT: c.projectId };
  assertQualificationEnvironment(c, env);
  for (const key of ["GOOGLE_APPLICATION_CREDENTIALS", "FIREBASE_CONFIG", "FIREBASE_AUTH_EMULATOR_HOST", "FIRESTORE_EMULATOR_HOST",
    "DATABASE_URL", "PGHOST", "PGSSLMODE", "NOSPACE_STAGING_CONFIG", "GCE_METADATA_HOST", "GCE_METADATA_IP", "GCE_METADATA_ROOT",
    "HTTP_PROXY", "https_proxy", "ALL_PROXY"]) {
    assert.throws(() => assertQualificationEnvironment(c, { ...env, [key]: "PRIVATE_CANARY" }));
  }
  for (const patch of [{ K_SERVICE: "other" }, { GOOGLE_CLOUD_PROJECT: "other" }, { GOOGLE_CLOUD_PROJECT: undefined }]) {
    assert.throws(() => assertQualificationEnvironment(c, { ...env, ...patch }));
  }
});

test("pure v2 service candidate pins entry/image/account, requires IAM, and never adds proxy/VPC/Firebase or domain ports", () => {
  const c = qualificationFixture(); const service = qualificationService(c); const t = service.template;
  assert.equal(service.invokerIamDisabled, false); assert.equal(service.ingress, "INGRESS_TRAFFIC_ALL");
  assert.deepEqual(service.scaling, { minInstanceCount: 0, maxInstanceCount: 1 });
  assert.equal(t.serviceAccount, c.runtimeServiceAccount); assert.equal(t.maxInstanceRequestConcurrency, 8);
  assert.equal(t.timeout, "30s"); assert.equal(t.containers.length, 1);
  const app = t.containers[0]!;
  assert.equal(app.image, c.image); assert.deepEqual(app.args, ["dist/src/qualification/main.js"]);
  assert.deepEqual(app.resources, { limits: { cpu: "1", memory: "1Gi" }, cpuIdle: true, startupCpuBoost: false });
  assert.equal(app.startupProbe.httpGet.path, "/healthz"); assert.equal(app.livenessProbe.httpGet.path, "/healthz");
  assert.deepEqual(JSON.parse(app.env[0]!.value), c);
  for (const forbidden of ["vpcAccess", "sql-proxy", "allUsers", "FIREBASE_CONFIG", "secretKeyRef", "PRIVATE_CANARY"]) {
    assert.ok(!JSON.stringify(service).includes(forbidden));
  }
});

test("bootstrap inventory is non-executable, leaves all authority gates blocked and counts overlapping reader pools", () => {
  const inventory = qualificationInventory(qualificationFixture());
  assert.equal(inventory.executable, false); assert.equal(inventory.status, "BLOCKED_OWNER_AND_PROVIDER_ACCEPTANCE");
  assert.equal(inventory.capacity.readerPoolPerProcess, 8); assert.equal(inventory.capacity.twoOverlappingProcesses, 16);
  assert.equal(inventory.capacity.operatorReserve, "OWNER_REQUIRED");
  assert.ok(inventory.closed.includes("financial routes") && inventory.closed.includes("durable limiter ports"));
  assert.ok(inventory.ownerRequired.some(v => v.includes("SQL001-013")));
  assert.ok(inventory.ownerRequired.some(v => v.includes("inherited public invoker")));
  assert.throws(() => qualificationInventory({ ...qualificationFixture() }));
});

test("render and probe provenance expire rather than extending an approved session", t => {
  const c = qualificationFixture(); t.mock.method(Date, "now", () => Date.parse(c.neon.sessionExpiresAt));
  assert.throws(() => qualificationService(c)); assert.throws(() => qualificationInventory(c));
});
