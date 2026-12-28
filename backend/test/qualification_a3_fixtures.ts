import { parseQualificationConfig } from "../src/qualification/config.js";
import { A3_TARGET } from "../src/qualification/job_config.js";
import { rawQualificationConfig } from "./qualification_fixtures.js";

/** Approved names with intentionally synthetic endpoint/image/secret values; never contact a provider. */
export function a3Config() {
  const raw = rawQualificationConfig(); raw.service = A3_TARGET.service;
  raw.neon.database = A3_TARGET.database; raw.neon.user = A3_TARGET.reader;
  return parseQualificationConfig(raw);
}

/** Native synthetic Job metadata, without a fabricated service identity or live-provider configuration. */
export function jobEnvironment(): NodeJS.ProcessEnv {
  return { GOOGLE_CLOUD_PROJECT: "nospace-stg-arena", CLOUD_RUN_JOB: A3_TARGET.job,
    CLOUD_RUN_EXECUTION: A3_TARGET.job + "-abc12", CLOUD_RUN_TASK_COUNT: "1", CLOUD_RUN_TASK_INDEX: "0", CLOUD_RUN_TASK_ATTEMPT: "0" };
}
