import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { QualificationConfig } from "./config.js";
import { assertQualificationJobEnvironment, QUALIFICATION_JOB_LIMITS } from "./job_config.js";
import { qualificationProbe } from "./probe.js";
import { attachedJobSecretTransport } from "./secret.js";

const processInstanceId = randomUUID();
type Probe = typeof qualificationProbe;

/** Arm the process ceiling independently of dependency timers; cancellation cannot turn failure into success. */
export function armQualificationJobDeadline(stop: () => void): () => void {
  const timer = setTimeout(stop, QUALIFICATION_JOB_LIMITS.processMs);
  return () => clearTimeout(timer);
}

/** One explicit, single-use attempt. Timings cover this process/probe, never container reuse or Neon wake state. */
export function createQualificationJobAttempt(c: QualificationConfig, env: NodeJS.ProcessEnv, probe: Probe = qualificationProbe) {
  let used = false;
  return async () => {
    try {
      if (used) throw new Error(); used = true;
      assertQualificationJobEnvironment(c, env);
      const start = performance.now();
      await probe(c, attachedJobSecretTransport(c, env));
      assertQualificationJobEnvironment(c, env);
      return Object.freeze({ kind: "qualification-job-result", status: "PASS", scope: "session-marker-only",
        execution: env.CLOUD_RUN_EXECUTION!, processInstanceId, probeElapsedMs: performance.now() - start,
        processUptimeMs: process.uptime() * 1000, containerReuse: "NOT_MEASURED", neonWakeState: "NOT_MEASURED" });
    } catch { throw new Error("qualification-job-unavailable"); }
  };
}
