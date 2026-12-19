import { isDeepStrictEqual } from "node:util";
import type { PoolClient } from "pg";
import { assertStagingConfig, stagingConfigDigest, stagingPublicationBinding } from "./config.js";
import type { StagingConfig } from "./config.js";

export interface EmptyInitializationProof { readonly kind: "verified-staging-initialization" }
export interface PublicationRequest { readonly id: string; readonly token: string }
interface IssuedProof { readonly client: PoolClient; readonly config: StagingConfig; readonly approval: string }
const proofs = new WeakMap<object, IssuedProof>();
export class PublicationError extends Error {
  constructor(readonly outcome: "rejected" | "unknown") { super("staging-publication-" + outcome); }
}
/** Request identities are explicit and retained across unknown COMMIT outcomes; never generated as a retry. */
export function assertPublicationRequest(r: PublicationRequest): void {
  if (!r || !/^[a-f0-9]{64}$/u.test(r.id) || !/^[a-f0-9]{64}$/u.test(r.token)) throw new PublicationError("rejected");
}
/** Obtain a fresh process-local capability from an authenticated SQL preflight, not a JSON evidence file. */
export async function captureInitialization(client: PoolClient, c: StagingConfig, renewal = false): Promise<EmptyInitializationProof> {
  assertStagingConfig(c);
  const query = { text: "SELECT ops.publication_preflight($1) proof", values: [renewal], query_timeout: 5000 };
  const row = (await client.query(query)).rows[0]?.proof as Record<string, unknown> | undefined;
  const publisher = `nospace-stg-publisher@${c.projectId}.iam`;
  const approved = row?.config as StagingConfig | undefined;
  if (!row || !approved || typeof row.approval !== "string" || !/^[a-f0-9]{64}$/u.test(row.approval) || row.publisher !== publisher ||
    row.configDigest !== stagingConfigDigest(approved) || typeof row.databaseOid !== "number" ||
    !(renewal ? isDeepStrictEqual(stagingPublicationBinding(approved), stagingPublicationBinding(c)) : isDeepStrictEqual(approved, c))) throw new PublicationError("rejected");
  const proof = Object.freeze({ kind: "verified-staging-initialization" as const });
  proofs.set(proof, { client, config: c, approval: row.approval }); return proof;
}
/** Structural copies, different clients, expired sessions and arbitrary callers cannot publish. */
export function initializationScope(client: PoolClient, proof: EmptyInitializationProof): StagingConfig {
  const entry = proofs.get(proof);
  if (!entry || entry.client !== client) throw new PublicationError("rejected");
  assertStagingConfig(entry.config); return entry.config;
}
