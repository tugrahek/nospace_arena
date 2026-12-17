import type { TokenVerifier } from "../auth.js";
import type { FinancialBackend,ApiLimiter } from "../financial_backend.js";
import type { PlayClient } from "../play_client.js";
import type { KeyWrapper } from "../token_store.js";
import { createBackendApi } from "../api.js";
import { rehearsalRouter } from "../financial_authority_router.js";
import type { FinancialDatabase } from "./connection.js";
import { relationalBackend } from "./api_backend.js";
import { publishedGuard } from "./migration_rehearsal.js";
import type { PublishedRehearsal } from "./migration_rehearsal.js";
/** Explicit local factory, never imported by the production Functions composition. */
export function composeRelationalApi(db:FinancialDatabase,auth:TokenVerifier,play:Pick<PlayClient,"getPurchase">,keys:KeyWrapper,
 limit:ApiLimiter,publication:PublishedRehearsal){
 const config=db.deployment;
 if(config.host!=="127.0.0.1"||!/^p1_lifecycle_integration_[a-z0-9_]+$/u.test(config.database)||config.lifecycle!==2)throw new Error("isolated-rehearsal-required");
 const backend:FinancialBackend=rehearsalRouter({mode:"isolated-rehearsal",projectId:"demo-nospace-wallet",targetIdentity:config.identity},
 relationalBackend(db,play,keys),publishedGuard(publication,config));
 return createBackendApi(auth,backend,limit);
}
