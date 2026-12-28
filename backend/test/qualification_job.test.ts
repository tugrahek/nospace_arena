import assert from "node:assert/strict";
import { test } from "node:test";
import { parseQualificationConfig, assertQualificationEnvironment } from "../src/qualification/config.js";
import { A3_TARGET, assertA3Target, assertQualificationJobEnvironment } from "../src/qualification/job_config.js";
import { qualificationJob } from "../src/qualification/job_manifest.js";
import { qualificationBootstrap } from "../src/qualification/bootstrap.js";
import { armQualificationJobDeadline, createQualificationJobAttempt } from "../src/qualification/job.js";
import { attachedJobSecretTransport, attachedSecretTransport } from "../src/qualification/secret.js";
import { a3Config, jobEnvironment } from "./qualification_a3_fixtures.js";
import { connectedNeon } from "./neon_fixtures.js";
import { qualificationProbe } from "../src/qualification/probe.js";
import { MARKER_QUERY, SESSION_QUERY } from "../src/neon/session.js";

test("A3 narrows approved names without accepting copied, expired or retargeted profiles", t => {
  const c = a3Config(); assertA3Target(c);
  for (const field of ["service", "database", "user"]) {
    const raw = { ...c, neon: { ...c.neon } };
    if (field === "service") raw.service = "nospace-qual-other";
    else if (field === "database") raw.neon.database = "p2_neon_other";
    else raw.neon.user = "p2_neon_reader_other";
    const other = parseQualificationConfig(raw);
    assert.throws(() => qualificationJob(other)); assert.throws(() => qualificationBootstrap(other));
  }
  assert.throws(() => qualificationJob({ ...c }));
  t.mock.method(Date, "now", () => Date.parse(c.neon.sessionExpiresAt));
  assert.throws(() => qualificationJob(c)); assert.throws(() => qualificationBootstrap(c));
});

test("native Job environment refuses service spoofing, fanout, retries, malformed execution and cross-project use", () => {
  const c = a3Config(); assertQualificationJobEnvironment(c, jobEnvironment());
  const patches = [{ K_SERVICE: c.service }, { K_REVISION: "" }, { K_CONFIGURATION: "" },
    { CLOUD_RUN_JOB: "other" }, { CLOUD_RUN_EXECUTION: "PRIVATE_CANARY\n" }, { CLOUD_RUN_EXECUTION: "" },
    { CLOUD_RUN_TASK_COUNT: "2" }, { CLOUD_RUN_TASK_INDEX: "1" }, { CLOUD_RUN_TASK_ATTEMPT: "1" },
    { GOOGLE_CLOUD_PROJECT: "production" }];
  for (const patch of patches) assert.throws(() => assertQualificationJobEnvironment(c, { ...jobEnvironment(), ...patch }));
  for (const key of Object.keys(jobEnvironment())) {
    const env = jobEnvironment(); delete env[key]; assert.throws(() => assertQualificationJobEnvironment(c, env));
  }
});

test("service and Job reject the same ambient overrides without metadata or credential discovery", () => {
  const c = a3Config();
  for (const key of ["GOOGLE_APPLICATION_CREDENTIALS", "FIREBASE_CONFIG", "FIREBASE_AUTH_EMULATOR_HOST", "FIRESTORE_EMULATOR_HOST",
    "DATABASE_URL", "PGHOST", "PGSSLMODE", "NOSPACE_STAGING_CONFIG", "GCE_METADATA_HOST", "GCE_METADATA_IP", "GCE_METADATA_ROOT",
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "pgpassword", "https_proxy"]) {
    assert.throws(() => attachedJobSecretTransport(c, { ...jobEnvironment(), [key]: "PRIVATE_CANARY" }));
    assert.throws(() => assertQualificationEnvironment(c, { K_SERVICE: c.service, GOOGLE_CLOUD_PROJECT: c.projectId, [key]: "" }));
  }
  assert.throws(() => attachedSecretTransport(c, jobEnvironment()));
  assert.throws(() => attachedJobSecretTransport(c, { K_SERVICE: c.service, GOOGLE_CLOUD_PROJECT: c.projectId }));
});

test("Job transport rechecks native metadata and exact numeric secret version before any network work", async () => {
  const c = a3Config(); const env = jobEnvironment(); const send = attachedJobSecretTransport(c, env);
  await assert.rejects(send(c.passwordVersion.replace("/7", "/8")), { message: "qualification-secret-unavailable" });
  env.CLOUD_RUN_TASK_ATTEMPT = "1";
  await assert.rejects(send(c.passwordVersion), { message: "qualification-secret-unavailable" });
});

