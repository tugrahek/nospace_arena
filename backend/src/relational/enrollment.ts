import type { PoolClient } from "pg";
import { validateUnlockCatalog } from "../unlock_catalog.js";
import { isOpaqueId } from "../verification_contracts.js";
import { check } from "../spending_contracts.js";
/** Explicit diagnostic enrollment only. Runtime credentials cannot execute this SQL function. */
export async function enrollDiagnostic(client: PoolClient, uid: string, evidenceIdentity: string): Promise<void> {
  check(isOpaqueId(evidenceIdentity));
  await client.query("SELECT finance.enroll($1,$2)", [uid, evidenceIdentity]);
}
/** Trusted test catalog publication; no automatic production/default catalog. */
export async function publishDiagnosticCatalog(client: PoolClient, value: unknown): Promise<void> {
  validateUnlockCatalog(value);
  await client.query("SELECT finance.publish_catalog($1)", [JSON.stringify(value)]);
}
