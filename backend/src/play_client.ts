import { GoogleAuth } from "google-auth-library";
import { ANDROID_PACKAGE, requireCoinPack } from "./catalog.js";
import { isRecord, VerificationError } from "./verification_contracts.js";

export interface PlayRequest {
  readonly url: string;
  readonly method: "GET" | "POST";
  readonly signal: AbortSignal;
  readonly timeout: number;
  readonly retry: false;
  readonly maxRedirects: 0;
}
/** GET returns V2 data; POST must return an explicit {status, data} HTTP result. */
export interface PlayTransport { request(request: PlayRequest): Promise<unknown> }
export interface PlayAuthProvider {
  getClient(): Promise<{
    getRequestHeaders(url: string): Promise<Headers>;
    transporter: { request(options: PlayRequest & { headers: Headers }): Promise<{ status: number; data: unknown }> };
  }>;
}

/** Lazy ADC; construction/import never resolves credentials. No client keys or TLS overrides. */
export function googlePlayTransport(auth: PlayAuthProvider = new GoogleAuth({
  scopes: ["https://www.googleapis.com/auth/androidpublisher"],
})): PlayTransport {
  return { async request(request) {
    const client = await auth.getClient();
    request.signal.throwIfAborted();
    const headers = await client.getRequestHeaders(request.url);
    // Bypass AuthClient.request's possible 401/403 replay. Only the worker retries Play.
    // A timed-out ADC/header lookup must never dispatch a late consumption request.
    request.signal.throwIfAborted();
    const response = await client.transporter.request({ ...request, headers });
    return request.method === "GET" ? response.data : { status: response.status, data: response.data };
  } };
}

function classify(error: unknown): VerificationError {
  const response = isRecord(error) && isRecord(error.response) ? error.response : undefined;
  const status = response?.status;
  if (status === 401 || status === 403) return new VerificationError("play-auth");
  if (status === 429 || (typeof status === "number" && status >= 500)) {
    return new VerificationError("play-transient");
  }
  if (status === 400 || status === 404 || status === 410) return new VerificationError("play-invalid");
  return new VerificationError("play-unavailable");
}

/** Fixed V2 endpoint/package; bounded total wait includes injected transport and ADC. */
export class PlayClient {
  constructor(private readonly transport: PlayTransport, private readonly timeoutMs = 10_000) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
      throw new VerificationError("invalid-request");
    }
  }

  /** Token-bearing URL and raw transport errors never escape this boundary. */
  async getPurchase(token: string): Promise<unknown> {
    this.validateToken(token);
    return this.send(token, "GET", `purchases/productsv2/tokens/${encodeURIComponent(token)}`);
  }

  /** Fixed catalog-only consume, empty body. No implicit replay or error-as-success. */
  async consumePurchase(sku: string, token: string): Promise<void> {
    this.validateToken(token);
    try { requireCoinPack(sku, 1); }
    catch { throw new VerificationError("invalid-request"); }
    const response = await this.send(token, "POST",
      `purchases/products/${encodeURIComponent(sku)}/tokens/${encodeURIComponent(token)}:consume`);
    if (!isRecord(response) || !Number.isInteger(response.status) ||
        (response.status as number) < 200 || (response.status as number) >= 300 ||
        (response.data !== "" && response.data !== undefined && response.data !== null)) {
      throw new VerificationError("play-unavailable");
    }
  }

  private async send(token: string, method: "GET" | "POST", path: string): Promise<unknown> {
    this.validateToken(token);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new VerificationError("play-timeout")); }, this.timeoutMs);
    });
    try {
      return await Promise.race([this.transport.request({
        url: `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${ANDROID_PACKAGE}/${path}`,
        method, signal: controller.signal, timeout: this.timeoutMs, retry: false, maxRedirects: 0,
      }), timeout]);
    } catch (error) {
      if (controller.signal.aborted) throw new VerificationError("play-timeout");
      throw classify(error);
    } finally { if (timer) clearTimeout(timer); }
  }

  private validateToken(token: string): void {
    if (typeof token !== "string" || !token.trim() || token.trim() !== token || token.length > 16_384) {
      throw new VerificationError("invalid-request");
    }
  }
}
