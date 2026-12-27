import { isRecord } from "../verification_contracts.js";

export const SCHEMA = 1, CATALOG = 1, MAX_BYTES = 8192;
export const LEVEL_IDS = Object.freeze(Array.from({ length: 12 }, (_, i) => `c${String(i + 1).padStart(2, "0")}`));
export type Stars = Readonly<Record<string, number>>;
export type ProgressProjection = Readonly<{ schema: 1; catalog: 1; uid: string; revision: number; stars: Stars }>;
export class ProgressSyncError extends Error {
  constructor(readonly code: "invalid-progress" | "unavailable" | "unauthenticated") { super(code); }
}

/** Allowlist only; balances, ownership, purchases and reward counters cannot enter. */
export function parseStars(value: unknown): Stars {
  if (!isRecord(value) || Object.keys(value).length > LEVEL_IDS.length) throw new ProgressSyncError("invalid-progress");
  const result: Record<string, number> = {};
  for (const id of Object.keys(value).sort()) {
    const n = value[id];
    if (!LEVEL_IDS.includes(id) || !Number.isSafeInteger(n) || (n as number) < 0 || (n as number) > 3) {
      throw new ProgressSyncError("invalid-progress");
    }
    if ((n as number) > 0) result[id] = n as number;
  }
  return Object.freeze(result);
}

/** Max-only convergence never creates a reward or a spendable value. */
export function mergeStars(a: Stars, b: Stars): Stars {
  const result: Record<string, number> = { ...a };
  for (const [id, n] of Object.entries(b)) result[id] = Math.max(result[id] ?? 0, n);
  return parseStars(result);
}

export function parseRequest(operation: "preview" | "merge", value: unknown): Stars {
  const keys = operation === "preview" ? ["catalog", "schema"] : ["catalog", "schema", "stars"];
  if (!isRecord(value) || JSON.stringify(Object.keys(value).sort()) !== JSON.stringify(keys) ||
      value.schema !== SCHEMA || value.catalog !== CATALOG || Buffer.byteLength(JSON.stringify(value)) > MAX_BYTES) {
    throw new ProgressSyncError("invalid-progress");
  }
  return operation === "preview" ? Object.freeze({}) : parseStars(value.stars);
}

export function projection(value: unknown, uid: string): ProgressProjection {
  if (!isRecord(value) || Object.keys(value).sort().join() !== "catalog,revision,schema,stars,uid" ||
      value.schema !== SCHEMA || value.catalog !== CATALOG || value.uid !== uid ||
      !Number.isSafeInteger(value.revision) || (value.revision as number) < 0) throw new ProgressSyncError("unavailable");
  return Object.freeze({ schema: SCHEMA, catalog: CATALOG, uid, revision: value.revision as number, stars: parseStars(value.stars) });
}
