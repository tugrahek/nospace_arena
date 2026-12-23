import { performance } from "node:perf_hooks";
import { Pool } from "pg";
import type { PoolClient, PoolConfig } from "pg";
import type { Metrics } from "../../relational/contracts.js";
import { EnrollmentContractError } from "../lazy_enrollment.js";
import type { EnrollmentBudget } from "../lazy_enrollment.js";
import { LOCAL_IDENTITY_LIMITS, parseLocalIdentityConfig } from "./config.js";
import type { LocalIdentityConfig } from "./config.js";
import { remainingIdentityBudget } from "./budget.js";

/** Isolated local session only, never a FinancialBackend or a Google WalletPrincipal issuer. */
export class LocalIdentityDatabase {
  readonly config: Readonly<LocalIdentityConfig>;
  readonly #pool: Pool;
  #closing: Promise<void> | undefined;
  constructor(input: unknown, factory: (options: PoolConfig) => Pool = options => new Pool(options)) {
    this.config = parseLocalIdentityConfig(input);
    const limits = LOCAL_IDENTITY_LIMITS;
    this.#pool = factory({ host: this.config.host, port: this.config.port, database: this.config.database,
      user: `p3_identity_${this.config.purpose}_app`, max: limits.maxConnections, idleTimeoutMillis: limits.idleMs,
      connectionTimeoutMillis: limits.maxBudgetMs, query_timeout: limits.maxBudgetMs,
      options: `-c statement_timeout=${limits.maxBudgetMs} -c lock_timeout=${limits.maxBudgetMs} -c jit=off`,
      application_name: "nospace-local-identity-contract" });
    this.#pool.on("error", () => { /* Driver diagnostics never cross the contract. */ });
    this.#pool.on("connect", c => c.on("error", () => { /* Queries classify transport loss. */ }));
  }
  /** Verify the actual marker and all effective/SET-reachable privileges on every checkout. */
  async connect(m: Metrics, budget: EnrollmentBudget): Promise<PoolClient> {
    if (this.#closing) throw new EnrollmentContractError("outcome-unknown");
    const start = performance.now(); const client = await acquire(this.#pool, budget);
    m.poolWaitMs += performance.now() - start;
    try {
      await admit(client, this.config, budget); return client;
    } catch { client.release(true); throw new EnrollmentContractError("outcome-unknown"); }
  }
  /** Idempotent close; this instance cannot reopen a pool. */
  close(): Promise<void> { return this.#closing ??= this.#pool.end(); }
}

async function acquire(pool: Pool, budget: EnrollmentBudget): Promise<PoolClient> {
  const left = remainingIdentityBudget(budget);
  let expired = false, timer: ReturnType<typeof setTimeout> | undefined, abort: (() => void) | undefined;
  const pending = pool.connect().then(client => {
    if (expired || budget.signal.aborted || Date.now() >= budget.deadlineMs) {
      client.release(true); throw new EnrollmentContractError("outcome-unknown");
    }
    return client;
  });
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      abort = () => { expired = true; reject(new EnrollmentContractError("outcome-unknown")); };
      budget.signal.addEventListener("abort", abort, { once: true }); timer = setTimeout(abort, left);
    })]);
  } catch { throw new EnrollmentContractError("outcome-unknown"); }
  finally { clearTimeout(timer); if (abort) budget.signal.removeEventListener("abort", abort); }
}

async function admit(client: PoolClient, config: Readonly<LocalIdentityConfig>, budget: EnrollmentBudget): Promise<void> {
  const left = remainingIdentityBudget(budget);
  const timeout = { text: "SELECT set_config('statement_timeout',$1,false)", values: [String(left)], query_timeout: left };
  await client.query(timeout);
  const options = { text: "SELECT identity_local.session_guard($1,$2) ok,current_database() db,session_user actor",
    values: [config.identity, config.purpose], query_timeout: remainingIdentityBudget(budget) };
  const r = await client.query(options); remainingIdentityBudget(budget);
  if (r.rowCount !== 1 || r.rows[0]?.ok !== true || r.rows[0]?.db !== config.database ||
      r.rows[0]?.actor !== `p3_identity_${config.purpose}_app`) throw new EnrollmentContractError("outcome-unknown");
}
