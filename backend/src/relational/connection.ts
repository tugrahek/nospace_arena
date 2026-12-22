import { Pool } from "pg";
import type { PoolClient } from "pg";
import { performance } from "node:perf_hooks";
import { isOpaqueId } from "../verification_contracts.js";
import { SpendingError } from "../spending_contracts.js";
import { CreditError } from "../credit.js";
import { TransactionFault } from "./contracts.js";
import type { DiagnosticDeployment, Metrics } from "./contracts.js";

/** Internal session port; diagnostic construction and financial transaction policy remain fixed. */
export interface FinancialSession {
  readonly deployment: Readonly<DiagnosticDeployment>;
  connect(metrics: Metrics): Promise<PoolClient>;
  close(): Promise<void>;
}

const SPENDING_CODES = new Set(["invalid-unlock-request", "request-conflict", "spending-review-required", "catalog-unavailable"]);
const CREDIT_CODES = new Set(["invalid-verified-purchase", "purchase-conflict", "purchase-blocked", "invalid-credit-state", "numeric-overflow"]);
const deadlines = new WeakMap<Metrics, number>();
function remaining(m: Metrics, transactionEnd = Infinity): number {
  if (!deadlines.has(m)) deadlines.set(m,performance.now()+30000);
  const value=Math.ceil(Math.min(deadlines.get(m)!,transactionEnd)-performance.now());
  if(value<=0)throw new TransactionFault("aborted","unavailable");
  return value;
}
async function setBudget(c: PoolClient,m: Metrics,end: number): Promise<void> {
  const value=remaining(m,end);
  const config={text:"SELECT set_config('statement_timeout',$1,true)",values:[String(value)],query_timeout:value};
  await c.query(config);
}
/** Bound every body query AND commit by the same monotonic budget. */
function guarded(c: PoolClient,m: Metrics,end: number): PoolClient {
  return new Proxy(c,{get(target,key){
    if(key!=="query"){const value=Reflect.get(target,key);return typeof value==="function"?value.bind(target):value;}
    return async(text: string,values?: unknown[])=>{
      if(typeof text!=="string" || (values!==undefined&&!Array.isArray(values)))throw new TransactionFault("aborted","unavailable");
      await setBudget(c,m,end);
      const config={text,...(values===undefined?{}:{values}),query_timeout:remaining(m,end)};
      return c.query(config);
    };
  }});
}
/** This checkpoint cannot connect to non-loopback, non-demo or production databases. */
export class FinancialDatabase {
  readonly #pool: Pool;
  readonly deployment: Readonly<DiagnosticDeployment>;
  constructor(config: DiagnosticDeployment) {
    if (config.host !== "127.0.0.1" || !/^p1_[a-z0-9_]+$/u.test(config.database) ||
        !config.projectId.startsWith("demo-") || !isOpaqueId(config.identity) ||
        !Number.isInteger(config.port) || config.port < 1024 || config.port > 65535 || config.user !== "p1_app") {
      throw new TransactionFault("aborted", "unavailable");
    }
    this.deployment = Object.freeze({ ...config });
    this.#pool = new Pool({ host: config.host, port: config.port, database: config.database,
      user: config.user, max: 8, connectionTimeoutMillis: 1000, idleTimeoutMillis: 1000,
      query_timeout: 30000, application_name: config.lifecycle===2?"nospace-p1-lifecycle-diagnostic":"nospace-p1-early-diagnostic" });
    this.#pool.on("error", () => { /* No raw driver data crosses the boundary. */ });
    this.#pool.on("connect", client => client.on("error", () => { /* Pending queries classify connection loss. */ }));
  }
  /** Verify actual session privileges, not merely a caller-supplied deployment flag. */
  async connect(metrics: Metrics): Promise<PoolClient> {
    remaining(metrics);
    const start = performance.now(); const client = await this.#pool.connect();
    metrics.poolWaitMs += performance.now() - start;
    try {
      const config={text:`SELECT d.*,current_database() db,current_user role,
        (SELECT rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls FROM pg_roles WHERE rolname=current_user) elevated,
        pg_has_role(current_user,'p1_owner','MEMBER') owner_member,
        pg_has_role(current_user,'p1_enroller','MEMBER') enroller_member,
        has_schema_privilege(current_user,'finance','CREATE') schema_writer,
        EXISTS(SELECT FROM pg_tables p WHERE p.schemaname='finance' AND
          has_table_privilege(current_user,quote_ident(p.schemaname)||'.'||quote_ident(p.tablename),'INSERT,UPDATE,DELETE,TRUNCATE')) direct_writer,
        pg_has_role(current_user,'p1_runtime','MEMBER') runtime_member FROM finance.deployment d`,query_timeout:remaining(metrics)};
      const r = await client.query(config);
      const d = r.rows[0]; const expected = this.deployment;
      if (r.rowCount !== 1 || d.identity !== expected.identity || d.project_id !== expected.projectId ||
          d.db !== expected.database || d.role !== expected.user || d.environment !== "test" || d.mode !== "diagnostic" ||
          d.schema_version !== 1 || d.elevated || d.owner_member || d.enroller_member || d.schema_writer || d.direct_writer || !d.runtime_member) throw new Error("deployment");
      if(expected.lifecycle===2){
        const lifecycleQuery={text:"SELECT version FROM finance.lifecycle_schema WHERE singleton",query_timeout:remaining(metrics)};
        const lifecycle=await client.query(lifecycleQuery);
        if(lifecycle.rowCount!==1||lifecycle.rows[0].version!==2)throw new Error("lifecycle-deployment");
      }
      return client;
    } catch { client.release(true); throw new TransactionFault("aborted", "unavailable"); }
  }
  async close(): Promise<void> { await this.#pool.end(); }
}
export function metrics(budgetMs=30000): Metrics {
  if(!Number.isInteger(budgetMs)||budgetMs<1||budgetMs>30000)throw new TransactionFault("aborted","unavailable");
  const m: Metrics={ poolWaitMs: 0, auditMs: 0, writeMs: 0, commitMs: 0, totalMs: 0, disposition: "aborted" };
  deadlines.set(m,performance.now()+budgetMs);return m;
}
export function copyMetrics(m: Metrics): Metrics {
  const copy={...m};deadlines.set(copy,deadlines.get(m)!);return copy;
}
function sanitized(error: unknown, commitStarted: boolean): Error {
  if (error instanceof SpendingError || error instanceof CreditError || error instanceof TransactionFault) return error;
  const e = error as { code?: string; message?: string };
  if (e.code === "40001" || e.code === "40P01") return new TransactionFault("aborted", "serialization");
  if (e.code === "23505" && (error as { constraint?: string }).constraint === "purchases_pkey") return new CreditError("purchase-conflict");
  if (e.code === "P0001" && SPENDING_CODES.has(e.message ?? "")) return new SpendingError(e.message as "request-conflict");
  if (e.code === "P0001" && CREDIT_CODES.has(e.message ?? "")) return new CreditError(e.message as "purchase-conflict");
  return new TransactionFault(commitStarted ? "uncertain" : "aborted", "unavailable");
}
/** No callback retry. A COMMIT transport failure never means confirmed rollback. */
export async function transaction<T>(db: Pick<FinancialSession, "connect">, m: Metrics, body: (client: PoolClient) => Promise<T>, readOnly = false): Promise<T> {
  let client: PoolClient | undefined; let committing = false; let broken = false;
  try {
    client = await db.connect(m); await client.query(readOnly ? "BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY" : "BEGIN ISOLATION LEVEL SERIALIZABLE");
    await client.query("SET LOCAL statement_timeout='25s'; SET LOCAL lock_timeout='5s'; SET LOCAL jit=off; SET LOCAL enable_seqscan=off; SET LOCAL plan_cache_mode=force_custom_plan");
    const end=Math.min(performance.now()+25000,performance.now()+remaining(m));
    const result = await body(guarded(client,m,end)); await setBudget(client,m,end);
    const config={text:"COMMIT",query_timeout:remaining(m,end)};committing = true; const start = performance.now();
    try { await client.query(config); } finally { m.commitMs += performance.now() - start; }
    m.disposition = "confirmed"; return result;
  } catch (error) {
    const safe = sanitized(error, committing);
    m.disposition = safe instanceof TransactionFault ? safe.disposition : "aborted";
    broken = m.disposition === "uncertain";
    if(!committing && performance.now()>=(deadlines.get(m)??Infinity))broken=true;
    if (client && !broken) { try { await client.query("ROLLBACK"); } catch { broken = true; } }
    throw safe;
  } finally { client?.release(broken); }
}
