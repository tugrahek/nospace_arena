import { performance } from "node:perf_hooks";
import type { PoolClient } from "pg";
import type { Command, Metrics } from "./contracts.js";
/** SQL executes complete row-level source/evidence checks, ledger replay and then-state FIFO.
 * The unforgeable transaction audit stamp is writable only by the database owner function.
 * No aggregate/cache-only path or positive-balance source filter is permitted.
 */
export async function audit(c: PoolClient, command: Command, m: Metrics): Promise<void> {
  const start = performance.now();
  try { await c.query("SELECT finance.complete_audit($1,$2,$3)", [command.uid, command.id, command.token]); }
  finally { m.auditMs += performance.now() - start; }
}
