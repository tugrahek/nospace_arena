import { ApiError } from "../api_contracts.js";
import { validateResultDto,validateEntitlementsDto,validateCatalogDto,validateWalletDto } from "../paid_api_contracts.js";
import type { ResultDto,EntitlementsDto,CatalogDto,WalletDto } from "../paid_api_contracts.js";
/** No V2 truncation: exact V1 validators reject event-sequence incompatibility. */
export function resultV1(value:unknown):ResultDto{
 try{validateResultDto(value);return value;}catch{throw new ApiError(503,"temporarily-unavailable",5);}
}
/** Preserve the V1 item-count invariant; lifecycle event versions cannot be renumbered. */
export function entitlementsV1(value:unknown):EntitlementsDto{
 try{validateEntitlementsDto(value);return value;}catch{throw new ApiError(503,"temporarily-unavailable",5);}
}
/** Public catalog fields retain their existing validator. */
export function catalogV1(value:unknown):CatalogDto{validateCatalogDto(value);return value;}
/** No malformed wallet is projected as an empty wallet. */
export function walletV1(value:unknown):WalletDto{validateWalletDto(value);return value;}
