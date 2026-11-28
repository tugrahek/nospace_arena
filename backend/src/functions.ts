import { onRequest } from "firebase-functions/v2/https";
import type { ApiRequest, ApiResponse } from "./api_contracts.js";
import { MAX_BODY_BYTES, response } from "./api_contracts.js";

/** Transport adapter shared by Functions and localhost HTTP tests. Never trusts parsed req.body. */
export async function dispatchHttp(request: ApiRequest,
  handler?: (request: ApiRequest) => Promise<ApiResponse>): Promise<ApiResponse> {
  if (!Buffer.isBuffer(request.rawBody)) return response(400, { error: "invalid-request" });
  if (request.rawBody.length > MAX_BODY_BYTES) return response(413, { error: "request-too-large" });
  if (!handler) return response(503, { error: "service-not-configured" }, 5);
  try { return await handler(request); }
  catch { return response(503, { error: "temporarily-unavailable" }, 5); }
}

/** Deliberately closed until a separately approved real Admin/Play/KMS composition exists. */
export const walletApi = onRequest({ cors: false, timeoutSeconds: 120, maxInstances: 2, concurrency: 10 }, async (req, res) => {
  const result = await dispatchHttp({ method: req.method, path: req.url, headers: req.headers, rawBody: req.rawBody });
  res.set(result.headers).status(result.status).json(result.body);
});
