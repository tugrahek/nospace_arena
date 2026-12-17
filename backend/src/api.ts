import type { Firestore } from "firebase-admin/firestore";
import { AuthenticationError, AuthenticationUnavailableError, requireGooglePrincipal } from "./auth.js";
import type { TokenVerifier } from "./auth.js";
import { ApiError, exactBody, MAX_AUTH_BYTES, MAX_BODY_BYTES, response, validateApiConfiguration } from "./api_contracts.js";
import type { ApiConfiguration, ApiRequest, ApiResponse, LimitBucket } from "./api_contracts.js";
import { takeApiLimit } from "./api_limits.js";
import { COIN_PACKS } from "./catalog.js";
import { isOpaqueId, VerificationError } from "./verification_contracts.js";
import type { PurchaseCreditService } from "./purchase_credit_service.js";
import { SpendingError, unlockRequest } from "./spending_contracts.js";
import { firestoreBackend } from "./firestore_backend.js";
import type { FinancialBackend,ApiLimiter } from "./financial_backend.js";

export interface ApiDependencies {
  readonly db: Firestore;
  readonly auth: TokenVerifier;
  readonly purchases: PurchaseCreditService;
  readonly configuration: ApiConfiguration;
  readonly clock?: () => number;
}

type RouteKind = "binding" | "intent" | "verify" | "wallet" | "intent-status" | "paid-catalog" | "paid-unlock" | "paid-receipt" | "paid-entitlements";
interface SelectedRoute { readonly kind: RouteKind; readonly bucket: LimitBucket; readonly fields: readonly string[]; readonly id?: string }
/** Dispatch identity is independent of rate bucket: reads can never fall through to spending. */
function route(request: ApiRequest): SelectedRoute {
  const fixed: Readonly<Record<string, readonly [string, RouteKind, LimitBucket, readonly string[]]>> = {
    "/v1/account-binding": ["POST", "binding", "binding", []],
    "/v1/checkout-intents": ["POST", "intent", "intent", ["sku"]],
    "/v1/purchases/verify": ["POST", "verify", "verify", ["intentId", "sku", "purchaseToken"]],
    "/v1/paid-wallet": ["GET", "wallet", "read", []],
    "/v1/paid-catalog": ["GET", "paid-catalog", "read", []],
    "/v1/paid-unlocks": ["POST", "paid-unlock", "spend", ["requestId", "itemKind", "itemId", "catalogVersion"]],
    "/v1/paid-entitlements": ["GET", "paid-entitlements", "read", []],
  };
  let selected = Object.hasOwn(fixed, request.path) ? fixed[request.path] : undefined;
  let id: string | undefined;
  const status = /^\/v1\/checkout-intents\/([a-f0-9]{64})\/status$/u.exec(request.path);
  const receipt = /^\/v1\/paid-unlocks\/([a-f0-9]{64})$/u.exec(request.path);
  if (status) { selected = ["GET", "intent-status", "read", []]; id = status[1]!; }
  if (receipt) { selected = ["GET", "paid-receipt", "read", []]; id = receipt[1]!; }
  if (!selected) throw new ApiError(404, "not-found");
  const [method, kind, bucket, fields] = selected;
  if (request.method !== method) throw new ApiError(405, "method-not-allowed");
  if (method === "POST") {
    const type = request.headers["content-type"];
    if (typeof type !== "string" || !/^application\/json(?:;\s*charset=utf-8)?$/iu.test(type)) throw new ApiError(415, "unsupported-media-type");
  }
  return { kind, bucket, fields, ...(id === undefined ? {} : { id }) };
}

/** Validates primitive request data before any financial or external operation. */
function validatePayload(body: Record<string, unknown>, bucket: LimitBucket): void {
  if (bucket === "spend") {
    try { unlockRequest(body); } catch { throw new ApiError(400, "invalid-request"); }
  }
  if (bucket === "intent" || bucket === "verify") {
    if (typeof body.sku !== "string" || !Object.hasOwn(COIN_PACKS, body.sku)) throw new ApiError(400, "invalid-request");
  }
  if (bucket === "verify" && (!isOpaqueId(body.intentId) || typeof body.purchaseToken !== "string" ||
    !body.purchaseToken.length || body.purchaseToken.length > 16_384 || body.purchaseToken.trim() !== body.purchaseToken ||
    /[\u0000-\u001f\u007f]/u.test(body.purchaseToken))) throw new ApiError(400, "invalid-request");
}

/** Sanitized exception mapping; infrastructure outages cannot assert payment failure. */
function failure(error: unknown): ApiResponse {
  if (error instanceof ApiError) return response(error.status, { error: error.code }, error.retryAfter);
  if (error instanceof SpendingError) {
    if (error.code === "catalog-unavailable" || error.code === "spending-unavailable") return response(503, { error: error.code }, 5);
    return response(409, { error: error.code === "invalid-unlock-request" ? "spending-review-required" : error.code });
  }
  if (error instanceof AuthenticationError) return response(401, { error: "unauthenticated" });
  if (error instanceof AuthenticationUnavailableError) return response(503, { error: "authentication-unavailable" }, 5);
  if (error instanceof VerificationError && error.code === "invalid-request") return response(400, { error: "invalid-request" });
  return response(503, { error: "temporarily-unavailable" }, 5);
}

/** Pure transport boundary: verified Firebase principal is required on every route. */
export function createApi(dependencies: ApiDependencies): (request: ApiRequest) => Promise<ApiResponse> {
  const {db,auth,purchases,configuration}=dependencies;
  validateApiConfiguration(db,configuration);
  const deployment=Object.freeze({...configuration.deployment});
  return createBackendApi(auth,firestoreBackend(db,purchases,deployment),(p,b)=>takeApiLimit(db,p,b,dependencies.clock));
}
/** Internal dependency injection only; the exported Functions entry remains unconfigured. */
export function createBackendApi(auth:TokenVerifier,backend:FinancialBackend,limit:ApiLimiter):(request:ApiRequest)=>Promise<ApiResponse>{
  return async (request) => {
    try {
      if (!Buffer.isBuffer(request.rawBody)) throw new ApiError(400, "invalid-request");
      if (request.rawBody.byteLength > MAX_BODY_BYTES) throw new ApiError(413, "request-too-large");
      const authorization = request.headers.authorization;
      if (typeof authorization !== "string" || Buffer.byteLength(authorization) > MAX_AUTH_BYTES) {
        throw new AuthenticationError();
      }
      const principal = await requireGooglePrincipal(authorization, auth);
      const selected = route(request);
      if (request.headers["content-encoding"] !== undefined) throw new ApiError(415, "unsupported-media-type");
      if (request.method === "GET" && request.rawBody.length) throw new ApiError(400, "invalid-request");
      const body = request.method === "GET" ? {} : exactBody(request.rawBody, selected.fields);
      validatePayload(body, selected.bucket);
      await limit(principal,selected.bucket);
      const call={operation:selected.kind,body,authorization,...(selected.id===undefined?{}:{id:selected.id})};
      return response(200,await backend.execute(principal,call));
    } catch (error) { return failure(error); }
  };
}
