import { assertQualificationConfig } from "./config.js";
import type { QualificationConfig } from "./config.js";

/** Pure Cloud Run v2 request body; no IAM mutation, API call, deployment command or credential is generated. */
export function qualificationService(c: QualificationConfig) {
  assertQualificationConfig(c);
  return {
    name: `projects/${c.projectId}/locations/${c.region}/services/${c.service}`,
    description: "Private synthetic qualification candidate; owner authorization and provider acceptance required",
    labels: { environment: "isolated-qualification" },
    ingress: "INGRESS_TRAFFIC_ALL", invokerIamDisabled: false,
    scaling: { minInstanceCount: 0, maxInstanceCount: 1 },
    template: {
      serviceAccount: c.runtimeServiceAccount, executionEnvironment: "EXECUTION_ENVIRONMENT_GEN2",
      maxInstanceRequestConcurrency: 8, timeout: "30s",
      scaling: { minInstanceCount: 0, maxInstanceCount: 1 },
      containers: [{ name: "qualification", image: c.image,
        command: ["node"], args: ["dist/src/qualification/main.js"],
        ports: [{ containerPort: 8080 }],
        resources: { limits: { cpu: "1", memory: "1Gi" }, cpuIdle: true, startupCpuBoost: false },
        env: [{ name: "NOSPACE_QUALIFICATION_CONFIG", value: JSON.stringify(c) },
          { name: "GOOGLE_CLOUD_PROJECT", value: c.projectId }],
        startupProbe: { httpGet: { path: "/healthz", port: 8080 }, periodSeconds: 5, timeoutSeconds: 2, failureThreshold: 12 },
        livenessProbe: { httpGet: { path: "/healthz", port: 8080 }, periodSeconds: 30, timeoutSeconds: 2, failureThreshold: 3 },
      }],
    },
  };
}

/** Forward bootstrap review inventory only: intentionally contains no executable SQL or grants. */
export function qualificationInventory(c: QualificationConfig) {
  assertQualificationConfig(c);
  return {
    status: "BLOCKED_OWNER_AND_PROVIDER_ACCEPTANCE", executable: false,
    target: { googleProject: c.projectId, region: c.region, neon: c.neon, image: c.image },
    runtime: { identity: c.runtimeServiceAccount, secretVersion: c.passwordVersion,
      privileges: ["secretmanager.versions.access on neon-reader only", "exact direct-TLS read-only Neon reader; no inherited roles"] },
    ownerRequired: ["exact isolated target ownership and residency", "billing plan, budget and separate spending/resource/deploy authority",
      "private invoker allowlist; no allUsers/allAuthenticatedUsers or inherited public invoker",
      "image and source review; Linux lifecycle/RSS and combined wake acceptance",
      "forward bootstrap reviewed separately; SQL001-013 are not a remote migration bundle",
      "reader login and complete effective database/schema/table/column/function/default/parameter/SET-role ACL review",
      "exact diagnostic lineage required by existing Neon marker checks; marker is not ownership or financial authority",
      "version-pinned secret and rotation; admin/publisher separated from runtime",
      "Firebase test-project/UID verification remains a separate closed provider acceptance step",
      "retention, independent restore target, RPO/RTO and exact-ID UNKNOWN reconciliation"],
    closed: ["readyz", "identity", "progress", "entitlements", "financial routes", "workers", "durable limiter ports", "mobile origins"],
    capacity: { readerPoolPerProcess: 8, twoOverlappingProcesses: 16, operatorReserve: "OWNER_REQUIRED",
      note: "Max instances is not a hard cost/connection cap; count all revisions/pools and provider reserve." },
  };
}
