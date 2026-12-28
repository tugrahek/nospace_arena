import type { QualificationConfig } from "./config.js";
import { A3_TARGET, assertA3Target, QUALIFICATION_JOB_LIMITS } from "./job_config.js";

/** Pure Cloud Run v2 Job candidate; no execute token, IAM mutation, trigger, API call or deployment. */
export function qualificationJob(c: QualificationConfig) {
  assertA3Target(c);
  return {
    name: `projects/${c.projectId}/locations/${c.region}/jobs/${A3_TARGET.job}`,
    labels: { environment: "isolated-qualification" },
    template: { taskCount: 1, parallelism: 1, template: {
      serviceAccount: c.runtimeServiceAccount, executionEnvironment: "EXECUTION_ENVIRONMENT_GEN2",
      maxRetries: 0, timeout: `${QUALIFICATION_JOB_LIMITS.taskSeconds}s`,
      containers: [{ name: "qualification-probe", image: c.image,
        command: ["node"], args: ["dist/src/qualification/job_main.js"],
        resources: { limits: { cpu: "1", memory: "1Gi" } },
        env: [{ name: "NOSPACE_QUALIFICATION_CONFIG", value: JSON.stringify(c) },
          { name: "GOOGLE_CLOUD_PROJECT", value: c.projectId }],
      }],
    } },
  };
}