test("v2 Job candidate explicitly selects identity, one task, zero retries and no auto-execute/server/secret mount", () => {
  const c = a3Config(); const job = qualificationJob(c); const task = job.template.template;
  assert.equal(job.name, `projects/${c.projectId}/locations/europe-west3/jobs/${A3_TARGET.job}`);
  assert.equal(job.template.taskCount, 1); assert.equal(job.template.parallelism, 1);
  assert.equal(task.maxRetries, 0); assert.equal(task.timeout, "60s"); assert.equal(task.serviceAccount, c.runtimeServiceAccount);
  assert.equal(task.executionEnvironment, "EXECUTION_ENVIRONMENT_GEN2");
  const container = task.containers[0]!; assert.equal(container.image, c.image);
  assert.deepEqual(container.args, ["dist/src/qualification/job_main.js"]);
  assert.deepEqual(container.resources.limits, { cpu: "1", memory: "1Gi" });
  assert.deepEqual(JSON.parse(container.env[0]!.value), c);
  for (const forbidden of ["ports", "startupProbe", "livenessProbe", "startExecutionToken", "runExecutionToken", "K_SERVICE",
    "secretKeyRef", "allUsers", "vpcAccess", "PRIVATE_CANARY"]) assert.ok(!JSON.stringify(job).includes(forbidden));
});

test("one-shot attempt invokes existing session/marker primitive once, drains pool and refuses reuse", async () => {
  const c = a3Config(); const f = connectedNeon(); let probes = 0; let closes = 0;
  f.state.session = { ...f.session, db: c.neon.database, role: c.neon.user, login: c.neon.user };
  const attempt = createQualificationJobAttempt(c, jobEnvironment(), async (config, send) => {
    probes++; await qualificationProbe(config, send, () => ({ connect: async () => {
      return f.client;
    }, end: async () => { closes++; } }));
  });
  const result = await attempt(); assert.equal(result.status, "PASS");
  assert.deepEqual(f.calls, [SESSION_QUERY, MARKER_QUERY]); assert.equal(closes, 1);
  await assert.rejects(attempt(), { message: "qualification-job-unavailable" }); assert.equal(probes, 1); await f.db.close();
});

test("attempt errors, close errors and environment drift never yield a success or automatic retry", async () => {
  const c = a3Config(); let calls = 0;
  const failed = createQualificationJobAttempt(c, jobEnvironment(), async () => { calls++; throw new Error("PRIVATE_CANARY"); });
  await assert.rejects(failed(), { message: "qualification-job-unavailable" }); await assert.rejects(failed()); assert.equal(calls, 1);
  const env = jobEnvironment();
  await assert.rejects(createQualificationJobAttempt(c, env, async () => { env.CLOUD_RUN_TASK_ATTEMPT = "1"; })(),
    { message: "qualification-job-unavailable" });
  const f = connectedNeon();
  await assert.rejects(createQualificationJobAttempt(c, jobEnvironment(), async (config, send) => {
    await qualificationProbe(config, send, () => ({ connect: async () => f.client, end: async () => { throw new Error(); } }));
  })(), { message: "qualification-job-unavailable" }); await f.db.close();
});

test("cold/warm labels are never inferred from Job order, execution IDs, elapsed time or shared Node process", async () => {
  const a = await createQualificationJobAttempt(a3Config(), jobEnvironment(), async () => {})();
  const env = { ...jobEnvironment(), CLOUD_RUN_EXECUTION: A3_TARGET.job + "-xyz34" };
  const b = await createQualificationJobAttempt(a3Config(), env, async () => {})();
  assert.equal(a.processInstanceId, b.processInstanceId); assert.notEqual(a.execution, b.execution);
  for (const result of [a, b]) {
    assert.equal(result.containerReuse, "NOT_MEASURED"); assert.equal(result.neonWakeState, "NOT_MEASURED");
    assert.ok(result.probeElapsedMs >= 0); assert.ok(result.processUptimeMs >= 0);
    assert.ok(!JSON.stringify(result).includes("cold")); assert.ok(!JSON.stringify(result).includes("warm"));
  }
});

test("Job process ceiling fires once at55s independently of probe completion and can be disarmed", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] }); let stops = 0;
  const cancel = armQualificationJobDeadline(() => { stops++; });
  t.mock.timers.tick(54999); assert.equal(stops, 0);
  t.mock.timers.tick(1); assert.equal(stops, 1); t.mock.timers.tick(60000); assert.equal(stops, 1); cancel();
  const disarm = armQualificationJobDeadline(() => { stops++; }); disarm();
  t.mock.timers.tick(55000); assert.equal(stops, 1);
});
