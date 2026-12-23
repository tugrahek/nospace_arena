import { EnrollmentContractError } from "../lazy_enrollment.js";

export interface LocalIdentityConfig {
  readonly host: "127.0.0.1";
  readonly port: number;
  readonly database: string;
  readonly projectId: "demo-nospace-wallet";
  readonly identity: string;
  readonly purpose: "journal" | "enroller";
}
export const LOCAL_IDENTITY_LIMITS = Object.freeze({ maxBudgetMs: 1000, maxConnections: 4, idleMs: 1000 });

/** Local-only profile. No URL, ambient credentials, arbitrary role or provider fallback. */
export function parseLocalIdentityConfig(value: unknown): Readonly<LocalIdentityConfig> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new EnrollmentContractError("invalid-request");
  const r = value as Record<string, unknown>;
  if (Object.keys(r).sort().join(",") !== "database,host,identity,port,projectId,purpose" || r.host !== "127.0.0.1" ||
      !Number.isInteger(r.port) || (r.port as number) < 1024 || (r.port as number) > 65535 ||
      typeof r.database !== "string" || !/^p2_staging_c3local_[a-f0-9]+$/u.test(r.database) || r.database.length > 63 ||
      r.projectId !== "demo-nospace-wallet" || typeof r.identity !== "string" || !/^[a-f0-9]{64}$/u.test(r.identity) ||
      (r.purpose !== "journal" && r.purpose !== "enroller")) throw new EnrollmentContractError("invalid-request");
  return Object.freeze({ host: r.host, port: r.port as number, database: r.database,
    projectId: r.projectId, identity: r.identity, purpose: r.purpose });
}
