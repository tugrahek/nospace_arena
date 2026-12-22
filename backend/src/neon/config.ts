/** Isolated, read-only provider qualification metadata; parsing never grants deployment authority. */
export interface NeonConfig {
  readonly provider: "neon";
  readonly mode: "isolated-qualification";
  readonly transport: "direct-tls";
  readonly projectId: string;
  readonly branchId: string;
  readonly endpointId: string;
  readonly host: string;
  readonly database: string;
  readonly user: string;
  readonly deploymentIdentity: string;
  readonly postgresVersion: number;
  readonly sessionExpiresAt: string;
  readonly syntheticOnly: true;
}

export const NEON_LIMITS = Object.freeze({ poolSize: 8, poolMs: 1000, idleMs: 1000,
  queryMs: 30000, inspectionMs: 5000, port: 5432, sessionMs: 12 * 60 * 60 * 1000 });
const POSTGRES_MAJORS: readonly number[] = Object.freeze([16, 17, 18]);
const issued = new WeakSet<object>();
const FIELDS = ["provider", "mode", "transport", "projectId", "branchId", "endpointId", "host", "database",
  "user", "deploymentIdentity", "postgresVersion", "sessionExpiresAt", "syntheticOnly"];
function requireValue(ok: unknown): asserts ok { if (!ok) throw new Error("invalid-neon-configuration"); }

/** Accept exact non-secret fields only; URLs, poolers, SSL overrides and ambient credentials are not configuration. */
export function parseNeonConfig(value: unknown, now = Date.now()): Readonly<NeonConfig> {
  requireValue(value !== null && typeof value === "object" && !Array.isArray(value));
  const c = value as NeonConfig;
  requireValue(Object.keys(c).length === FIELDS.length && FIELDS.every(k => Object.hasOwn(c, k)));
  requireValue(c.provider === "neon" && c.mode === "isolated-qualification" && c.transport === "direct-tls" && c.syntheticOnly === true);
  requireValue(typeof c.projectId === "string" && /^[a-z][a-z0-9-]{2,62}$/u.test(c.projectId));
  requireValue(typeof c.branchId === "string" && /^br-[a-z0-9]+(?:-[a-z0-9]+)+$/u.test(c.branchId));
  requireValue(typeof c.endpointId === "string" && /^ep-[a-z0-9]+(?:-[a-z0-9]+)+$/u.test(c.endpointId) && !c.endpointId.endsWith("-pooler"));
  requireValue(typeof c.host === "string" && c.host.startsWith(c.endpointId + ".") &&
    /^ep-[a-z0-9-]+\.(?:[a-z0-9-]+\.){1,2}(?:aws|azure)\.neon\.tech$/u.test(c.host));
  requireValue(typeof c.database === "string" && /^p2_neon_[a-z0-9_]{1,32}$/u.test(c.database));
  requireValue(typeof c.user === "string" && /^p2_neon_reader_[a-z0-9_]{1,24}$/u.test(c.user));
  requireValue(typeof c.deploymentIdentity === "string" && /^[a-f0-9]{64}$/u.test(c.deploymentIdentity) && !/^0+$/u.test(c.deploymentIdentity));
  requireValue(Number.isInteger(c.postgresVersion) && POSTGRES_MAJORS.includes(Math.floor(c.postgresVersion / 10000)));
  const expiry = typeof c.sessionExpiresAt === "string" ? Date.parse(c.sessionExpiresAt) : NaN;
  requireValue(Number.isFinite(now) && Number.isFinite(expiry) && expiry > now && expiry - now <= NEON_LIMITS.sessionMs);
  const result = Object.freeze({ ...c }); issued.add(result); return result;
}

/** Serialized copies and expired sessions cannot construct or reuse a connection profile. */
export function assertNeonConfig(c: NeonConfig, now = Date.now()): void {
  if (!issued.has(c) || !Number.isFinite(now) || Date.parse(c.sessionExpiresAt) <= now) throw new Error("neon-session-unavailable");
}
