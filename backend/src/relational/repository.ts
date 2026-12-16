import { isOpaqueId } from "../verification_contracts.js";
import { randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import { performance } from "node:perf_hooks";
import { transaction, copyMetrics } from "./connection.js";
import type { FinancialDatabase } from "./connection.js";
import { TransactionFault } from "./contracts.js";
import type { Command, Metrics } from "./contracts.js";

/** Durable reservation precedes finance execution. Absence of a receipt grants nothing. */
export async function reserve(db: FinancialDatabase, m: Metrics, uid: string, kind: Command["kind"], id: string, payload: unknown) {
  const token = randomBytes(32).toString("hex");
  const row = await transaction(db, m, async (c) => {
    const r = await c.query("SELECT * FROM finance.reserve($1,$2,$3,$4,$5)", [uid, kind, id, JSON.stringify(payload), token]);
    return r.rows[0] as { token: string; state: string; result: unknown };
  });
  if(!isOpaqueId(row.token)||!["reserved","aborted","complete"].includes(row.state)||
      (row.state==="complete")!==(row.result!==null))throw new TransactionFault("uncertain","unavailable");
  if (row.state !== "complete" && row.token !== token) throw new TransactionFault("uncertain", "in-progress");
  return { command: Object.freeze({ uid, kind, id, token }), complete: row.state === "complete", result: row.result };
}
/** Only confirmed rollback permits this transition; a completed command cannot be reset. */
export async function abortConfirmed(db: FinancialDatabase, m: Metrics, command: Command): Promise<void> {
  const { uid, kind, id, token } = command;
  await transaction(db, m, async (c) => { await c.query("SELECT finance.abort_command($1,$2,$3,$4)", [uid, kind, id, token]); });
}
export async function timedWrite<T>(m: Metrics, body: () => Promise<T>): Promise<T> {
  const start = performance.now();
  try { return await body(); } finally { m.writeMs += performance.now() - start; }
}
export async function lock(c: PoolClient, command: Command): Promise<void> {
  await c.query("SELECT finance.lock_command($1,$2,$3,$4)", [command.uid, command.kind, command.id, command.token]);
}
/** Abort cleanup never replaces the original disposition or enables an uncertain retry. */
export async function execute<T>(db: FinancialDatabase, m: Metrics, command: Command, body: (c: PoolClient) => Promise<T>): Promise<T> {
  try { return await transaction(db, m, body); }
  catch (error) {
    if (!(error instanceof TransactionFault) || error.disposition === "aborted") {
      const cleanup = copyMetrics(m);
      try { await abortConfirmed(db, cleanup, command); } catch { /* Reservation stays fenced. */ }
    }
    throw error;
  }
}
