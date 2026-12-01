import { strictJson } from "./strict_json.js";
import type { Firestore } from "firebase-admin/firestore";
import { assertDeployment, isRecord } from "./verification_contracts.js";
import type { WalletDeployment } from "./verification_contracts.js";

export const MAX_BODY_BYTES = 32 * 1024;
export const MAX_AUTH_BYTES = 8192;
export const LIMITS = Object.freeze({ binding: 10, intent: 5, verify: 10, spend: 10, read: 60 });
export type LimitBucket = keyof typeof LIMITS;
export interface ApiRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, unknown>>;
  readonly rawBody: Buffer;
}
export interface ApiResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}
export interface ApiConfiguration {
  readonly deployment: WalletDeployment;
  readonly mode: "local-test" | "production";
}

/** Public failures carry only fixed codes and bounded retry metadata. */
export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, readonly retryAfter?: number) { super(code); }
}

/** Reject emulator routing in production and non-demo routing in injected local tests. */
export function validateApiConfiguration(db: Firestore, config: ApiConfiguration): void {
  if (!config || !["local-test", "production"].includes(config.mode)) throw new Error("invalid-api-configuration");
  assertDeployment(db, config.deployment);
  const emulator = process.env.FIRESTORE_EMULATOR_HOST;
  if (config.mode === "local-test") {
    if (emulator !== "127.0.0.1:8080" || config.deployment.environment !== "test" ||
      config.deployment.projectId !== "demo-nospace-wallet") throw new Error("invalid-api-configuration");
  } else {
    // No production KMS/composition adapter exists yet. Never accept injected test providers.
    throw new Error("production-adapters-unavailable");
  }
}

/** Exact JSON schemas, never implicit conversion or body-supplied authority. */
export function exactBody(bytes: Buffer, fields: readonly string[]): Record<string, unknown> {
  let body: unknown;
  try { body = strictJson(bytes); }
  catch { throw new ApiError(400, "invalid-request"); }
  if (!isRecord(body) || Object.keys(body).length !== fields.length ||
    fields.some((key) => !Object.hasOwn(body, key))) throw new ApiError(400, "invalid-request");
  return body;
}

/** One response envelope for success and failure; no infrastructure messages escape. */
export function response(status: number, body: unknown, retryAfter?: number): ApiResponse {
  return { status, headers: { "Cache-Control": "no-store", "Content-Type": "application/json; charset=utf-8",
    ...(retryAfter === undefined ? {} : { "Retry-After": String(retryAfter) }) }, body };
}
