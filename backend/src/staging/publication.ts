import { performance } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";
import type { PoolClient } from "pg";
import { assertStagingConfig, assertStagingRecoveryConfig, stagingConfigDigest, stagingPublicationBinding } from "./config.js";
import type { StagingConfig } from "./config.js";
import { assertPublicationRequest, captureInitialization, initializationScope, PublicationError } from "./publication_contracts.js";
import type { PublicationRequest } from "./publication_contracts.js";

/** One bounded transaction. The failure boundary after COMMIT starts is always UNKNOWN, never retried. */
async function bounded<T>(client: PoolClient, body: (query: (text: string, values?: unknown[]) => Promise<unknown>) => Promise<T>, readOnly = false): Promise<T> {
  const start = performance.now(); let committing = false;
  const query = async (text: string, values?: unknown[]): Promise<unknown> => {
    const left = Math.ceil(30000 - (performance.now() - start));
    if (left <= 0) throw new PublicationError("rejected");
    const options = { text, ...(values === undefined ? {} : { values }), query_timeout: left }; return client.query(options);
  };
  try {
    await query(readOnly ? "BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY" : "BEGIN ISOLATION LEVEL SERIALIZABLE");
    await query("SET LOCAL transaction_timeout='25s'; SET LOCAL statement_timeout='25s'; SET LOCAL lock_timeout='5s'");
    const result = await body(query); committing = true; await query("COMMIT"); return result;
  } catch {
    if (!committing) { try { await query("ROLLBACK"); } catch { /* Broken client belongs to the operator, never reused here. */ } }
    throw new PublicationError(committing ? "unknown" : "rejected");
  }
}
/** Fresh authority is rechecked inside the publication transaction; no caller-supplied image exists. */
export async function publishEmptyStaging(client: PoolClient, c: StagingConfig, request: PublicationRequest): Promise<void> {
  assertPublicationRequest(request); assertStagingConfig(c);
  await bounded(client, async query => {
    const proof = await captureInitialization(client, c); initializationScope(client, proof);
    await query("SELECT ops.initialize_empty($1,$2)", [request.id, request.token]);
  });
}
/** Only exact durable evidence can resolve a lost ACK. Missing/mismatched evidence remains UNKNOWN. */
export async function lookupStagingPublication(client: PoolClient, c: StagingConfig, request: PublicationRequest): Promise<"published" | "unknown"> {
  assertPublicationRequest(request); assertStagingRecoveryConfig(c);
  return bounded(client, async query => {
    const result = await query("SELECT ops.publication_outcome($1,$2) result", [request.id, request.token]) as { rows: { result: Record<string, unknown> | null }[] };
    const r = result.rows[0]?.result;
    return r?.state === "published" && r.id === request.id && r.sessionConfigDigest === stagingConfigDigest(c) &&
      isDeepStrictEqual(r.binding, stagingPublicationBinding(c)) ? "published" : "unknown";
  }, true);
}
/** Renewal changes expiring session metadata only; existing publication/data cannot be initialized again. */
export async function renewStagingSession(client: PoolClient, previous: StagingConfig, next: StagingConfig, request: PublicationRequest): Promise<void> {
  assertStagingConfig(next); assertPublicationRequest(request);
  if (!isDeepStrictEqual(stagingPublicationBinding(previous), stagingPublicationBinding(next))) throw new PublicationError("rejected");
  await bounded(client, async query => {
    await captureInitialization(client, next, true);
    await query("SELECT ops.renew_staging_session($1,$2,$3::jsonb,$4)", [request.id, request.token, JSON.stringify(next), stagingConfigDigest(next)]);
  });
}
