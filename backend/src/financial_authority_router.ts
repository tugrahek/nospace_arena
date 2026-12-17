import { assertGooglePrincipal } from "./auth.js";
import type { WalletPrincipal } from "./auth.js";
import { ApiError } from "./api_contracts.js";
import type { FinancialBackend,FinancialCall } from "./financial_backend.js";
export interface RehearsalAuthority {readonly mode:"isolated-rehearsal";readonly projectId:"demo-nospace-wallet";readonly targetIdentity:string}
/** One immutable backend, never a request-selected route or failover chain. No production mode. */
export function rehearsalRouter(configuration:RehearsalAuthority,backend:FinancialBackend,guard:()=>Promise<void>):FinancialBackend{
 if(configuration.mode!=="isolated-rehearsal"||configuration.projectId!=="demo-nospace-wallet"||
 !/^[a-f0-9]{64}$/u.test(configuration.targetIdentity)||process.env.FIRESTORE_EMULATOR_HOST!=="127.0.0.1:8080")
 throw new ApiError(503,"service-not-configured",5);
 const pinned=backend.execute.bind(backend);
 return Object.freeze({async execute(p:WalletPrincipal,c:FinancialCall){assertGooglePrincipal(p);await guard();return pinned(p,c);}});
}
