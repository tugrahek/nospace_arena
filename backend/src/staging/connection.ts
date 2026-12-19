import { performance } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";
import { Pool } from "pg";
import type { PoolClient, PoolConfig } from "pg";
import type { FinancialSession } from "../relational/connection.js";
import type { DiagnosticDeployment, Metrics } from "../relational/contracts.js";
import { TransactionFault } from "../relational/contracts.js";
import { assertStagingConfig, stagingConfigDigest, stagingPublicationBinding, STAGING_LIMITS } from "./config.js";
import type { StagingConfig } from "./config.js";

export interface StagingPool { connect(): Promise<PoolClient>; end(): Promise<void> }
export type PoolFactory = (options: PoolConfig) => StagingPool;
const createPool: PoolFactory = options => {
  const pool = new Pool(options);
  pool.on("error", () => { /* Never log driver data. */ });
  pool.on("connect", c => c.on("error", () => { /* Classified by caller, never retried here. */ }));
  return pool;
};
const SESSION = `SELECT current_database() db,current_user role,
 (SELECT rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls FROM pg_roles WHERE rolname=current_user) elevated,
 pg_has_role(current_user,'p1_owner','MEMBER') owner_member,pg_has_role(current_user,'p1_enroller','MEMBER') enroller_member,
 pg_has_role(current_user,'cloudsqlsuperuser','MEMBER') cloudsql_super,
 has_schema_privilege(current_user,'finance','CREATE') schema_writer,
 has_schema_privilege(current_user,'ops','CREATE') ops_writer,
 EXISTS(SELECT FROM pg_tables p WHERE p.schemaname IN ('finance','ops') AND
 has_table_privilege(current_user,quote_ident(p.schemaname)||'.'||quote_ident(p.tablename),'INSERT,UPDATE,DELETE,TRUNCATE')) direct_writer,
 pg_has_role(current_user,'p1_runtime','MEMBER') runtime_member,
 pg_has_role(current_user,'p2_staging_publisher','MEMBER') publisher_member,
 ops.reader_isolated(current_user::name) reader_isolated`;
/** Private proxy connection; fresh SQL identity and immutable staging marker checked before each transaction. */
export class StagingDatabase implements FinancialSession {
  readonly deployment: Readonly<DiagnosticDeployment>;
  readonly #pool: StagingPool;
  constructor(readonly config: StagingConfig, factory: PoolFactory = createPool) {
    assertStagingConfig(config);
    this.deployment = Object.freeze({ host: "127.0.0.1", port: 5432, database: config.database,
      user: config.runtimeServiceAccount.replace(/\.gserviceaccount\.com$/u, ""),
      projectId: "demo-nospace-wallet", identity: config.deploymentIdentity, lifecycle: 2 });
    this.#pool = factory({ host: "127.0.0.1", port: 5432, database: this.deployment.database, user: this.deployment.user,
      max: STAGING_LIMITS.poolSize, connectionTimeoutMillis: STAGING_LIMITS.poolMs, idleTimeoutMillis: 1000,
      query_timeout: 30000, application_name: "nospace-p2-isolated-staging" });
  }
  async connect(m: Metrics): Promise<PoolClient> {
    assertStagingConfig(this.config);
    const start = performance.now(); let client: PoolClient | undefined;
    try {
      client = await this.#pool.connect(); m.poolWaitMs += performance.now() - start;
      const end = start + STAGING_LIMITS.dependencyMs;
      const query = async (text: string) => {
        const left = Math.ceil(end - performance.now()); if (left <= 0) throw new Error("staging-check-deadline");
        const settings = { text, query_timeout: left }; return client!.query(settings);
      };
      const r = await query(SESSION); const row = r.rows[0];
      if (r.rowCount !== 1 || row.db !== this.deployment.database || row.role !== this.deployment.user ||
        row.elevated !== false || row.owner_member !== false || row.enroller_member !== false || row.cloudsql_super !== false ||
        row.schema_writer !== false || row.ops_writer !== false || row.direct_writer !== false || row.runtime_member !== false ||
        row.publisher_member !== false || row.reader_isolated !== true) throw new Error("staging-role");
      const marker = await query("SELECT s.*,d.identity lineage_identity,d.project_id lineage_project,d.environment,d.mode,d.schema_version,l.version lifecycle,p.publication_id,p.binding,p.publication_valid FROM ops.staging_deployment s CROSS JOIN finance.deployment d CROSS JOIN finance.lifecycle_schema l LEFT JOIN ops.runtime_publication p ON true");
      validateMarker(this.config, marker.rows, marker.rowCount);
      assertStagingConfig(this.config); return client;
    } catch { client?.release(true); throw new TransactionFault("aborted", "unavailable"); }
  }
  async close(): Promise<void> { await this.#pool.end(); }
}
/** Hashes identify reviewed artifacts; actual IAM session and owner-issued marker remain mandatory. */
export function validateMarker(c: StagingConfig, rows: readonly Record<string, unknown>[], count: number | null): void {
  const m = rows[0];
  if (count !== 1 || !m || m.project_id !== c.projectId || m.firebase_project_id !== c.projectId || m.sql_instance !== c.sqlInstance ||
    m.database_name !== c.database || m.runtime_identity !== c.runtimeServiceAccount || m.deployment_identity !== c.deploymentIdentity ||
    m.image !== c.image || m.schema_digest !== c.schemaDigest || m.lineage_identity !== c.deploymentIdentity ||
    m.lineage_project !== "demo-nospace-wallet" || m.environment !== "test" || m.mode !== "diagnostic" ||
    m.schema_version !== 1 || m.lifecycle !== 2 || m.synthetic_only !== true || m.config_digest !== stagingConfigDigest(c) ||
    typeof m.publication_id !== "string" || !/^[a-f0-9]{64}$/u.test(m.publication_id) || m.publication_valid !== true ||
    !isDeepStrictEqual(m.binding, stagingPublicationBinding(c))) throw new Error("staging-marker-unavailable");
}
