import { createHash } from "node:crypto";
import type { Firestore } from "firebase-admin/firestore";
import { assertGooglePrincipal } from "./auth.js";
import type { WalletPrincipal } from "./auth.js";
import { ApiError, LIMITS } from "./api_contracts.js";
import type { LimitBucket } from "./api_contracts.js";
import { isRecord } from "./verification_contracts.js";

const WINDOW_MS = 60_000;

/** Persistent UTC-aligned fixed windows; each accepted request spends capacity before work. */
export async function takeApiLimit(db: Firestore, principal: WalletPrincipal, bucket: LimitBucket,
  clock: () => number = Date.now): Promise<void> {
  assertGooglePrincipal(principal);
  const id = createHash("sha256").update(JSON.stringify(["api-limit", principal.uid, bucket])).digest("hex");
  try {
    await db.runTransaction(async (tx) => {
      const ref = db.doc(`apiRateLimits/${id}`);
      const data: unknown = (await tx.get(ref)).data();
      const now = clock();
      if (!Number.isSafeInteger(now) || now < 0) throw new Error("invalid-clock");
      const window = Math.floor(now / WINDOW_MS);
      let count = 0;
      if (data !== undefined) {
        if (!isRecord(data) || data.uid !== principal.uid || data.bucket !== bucket ||
          !Number.isSafeInteger(data.window) || (data.window as number) < 0 ||
          !Number.isSafeInteger(data.count) || (data.count as number) < 1 ||
          (data.count as number) > LIMITS[bucket] || (data.window as number) > window) throw new Error("invalid-limit-state");
        if (data.window === window) count = data.count as number;
      }
      if (count >= LIMITS[bucket]) throw new ApiError(429, "rate-limited", Math.max(1, Math.ceil((WINDOW_MS - now % WINDOW_MS) / 1000)));
      tx.set(ref, { uid: principal.uid, bucket, window, count: count + 1 });
    });
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(503, "temporarily-unavailable", 5);
  }
}
