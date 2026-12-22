import { AuthenticationError, AuthenticationUnavailableError } from "../auth.js";
import type { TokenVerifier } from "../auth.js";

/** Authentication evidence only. This is deliberately not a WalletPrincipal. */
export interface VerifiedIdentityPrincipal {
  readonly uid: string;
  readonly signInProvider: "anonymous" | "google.com";
  readonly expiresAtMs: number;
}

const issued = new WeakSet<object>();
const AUTH_TIMEOUT_MS = 5000;
const unavailableCodes = new Set([
  "auth/internal-error", "auth/network-request-failed", "app/network-error", "app/network-timeout",
  "app/invalid-credential", "auth/insufficient-permission", "auth/project-not-found",
  "auth/too-many-requests", "auth/certificate-fetch-failed", "ENOTFOUND", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN",
]);

/** Same UID restrictions as the existing Google-only boundary; no identity normalization. */
function validUid(uid: unknown): uid is string {
  return typeof uid === "string" && uid.length > 0 && uid.length <= 128 && uid.trim() === uid &&
    !/[\u0000-\u001f\u007f/]/u.test(uid) && !/^__.*__$/u.test(uid) && uid !== "." && uid !== "..";
}

/** Requires this process's issued, unexpired evidence; copies and JSON are not capabilities. */
export function assertVerifiedIdentity(value: VerifiedIdentityPrincipal): void {
  if (!value || !issued.has(value) || value.expiresAtMs <= Date.now()) throw new AuthenticationError();
}

/** Admin must be project-pinned by trusted composition. No enrollment or financial authorization. */
export async function requireVerifiedIdentity(
  authorization: unknown, auth: TokenVerifier,
): Promise<VerifiedIdentityPrincipal> {
  if (typeof authorization !== "string" || authorization.trim() !== authorization ||
      authorization.length > 8192 || !/^Bearer [^\s]+$/.test(authorization)) throw new AuthenticationError();
  const claims = await verifyBounded(authorization.slice(7), auth);
  if (!claims || typeof claims !== "object") throw new AuthenticationError();
  const provider = claims.firebase?.sign_in_provider;
  if (!validUid(claims.uid) || claims.sub !== claims.uid ||
      (provider !== "anonymous" && provider !== "google.com") ||
      !Number.isSafeInteger(claims.exp) || !Number.isSafeInteger(claims.exp * 1000) ||
      claims.exp * 1000 <= Date.now()) throw new AuthenticationError();
  const principal = Object.freeze({ uid: claims.uid, signInProvider: provider, expiresAtMs: claims.exp * 1000 });
  issued.add(principal);
  return principal;
}

/** A late verifier result cannot issue a principal. No retry or sensitive error propagation. */
async function verifyBounded(token: string, auth: TokenVerifier) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(() => auth.verifyIdToken(token, true)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new AuthenticationUnavailableError()), AUTH_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    const code: unknown = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    if (error instanceof AuthenticationUnavailableError ||
        (typeof code === "string" && unavailableCodes.has(code))) throw new AuthenticationUnavailableError();
    throw new AuthenticationError();
  } finally {
    clearTimeout(timer);
  }
}
