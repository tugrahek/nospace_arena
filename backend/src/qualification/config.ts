import { assertNeonConfig, parseNeonConfig } from "../neon/config.js";
import type { NeonConfig } from "../neon/config.js";
import { strictJson } from "../strict_json.js";

export interface QualificationConfig {
  readonly mode: "offline-prepared-qualification";
  readonly projectId: string;
  readonly region: string;
  readonly service: string;
  readonly runtimeServiceAccount: string;
  readonly image: string;
  readonly passwordVersion: string;
  readonly neon: Readonly<NeonConfig>;
}
export const QUALIFICATION_LIMITS = Object.freeze({ configBytes: 16384, secretBytes: 4096, dependencyMs: 5000 });
/** Owner-approved offline target binding; neither this metadata nor a parsed profile authorizes cloud operations. */
export const QUALIFICATION_TARGET = Object.freeze({ projectId: "nospace-stg-arena", region: "europe-west3",
  neonHostSuffix: ".eu-central-1.aws.neon.tech" });
const issued = new WeakSet<object>();
const fields = ["mode", "projectId", "region", "service", "runtimeServiceAccount", "image", "passwordVersion", "neon"];
function requireValue(ok: unknown): asserts ok { if (!ok) throw new Error("qualification-config-invalid"); }

/** Parse non-secret candidate metadata only; this never proves account authority or permits deployment. */
export function parseQualificationConfig(value: unknown, now = Date.now()): Readonly<QualificationConfig> {
  requireValue(!!value && typeof value === "object" && !Array.isArray(value));
  const c = value as QualificationConfig;
  requireValue(Object.keys(c).length === fields.length && fields.every(k => Object.hasOwn(c, k)));
  requireValue(c.mode === "offline-prepared-qualification");
  requireValue(c.projectId === QUALIFICATION_TARGET.projectId);
  requireValue(c.region === QUALIFICATION_TARGET.region);
  requireValue(typeof c.service === "string" && /^nospace-qual-[a-z0-9-]{1,25}$/u.test(c.service));
  requireValue(c.runtimeServiceAccount === `nospace-qual-runtime@${c.projectId}.iam.gserviceaccount.com`);
  const imagePrefix = `${c.region}-docker.pkg.dev/${c.projectId}/qualification/backend@sha256:`;
  requireValue(typeof c.image === "string" && c.image.startsWith(imagePrefix) &&
    /^[a-f0-9]{64}$/u.test(c.image.slice(imagePrefix.length)) && !/0{64}$/u.test(c.image));
  requireValue(typeof c.passwordVersion === "string" &&
    new RegExp(`^projects/${c.projectId}/secrets/neon-reader/versions/[1-9][0-9]*$`, "u").test(c.passwordVersion));
  const neon = parseNeonConfig(c.neon, now);
  requireValue(neon.host.endsWith(QUALIFICATION_TARGET.neonHostSuffix));
  const result = Object.freeze({ ...c, neon });
  issued.add(result); return result;
}

/** Configuration copies, expiry and ambient backend overrides fail before any credential or pool use. */
export function assertQualificationConfig(c: QualificationConfig): void {
  if (!issued.has(c)) throw new Error("qualification-unavailable");
  assertNeonConfig(c.neon);
}

/** Read only the explicit configuration; malformed JSON and parser errors never expose supplied values. */
export function readQualificationConfig(raw: string | undefined): Readonly<QualificationConfig> {
  try {
    requireValue(typeof raw === "string" && Buffer.byteLength(raw) <= QUALIFICATION_LIMITS.configBytes);
    return parseQualificationConfig(strictJson(Buffer.from(raw, "utf8")));
  } catch { throw new Error("qualification-config-invalid"); }
}

/** Cloud Run attached identity only; neither local ADC files nor emulator/alternate DB configuration is accepted. */
export function assertQualificationEnvironment(c: QualificationConfig, env: NodeJS.ProcessEnv): void {
  assertQualificationConfig(c);
  const forbidden = ["GOOGLE_APPLICATION_CREDENTIALS", "FIREBASE_CONFIG", "FIREBASE_AUTH_EMULATOR_HOST", "FIRESTORE_EMULATOR_HOST",
    "DATABASE_URL", "NOSPACE_STAGING_CONFIG", "GCE_METADATA_HOST", "GCE_METADATA_IP", "GCE_METADATA_ROOT", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"];
  if (Object.keys(env).some(k => forbidden.includes(k.toUpperCase()) || k.toUpperCase().startsWith("PG")) ||
    env.K_SERVICE !== c.service || env.GOOGLE_CLOUD_PROJECT !== c.projectId) throw new Error("qualification-environment-rejected");
}
