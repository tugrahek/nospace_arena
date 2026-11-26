import { Firestore } from "firebase-admin/firestore";

export type PurchaseEnvironment = "test" | "production";

/** Explicit server-owned, separate-project deployment configuration. Never a request field. */
export interface WalletDeployment {
  readonly environment: PurchaseEnvironment;
  readonly projectId: string;
  readonly otherEnvironmentProjectId: string;
}

const databaseDeployments = new WeakMap<Firestore, Readonly<WalletDeployment>>();

/** Pins SDK project selection explicitly; no ADC/environment project auto-discovery. */
export function createWalletDatabase(deployment: WalletDeployment): Firestore {
  const db = new Firestore({ projectId: deployment.projectId });
  databaseDeployments.set(db, Object.freeze({ ...deployment }));
  assertDeployment(db, deployment);
  return db;
}

/** No cause/raw response/URL is attached, even when Google/KMS/Firestore fails. */
export class VerificationError extends Error {
  constructor(readonly code: "invalid-request" | "invalid-response" | "review-required" |
    "token-unavailable" | "ownership-conflict" | "deployment-mismatch" |
    "play-timeout" | "play-transient" | "play-auth" | "play-invalid" | "play-unavailable") {
    super(code);
    this.name = "VerificationError";
  }
}

/** Validates isolation before constructing any service or reading a purchase. */
export function assertDeployment(db: Firestore, value: WalletDeployment): void {
  if (!value || !["test", "production"].includes(value.environment) ||
      !/^[a-z][a-z0-9-]{4,62}$/u.test(value.projectId) ||
      !/^[a-z][a-z0-9-]{4,62}$/u.test(value.otherEnvironmentProjectId) ||
      value.projectId === value.otherEnvironmentProjectId || databaseDeployments.get(db)?.projectId !== value.projectId ||
      databaseDeployments.get(db)?.environment !== value.environment ||
      databaseDeployments.get(db)?.otherEnvironmentProjectId !== value.otherEnvironmentProjectId) {
    throw new VerificationError("deployment-mismatch");
  }
}

/** JSON object guard; unknown enum values never become success. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Opaque server-issued 256-bit identifiers, no UID/email/device identifier. */
export function isOpaqueId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}
