import { createBackendApi } from "../api.js";
import type { TokenVerifier } from "../auth.js";
import type { ApiLimiter } from "../financial_backend.js";
import type { KeyWrapper } from "../token_store.js";
import { relationalBackend } from "../relational/api_backend.js";
import type { FinancialSession } from "../relational/connection.js";
import { assertStagingConfig } from "./config.js";
import type { StagingConfig } from "./config.js";
import { stagingAuthority } from "./authority.js";

/** Explicit staging composition only. Provider routes are rejected before this disabled client can run. */
export function composeStaging(c: StagingConfig, db: FinancialSession, auth: TokenVerifier, limit: ApiLimiter, keys: KeyWrapper) {
  assertStagingConfig(c);
  if (db.deployment.database !== c.database || db.deployment.identity !== c.deploymentIdentity ||
    db.deployment.projectId !== "demo-nospace-wallet" || db.deployment.host !== "127.0.0.1" ||
    db.deployment.port !== 5432 || db.deployment.lifecycle !== 2 ||
    db.deployment.user !== c.runtimeServiceAccount.replace(/\.gserviceaccount\.com$/u, "")) throw new Error("staging-session-mismatch");
  const play = { async getPurchase(): Promise<never> { throw new Error("staging-provider-disabled"); } };
  return createBackendApi(auth, stagingAuthority(c, relationalBackend(db, play, keys)), limit);
}
