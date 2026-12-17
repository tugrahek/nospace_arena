import type { WalletPrincipal } from "./auth.js";
import type { LimitBucket } from "./api_contracts.js";
export type FinancialOperation = "binding"|"intent"|"verify"|"wallet"|"intent-status"|"paid-catalog"|"paid-unlock"|"paid-receipt"|"paid-entitlements";
export interface FinancialCall {
 readonly operation:FinancialOperation; readonly body:Record<string,unknown>; readonly id?:string; readonly authorization:string;
}
/** A server-owned port. Only the authenticated principal supplies the wallet owner. */
export interface FinancialBackend {
 execute(principal:WalletPrincipal,call:FinancialCall):Promise<unknown>;
}
export type ApiLimiter=(principal:WalletPrincipal,bucket:LimitBucket)=>Promise<void>;
