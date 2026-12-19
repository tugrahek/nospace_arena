import { assertGooglePrincipal } from "../auth.js";
import { ApiError } from "../api_contracts.js";
import type { FinancialBackend } from "../financial_backend.js";
import { metrics, transaction } from "../relational/connection.js";
import { assertStagingConfig } from "./config.js";
import type { StagingConfig } from "./config.js";
import type { StagingDatabase } from "./connection.js";

const READS = new Set(["wallet", "paid-catalog", "paid-receipt", "paid-entitlements", "intent-status"]);
/** Immutable read-only synthetic scope; no request, timeout or environment can activate another backend. */
export function stagingAuthority(c: StagingConfig, backend: FinancialBackend): FinancialBackend {
  assertStagingConfig(c); const pinned = backend.execute.bind(backend);
  return Object.freeze({ async execute(p, call) {
    assertStagingConfig(c); assertGooglePrincipal(p);
    if (!c.syntheticUids.includes(p.uid)) throw new ApiError(403, "forbidden");
    if (!READS.has(call.operation)) throw new ApiError(503, "service-not-configured", 5);
    return pinned(p, call);
  } } satisfies FinancialBackend);
}
/** Readiness also retains the existing publication guard; a staging marker never substitutes for provenance. */
export async function stagingReadiness(db: StagingDatabase): Promise<boolean> {
  try {
    assertStagingConfig(db.config);
    await transaction(db, metrics(), async client => {
      for (const uid of db.config.syntheticUids) await client.query("SELECT finance.api_guard($1)", [uid]);
    }, true);
    return true;
  } catch { return false; }
}
