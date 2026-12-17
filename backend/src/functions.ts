import { onRequest } from "firebase-functions/v2/https";
import type { ApiRequest, ApiResponse } from "./api_contracts.js";
import { MAX_BODY_BYTES, response } from "./api_contracts.js";

/** Native HTTP/1 framing can prove a missing SDK rawBody is an empty GET.
 * Never discard a supplied Buffer or a missing body with nonzero/chunked framing.
 * This adapter does NOT bypass or fix the framework's pre-handler JSON parser.
 */
export function normalizeNativeRequest(request: ApiRequest, protocol: unknown): ApiRequest {
  const length = request.headers["content-length"];
  if ((protocol === "1.0" || protocol === "1.1") && request.rawBody === undefined && request.method === "GET" &&
      (length === undefined || length === "0") && request.headers["transfer-encoding"] === undefined) {
    return { ...request, rawBody: Buffer.alloc(0) };
  }
  return request;
}

/** Transport adapter shared by Functions and localhost HTTP tests. Never trusts parsed req.body. */
export async function dispatchHttp(request: ApiRequest,
  handler?: (request: ApiRequest) => Promise<ApiResponse>): Promise<ApiResponse> {
  if (!Buffer.isBuffer(request.rawBody)) return response(400, { error: "invalid-request" });
  if (request.rawBody.length > MAX_BODY_BYTES) return response(413, { error: "request-too-large" });
  if (!handler) return response(503, { error: "service-not-configured" }, 5);
  try { return await handler(request); }
  catch { return response(503, { error: "temporarily-unavailable" }, 5); }
}

/** Retired ingress: omitted locally/from future deployments; existing resources require P2 isolation. */
export const walletApi = onRequest({ omit: true, invoker: "private", ingressSettings: "ALLOW_INTERNAL_ONLY",
  cors: false, timeoutSeconds: 120, maxInstances: 2, concurrency: 10 }, async (req, res) => {
  const result = await dispatchHttp(normalizeNativeRequest({ method: req.method, path: req.url, headers: req.headers, rawBody: req.rawBody }, req.httpVersion));
  res.set(result.headers).status(result.status).json(result.body);
});
