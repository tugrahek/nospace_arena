import { isIP } from "node:net";
import { createHash } from "node:crypto";

export interface StagingConfig {
  readonly mode: "isolated-staging";
  readonly lifecycle: "on-demand";
  readonly projectId: string;
  readonly region: string;
  readonly service: string;
  readonly sqlInstance: string;
  readonly database: string;
  readonly runtimeServiceAccount: string;
  readonly deploymentIdentity: string;
  readonly schemaDigest: string;
  readonly image: string;
  readonly proxyImage: string;
  readonly kmsEncryptVersion: string;
  readonly kmsDecryptVersions: readonly string[];
  readonly testerCidrs: readonly string[];
  readonly syntheticUids: readonly string[];
  readonly hostname: string;
  readonly sessionExpiresAt: string;
  readonly invokerExceptionApproved: true;
}
const issued = new WeakSet<object>();
const recoveryIssued = new WeakSet<object>();
const HASH = /^[a-f0-9]{64}$/u;
export const STAGING_LIMITS = Object.freeze({ sessionMs: 12 * 60 * 60 * 1000, dependencyMs: 5000, poolMs: 1000, poolSize: 8 });
function requireValue(ok: unknown): asserts ok { if (!ok) throw new Error("invalid-staging-configuration"); }
function cidr(value: string): boolean {
  const parts = value.split("/");
  return parts.length === 2 && isIP(parts[0]!) === 4 && /^\d{1,2}$/u.test(parts[1]!) &&
    Number(parts[1]) >= 24 && Number(parts[1]) <= 32;
}
/** Validate owner-supplied staging identity before constructing credentials, pools or listeners. */
export function parseStagingConfig(value: unknown, now = Date.now()): Readonly<StagingConfig> {
  return parseConfig(value, now, false);
}
/** Validate retained configuration for read-only reconciliation; never issues an active session. */
export function parseStagingRecoveryConfig(value: unknown, now = Date.now()): Readonly<StagingConfig> {
  return parseConfig(value, now, true);
}
function parseConfig(value: unknown, now: number, recovery: boolean): Readonly<StagingConfig> {
  requireValue(!!value && typeof value === "object" && !Array.isArray(value));
  const c = value as StagingConfig;
  const fields = ["mode", "lifecycle", "projectId", "region", "service", "sqlInstance", "database", "runtimeServiceAccount",
    "deploymentIdentity", "schemaDigest", "image", "proxyImage", "kmsEncryptVersion", "kmsDecryptVersions", "testerCidrs",
    "syntheticUids", "hostname", "sessionExpiresAt", "invokerExceptionApproved"];
  requireValue(Object.keys(c).length === fields.length && fields.every(k => Object.hasOwn(c, k)));
  requireValue(c.mode === "isolated-staging" && c.lifecycle === "on-demand" && c.invokerExceptionApproved === true);
  requireValue(typeof c.projectId === "string" && /^nospace-stg-[a-z0-9-]{3,17}$/u.test(c.projectId));
  requireValue(typeof c.region === "string" && /^[a-z]+-[a-z]+\d$/u.test(c.region));
  requireValue(typeof c.service === "string" && /^nospace-stg-[a-z0-9-]{1,25}$/u.test(c.service));
  requireValue(typeof c.sqlInstance === "string" && c.sqlInstance.startsWith(`${c.projectId}:${c.region}:nospace-stg-`) &&
    /^[a-z0-9:-]+$/u.test(c.sqlInstance));
  requireValue(typeof c.database === "string" && /^p2_staging_[a-z0-9_]{1,30}$/u.test(c.database));
  requireValue(c.runtimeServiceAccount === `nospace-stg-runtime@${c.projectId}.iam.gserviceaccount.com`);
  requireValue(typeof c.deploymentIdentity === "string" && HASH.test(c.deploymentIdentity) && !/^0+$/u.test(c.deploymentIdentity));
  requireValue(typeof c.schemaDigest === "string" && HASH.test(c.schemaDigest) && !/^0+$/u.test(c.schemaDigest));
  requireValue(typeof c.image === "string" && c.image.startsWith(`${c.region}-docker.pkg.dev/${c.projectId}/staging/backend@sha256:`) && HASH.test(c.image.split(":").at(-1)!));
  requireValue(typeof c.proxyImage === "string" && /^gcr\.io\/cloud-sql-connectors\/cloud-sql-proxy@sha256:[a-f0-9]{64}$/u.test(c.proxyImage));
  validateLists(c);
  requireValue(typeof c.hostname === "string" && /^staging\.[a-z0-9.-]+\.[a-z]{2,}$/u.test(c.hostname));
  const expiry = typeof c.sessionExpiresAt === "string" ? Date.parse(c.sessionExpiresAt) : NaN;
  requireValue(Number.isFinite(expiry) && ((recovery && expiry <= now) || (expiry > now && expiry - now <= STAGING_LIMITS.sessionMs)));
  const result = Object.freeze({ ...c, kmsDecryptVersions: Object.freeze([...c.kmsDecryptVersions]),
    testerCidrs: Object.freeze([...c.testerCidrs]), syntheticUids: Object.freeze([...c.syntheticUids]) });
  (recovery ? recoveryIssued : issued).add(result); return result;
}
function validateLists(c: StagingConfig): void {
  const prefix = `projects/${c.projectId}/locations/${c.region}/keyRings/nospace-stg/cryptoKeys/envelopes/cryptoKeyVersions/`;
  requireValue(typeof c.kmsEncryptVersion === "string" && c.kmsEncryptVersion.startsWith(prefix) && /^[1-9]\d*$/u.test(c.kmsEncryptVersion.slice(prefix.length)));
  requireValue(Array.isArray(c.kmsDecryptVersions) && c.kmsDecryptVersions.length > 0 && c.kmsDecryptVersions.length <= 32 &&
    c.kmsDecryptVersions.includes(c.kmsEncryptVersion) && c.kmsDecryptVersions.every(v => typeof v === "string" && v.startsWith(prefix) && /^[1-9]\d*$/u.test(v.slice(prefix.length))));
  requireValue(Array.isArray(c.testerCidrs) && c.testerCidrs.length > 0 && c.testerCidrs.length <= 8 && c.testerCidrs.every(v => typeof v === "string" && cidr(v)));
  requireValue(Array.isArray(c.syntheticUids) && c.syntheticUids.length > 0 && c.syntheticUids.length <= 20 &&
    c.syntheticUids.every(v => typeof v === "string" && /^[a-zA-Z0-9_-]{1,128}$/u.test(v) && !/^__.*__$/u.test(v)));
}
/** Canonical configuration binding: this hash identifies the owner-reviewed marker, never grants authority. */
export function stagingConfigDigest(c: StagingConfig): string {
  const canonical = Object.fromEntries(Object.entries(c).sort(([a], [b]) => a.localeCompare(b)));
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}
/** Stable publication scope; an owner-approved session may change expiry only. Not an authority credential. */
export function stagingPublicationBinding(c: StagingConfig): Readonly<Record<string, unknown>> {
  const { sessionExpiresAt: _expiry, ...binding } = c;
  return Object.freeze(binding);
}
/** Structural casts cannot issue configuration provenance; expiry fails closed on every operation. */
export function assertStagingConfig(config: StagingConfig, now = Date.now()): void {
  if (!issued.has(config) || Date.parse(config.sessionExpiresAt) <= now) throw new Error("staging-session-unavailable");
}
/** Recovery provenance permits exact lookup only, including after expiry; serialized casts cannot issue it. */
export function assertStagingRecoveryConfig(config: StagingConfig): void {
  if (!issued.has(config) && !recoveryIssued.has(config)) throw new Error("staging-recovery-unavailable");
}
/** A staging image only accepts an attached workload identity, never emulator or key-file credentials. */
export function assertStagingEnvironment(c: StagingConfig, env: NodeJS.ProcessEnv): void {
  assertStagingConfig(c);
  for (const k of ["FIRESTORE_EMULATOR_HOST", "FIREBASE_AUTH_EMULATOR_HOST", "GOOGLE_APPLICATION_CREDENTIALS"]) {
    if (env[k] !== undefined) throw new Error("staging-environment-rejected");
  }
  if (env.K_SERVICE !== c.service || (env.GOOGLE_CLOUD_PROJECT !== undefined && env.GOOGLE_CLOUD_PROJECT !== c.projectId)) {
    throw new Error("staging-environment-rejected");
  }
}
