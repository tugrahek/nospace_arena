import type { TokenVerifier } from "../auth.js";
import { assertVerifiedIdentity, requireVerifiedIdentity } from "../identity/verified_principal.js";
import type { VerifiedIdentityPrincipal } from "../identity/verified_principal.js";
import { ProgressSyncError } from "./contracts.js";

export interface ProgressUsers {
  getUser(uid: string): Promise<{ uid: string; disabled: boolean; providerData: readonly { providerId: string }[] }>;
}
export interface ProgressPrincipal { readonly uid: string }
const issued = new WeakMap<object, VerifiedIdentityPrincipal>();
const LOOKUP_TIMEOUT_MS = 5000;

/** Authentication and trusted Google linkage only; never a financial session or enrollment. */
export async function requireProgressPrincipal(authorization: unknown, auth: TokenVerifier,
  users: ProgressUsers): Promise<ProgressPrincipal> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const identity = await requireVerifiedIdentity(authorization, auth);
    const user = await Promise.race([
      users.getUser(identity.uid),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new ProgressSyncError("unavailable")), LOOKUP_TIMEOUT_MS); }),
    ]);
    assertVerifiedIdentity(identity);
    if (user.uid !== identity.uid || user.disabled || !user.providerData.some(p => p.providerId === "google.com")) {
      throw new ProgressSyncError("unauthenticated");
    }
    const result = Object.freeze({ uid: identity.uid });
    issued.set(result, identity); return result;
  } catch (error) {
    if (error instanceof ProgressSyncError) throw error;
    throw new ProgressSyncError("unauthenticated");
  } finally { clearTimeout(timer); }
}

/** Copies, JSON and an existing wallet principal are not sync capabilities. */
export function assertProgressPrincipal(principal: ProgressPrincipal): void {
  const identity = principal && issued.get(principal);
  if (!identity || principal.uid !== identity.uid) throw new ProgressSyncError("unauthenticated");
  try { assertVerifiedIdentity(identity); } catch { throw new ProgressSyncError("unauthenticated"); }
}
