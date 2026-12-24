import { ANDROID_PACKAGE } from "../catalog.js";
import type { PlayTransport } from "../play_client.js";
import { isRecord } from "../verification_contracts.js";
import { REMOVE_ADS_SKU, REMOVE_ADS_LIMITS, RemoveAdsError, tokenValue } from "./contracts.js";
export interface VoidedPage { readonly tokens: readonly string[]; readonly next: string }

/** Fixed-package, TEST-composed provider port; no credential lookup or network on construction. */
export class RemoveAdsPlay {
  constructor(private readonly transport: PlayTransport) {}
  async getPurchase(token: string): Promise<unknown> {
    tokenValue(token); return this.send("GET", `purchases/productsv2/tokens/${encodeURIComponent(token)}`);
  }
  /** Acknowledge only this non-consumable. No consume method exists on this port. */
  async acknowledge(token: string): Promise<void> {
    tokenValue(token);
    const response = await this.send("POST", `purchases/products/${REMOVE_ADS_SKU}/tokens/${encodeURIComponent(token)}:acknowledge`);
    if (!isRecord(response) || !Number.isInteger(response.status) || Number(response.status) < 200 ||
        Number(response.status) >= 300 || !["", null, undefined].includes(response.data as ""))
      throw new RemoveAdsError("unavailable");
  }
  /** Overlapping fixed windows permit replay-safe catch-up; cursor is never accepted from a client. */
  async voided(start: number, end: number, cursor = ""): Promise<VoidedPage> {
    if (![start,end].every(Number.isSafeInteger) || start < 0 || end <= start || cursor.length > 4096)
      throw new RemoveAdsError("invalid-request");
    const query = new URLSearchParams({ startTime: String(start), endTime: String(end), type: "0", maxResults: "1000" });
    if (cursor) query.set("token", cursor);
    const raw = await this.send("GET", `purchases/voidedpurchases?${query}`);
    if (!isRecord(raw) || (raw.voidedPurchases !== undefined && !Array.isArray(raw.voidedPurchases)))
      throw new RemoveAdsError("unavailable");
    const tokens: string[] = [];
    for (const entry of (raw.voidedPurchases ?? []) as unknown[]) {
      if (!isRecord(entry)) throw new RemoveAdsError("unavailable");
      tokenValue(entry.purchaseToken); tokens.push(entry.purchaseToken);
    }
    const pagination = raw.tokenPagination;
    if (pagination !== undefined && (!isRecord(pagination) ||
        (pagination.nextPageToken !== undefined && typeof pagination.nextPageToken !== "string"))) throw new RemoveAdsError("unavailable");
    return { tokens, next: isRecord(pagination) ? String(pagination.nextPageToken ?? "") : "" };
  }
  private async send(method: "GET" | "POST", path: string): Promise<unknown> {
    const controller = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([this.transport.request({ method,
        url: `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${ANDROID_PACKAGE}/${path}`,
        signal: controller.signal, timeout: REMOVE_ADS_LIMITS.providerTimeoutMs, retry: false, maxRedirects: 0 }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => {
        controller.abort(); reject(new RemoveAdsError("unavailable"));
      }, REMOVE_ADS_LIMITS.providerTimeoutMs); })]);
    } catch { throw new RemoveAdsError("unavailable"); }
    finally { clearTimeout(timer); }
  }
}
