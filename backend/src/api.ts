import type { Firestore } from "firebase-admin/firestore";
import { AuthenticationError, AuthenticationUnavailableError, requireGooglePrincipal } from "./auth.js";
import type { TokenVerifier } from "./auth.js";
import { createCheckoutIntent, getOrCreateAccountBinding } from "./account_binding.js";
import { ApiError, exactBody, MAX_AUTH_BYTES, MAX_BODY_BYTES, response, validateApiConfiguration } from "./api_contracts.js";
import type { ApiConfiguration, ApiRequest, ApiResponse, LimitBucket } from "./api_contracts.js";
import { takeApiLimit } from "./api_limits.js";
import { COIN_PACKS, requireCoinPack } from "./catalog.js";
import { isOpaqueId, VerificationError } from "./verification_contracts.js";
import { PurchaseCreditService } from "./purchase_credit_service.js";
import { assertIntentOwner, getIntentStatus, getPaidWallet } from "./wallet_queries.js";

export interface ApiDependencies {
  readonly db: Firestore;
  readonly auth: TokenVerifier;
  readonly purchases: PurchaseCreditService;
  readonly configuration: ApiConfiguration;
  readonly clock?: () => number;
}

/** Fixed exact routes; no query-string or encoded-path aliases and no permissive CORS. */
function route(request: ApiRequest): { bucket: LimitBucket; fields: readonly string[]; intentId?: string } {
  const paths = ["/v1/account-binding", "/v1/checkout-intents", "/v1/purchases/verify", "/v1/paid-wallet"];
  const status = /^\/v1\/checkout-intents\/([a-f0-9]{64})\/status$/u.exec(request.path);
  if (!paths.includes(request.path) && !status) throw new ApiError(404, "not-found");
  const method = request.path === paths[3] || status ? "GET" : "POST";
  if (request.method !== method) throw new ApiError(405, "method-not-allowed");
  if (status) return { bucket: "read", fields: [], intentId: status[1]! };
  if (method === "GET") return { bucket: "read", fields: [] };
  const contentType = request.headers["content-type"];
  if (typeof contentType !== "string" || !/^application\/json(?:;\s*charset=utf-8)?$/iu.test(contentType)) {
    throw new ApiError(415, "unsupported-media-type");
  }
  if (request.path === paths[0]) return { bucket: "binding", fields: [] };
  if (request.path === paths[1]) return { bucket: "intent", fields: ["sku"] };
  return { bucket: "verify", fields: ["intentId", "sku", "purchaseToken"] };
}

/** Validates primitive request data before any financial or external operation. */
function validatePayload(body: Record<string, unknown>, bucket: LimitBucket): void {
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
  if (error instanceof AuthenticationError) return response(401, { error: "unauthenticated" });
  if (error instanceof AuthenticationUnavailableError) return response(503, { error: "authentication-unavailable" }, 5);
  if (error instanceof VerificationError && error.code === "invalid-request") return response(400, { error: "invalid-request" });
  return response(503, { error: "temporarily-unavailable" }, 5);
}

/** Pure transport boundary: verified Firebase principal is required on every route. */
export function createApi(dependencies: ApiDependencies): (request: ApiRequest) => Promise<ApiResponse> {
  const { db, auth, purchases } = dependencies;
  const configuration = Object.freeze({ ...dependencies.configuration,
    deployment: Object.freeze({ ...dependencies.configuration.deployment }) });
  validateApiConfiguration(db, configuration);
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
      await takeApiLimit(db, principal, selected.bucket, dependencies.clock);
      if (selected.intentId) return response(200, await getIntentStatus(db, principal, configuration.deployment, selected.intentId));
      if (selected.bucket === "read") return response(200, await getPaidWallet(db, principal, configuration.deployment));
      if (selected.bucket === "binding") return response(200, {
        accountBinding: await getOrCreateAccountBinding(db, principal, configuration.deployment),
      });
      if (selected.bucket === "intent") {
        const intent = await createCheckoutIntent(db, principal, requireCoinPack(body.sku as string, 1).sku, configuration.deployment);
        return response(200, { intentId: intent.intentId, sku: intent.sku, obfuscatedAccountId: intent.accountBinding,
          obfuscatedProfileId: intent.intentId, expiresAt: intent.expiresAt.toDate().toISOString() });
      }
      const intentId = body.intentId as string;
      const sku = body.sku as string;
      if (await assertIntentOwner(db, principal, intentId) !== sku) throw new ApiError(400, "invalid-request");
      return response(200, await purchases.verifyAndCredit({ authorization, intentId, sku, purchaseToken: body.purchaseToken as string }));
    } catch (error) { return failure(error); }
  };
}
