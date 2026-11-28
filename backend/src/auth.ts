import type { Auth } from "firebase-admin/auth";

/** Narrow injection boundary: production must supply Firebase Admin Auth. */
export type TokenVerifier = Pick<Auth, "verifyIdToken">;
export interface WalletPrincipal {
  readonly uid: string;
  readonly provider: "google.com";
}

// Provenance is process-local: structural casts/deserialized principals confer no authority.
const verifiedPrincipals = new WeakSet<object>();

/** Accepts only a principal issued by the Admin verification boundary in this process. */
export function assertGooglePrincipal(value: WalletPrincipal): void {
  if (!value || !verifiedPrincipals.has(value)) throw new AuthenticationError();
}

/** Deliberately omits token contents, verifier errors and user identifiers. */
export class AuthenticationError extends Error {
  constructor() {
    super("unauthenticated");
    this.name = "AuthenticationError";
  }
}

/** Operational Auth outages must not masquerade as invalid player credentials. */
export class AuthenticationUnavailableError extends Error {
  constructor() { super("authentication-unavailable"); this.name = "AuthenticationUnavailableError"; }
}

/** Verifies project/signature/expiry via Admin, checks revocation and Google sign-in. */
export async function requireGooglePrincipal(
  authorization: unknown,
  auth: TokenVerifier,
): Promise<WalletPrincipal> {
  if (typeof authorization !== "string" || authorization.trim() !== authorization ||
      authorization.length > 8192 || !/^Bearer [^\s]+$/.test(authorization)) {
    throw new AuthenticationError();
  }
  try {
    const claims = await auth.verifyIdToken(authorization.slice("Bearer ".length), true);
    if (claims.firebase.sign_in_provider !== "google.com" ||
        typeof claims.uid !== "string" || claims.uid.trim().length === 0 || claims.uid.trim() !== claims.uid ||
        claims.uid.length > 128 || /[\u0000-\u001f\u007f/]/u.test(claims.uid) || /^__.*__$/u.test(claims.uid) ||
        claims.uid === "." || claims.uid === "..") {
      throw new AuthenticationError();
    }
    const principal: WalletPrincipal = Object.freeze({ uid: claims.uid, provider: "google.com" });
    verifiedPrincipals.add(principal);
    return principal;
  } catch (error) {
    const code: unknown = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    if (typeof code === "string" && ["auth/internal-error", "auth/network-request-failed",
      "app/network-error", "app/network-timeout", "app/invalid-credential", "auth/insufficient-permission",
      "auth/project-not-found", "auth/too-many-requests", "auth/certificate-fetch-failed",
      "ENOTFOUND", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN"].includes(code)) {
      throw new AuthenticationUnavailableError();
    }
    throw new AuthenticationError();
  }
}
