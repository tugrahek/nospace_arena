import { GoogleAuth } from "google-auth-library";
import { ANDROID_PACKAGE } from "./catalog.js";
import { isRecord, VerificationError } from "./verification_contracts.js";

export interface PlayRequest {
  readonly url: string;
  readonly method: "GET";
  readonly signal: AbortSignal;
  readonly timeout: number;
  readonly retry: false;
  readonly maxRedirects: 0;
}
export interface PlayTransport { request(request: PlayRequest): Promise<unknown> }

/** Lazy ADC; construction/import never resolves credentials. No client keys or TLS overrides. */
export function googlePlayTransport(): PlayTransport {
  const auth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/androidpublisher"] });
  return { async request(request) { return (await auth.request(request)).data; } };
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
    if (typeof token !== "string" || !token.trim() || token.trim() !== token || token.length > 16_384) {
      throw new VerificationError("invalid-request");
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new VerificationError("play-timeout")); }, this.timeoutMs);
    });
    try {
      return await Promise.race([this.transport.request({
        url: `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${ANDROID_PACKAGE}/purchases/productsv2/tokens/${encodeURIComponent(token)}`,
        method: "GET", signal: controller.signal, timeout: this.timeoutMs, retry: false, maxRedirects: 0,
      }), timeout]);
    } catch (error) {
      if (controller.signal.aborted) throw new VerificationError("play-timeout");
      throw classify(error);
    } finally { if (timer) clearTimeout(timer); }
  }
}
