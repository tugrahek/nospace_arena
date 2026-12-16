import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { timedWrite } from "./repository.js";
import type { Command } from "./contracts.js";
import { metrics,transaction } from "./connection.js";
import type { FinancialDatabase } from "./connection.js";
import { opaque } from "./lifecycle_contracts.js";

/** Explicit internal reconciliation. Never calls an executor or releases from receipt absence alone. */
export async function recover(db: FinancialDatabase, command: Command) {
  opaque(command.id);opaque(command.token);
  const m=metrics();const replacement=randomBytes(32).toString("hex");const start=performance.now();
  try {
    const result=await transaction(db,m,async c=>{
      const r=await timedWrite(m,()=>c.query("SELECT finance.recover_command($1,$2,$3,$4,$5) result",
        [command.uid,command.kind,command.id,command.token,replacement]));
      return r.rows[0].result as "aborted"|"complete";
    });
    return {result,metrics:m};
  } finally { m.totalMs=performance.now()-start; }
}
