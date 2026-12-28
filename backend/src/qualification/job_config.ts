import { assertQualificationConfig } from "./config.js";
import type { QualificationConfig } from "./config.js";
import { assertQualificationAmbientEnvironment } from "./environment.js";

export const A3_TARGET = Object.freeze({ service: "nospace-qual-arena", job: "nospace-qual-arena-probe",
  database: "p2_neon_arena", reader: "p2_neon_reader_arena" });
export const QUALIFICATION_JOB_LIMITS = Object.freeze({ taskSeconds: 60, processMs: 55000 });

/** A3 tooling only narrows the accepted profile; existing A1/A2 parsers and service examples remain valid. */
export function assertA3Target(c: QualificationConfig): void {
  assertQualificationConfig(c);
  if (c.service !== A3_TARGET.service || c.neon.database !== A3_TARGET.database || c.neon.user !== A3_TARGET.reader) {
    throw new Error("qualification-target-rejected");
  }
}

/** Native Job metadata only: no fake K_SERVICE, task fanout, retries or alternate project/credentials. */
export function assertQualificationJobEnvironment(c: QualificationConfig, env: NodeJS.ProcessEnv): void {
  assertA3Target(c); assertQualificationAmbientEnvironment(env);
  const execution = env.CLOUD_RUN_EXECUTION;
  if (env.GOOGLE_CLOUD_PROJECT !== c.projectId || env.CLOUD_RUN_JOB !== A3_TARGET.job ||
    typeof execution !== "string" || execution.length > 63 ||
    !/^nospace-qual-arena-probe-[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(execution) ||
    env.CLOUD_RUN_TASK_COUNT !== "1" || env.CLOUD_RUN_TASK_INDEX !== "0" || env.CLOUD_RUN_TASK_ATTEMPT !== "0" ||
    ["K_SERVICE", "K_REVISION", "K_CONFIGURATION"].some(k => Object.hasOwn(env, k))) {
    throw new Error("qualification-environment-rejected");
  }
}
