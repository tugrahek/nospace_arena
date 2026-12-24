import { Pool } from "pg";
import type { PoolClient, PoolConfig } from "pg";
import { assertVerifiedIdentity } from "../identity/verified_principal.js";
import type { VerifiedIdentityPrincipal } from "../identity/verified_principal.js";
import { parseLocalIdentityConfig } from "../identity/local/config.js";
import { metrics, transaction } from "../relational/connection.js";
import type { AdsOwner } from "./contracts.js";
import { RemoveAdsError, opaque } from "./contracts.js";

/** Isolated local entitlement session. Never exported by HTTP/functions/production composition. */
export class LocalRemoveAdsSession {
  readonly #pool: Pool;
  readonly #owner: Readonly<AdsOwner>;
  readonly #identity: string;
  readonly #database: string;
  #closing: Promise<void> | undefined;
  constructor(input: unknown, private readonly principal: VerifiedIdentityPrincipal, owner: AdsOwner,
    factory: (config: PoolConfig) => Pool = config => new Pool(config)) {
    const config = parseLocalIdentityConfig(input); assertVerifiedIdentity(principal);
    if (owner.uid !== principal.uid) throw new RemoveAdsError("stale-session");
    [owner.gameAccountId,owner.enrollmentId,owner.ownershipRevision].forEach(opaque);
    this.#owner = Object.freeze({ ...owner }); this.#identity = config.identity; this.#database = config.database;
    this.#pool = factory({ host: config.host, port: config.port, database: config.database, user: "p4_ads_app",
      max: 4, idleTimeoutMillis: 1000, connectionTimeoutMillis: 1000, query_timeout: 1000,
      options: "-c statement_timeout=1000 -c lock_timeout=1000", application_name: "nospace-local-remove-ads" });
    this.#pool.on("error", () => {}); this.#pool.on("connect", c => c.on("error", () => {}));
  }
  get uid(): string { return this.#owner.uid; }
  assertCurrent(): void {
    assertVerifiedIdentity(this.principal); if (this.#closing) throw new RemoveAdsError("stale-session");
  }
  /** Every call rechecks owner/history inside the same transaction, with no automatic replay. */
  async call<T>(op: string, args: object = {}): Promise<T> {
    this.assertCurrent(); const frozen = JSON.stringify(args);
    const result = await transaction({ connect: async () => this.connect() },metrics(1000),async c => {
      this.assertCurrent();
      const r = await c.query("SELECT remove_ads.api($1,$2,$3,$4) result",[this.#owner,this.#identity,op,frozen]);
      this.assertCurrent(); return r.rows[0].result as T;
    });
    this.assertCurrent(); return result;
  }
  private async connect(): Promise<PoolClient> {
    this.assertCurrent(); const c = await this.#pool.connect();
    try { this.assertCurrent(); await admit(c,this.#database); return this.guarded(c); }
    catch { c.release(true); throw new RemoveAdsError("unavailable"); }
  }
  private guarded(c: PoolClient): PoolClient {
    return new Proxy(c,{ get: (target,key) => {
      if (key !== "query") { const value = Reflect.get(target,key); return typeof value === "function" ? value.bind(target) : value; }
      return async (query: string | { text: string }, values?: unknown[]) => {
        if ((typeof query === "string" ? query : query.text) !== "ROLLBACK") this.assertCurrent();
        return target.query(query as string,values);
      };
    } });
  }
  /** Close fences late callbacks; the instance cannot be resurrected. */
  close(): Promise<void> { return this.#closing ??= this.#pool.end(); }
}

/** Exact SET-reachable roles and negative privilege inventory, including columns/defaults/parameters. */
async function admit(c: PoolClient, database: string): Promise<void> {
  const r = (await c.query(`SELECT current_database() db,session_user actor,
    EXISTS(SELECT FROM pg_roles r WHERE (r.rolname=session_user OR pg_has_role(session_user,r.oid,'SET')) AND
      (r.rolname<>'p4_ads_app' OR r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolbypassrls OR r.rolreplication
      OR has_database_privilege(r.oid,current_database(),'CREATE,TEMP')
      OR EXISTS(SELECT FROM pg_auth_members m WHERE m.member=r.oid AND m.admin_option)
      OR EXISTS(SELECT FROM pg_namespace n WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema' AND has_schema_privilege(r.oid,n.oid,'CREATE'))
      OR EXISTS(SELECT FROM pg_class t JOIN pg_namespace n ON t.relnamespace=n.oid WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema'
        AND CASE WHEN t.relkind='S' THEN has_sequence_privilege(r.oid,t.oid,'SELECT,UPDATE,USAGE') ELSE
        has_table_privilege(r.oid,t.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
        OR has_any_column_privilege(r.oid,t.oid,'SELECT,INSERT,UPDATE,REFERENCES') END)
      OR EXISTS(SELECT FROM pg_proc p JOIN pg_namespace n ON p.pronamespace=n.oid WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema'
        AND has_function_privilege(r.oid,p.oid,'EXECUTE') AND p.oid<>'remove_ads.api(jsonb,text,text,jsonb)'::regprocedure)
      OR EXISTS(SELECT FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) x
        WHERE x.grantee<>d.defaclrole AND (x.grantee=0 OR pg_has_role(r.oid,x.grantee,'USAGE')))
      OR EXISTS(SELECT FROM pg_parameter_acl p CROSS JOIN LATERAL aclexplode(p.paracl) x WHERE x.grantee=0 OR pg_has_role(r.oid,x.grantee,'USAGE')))) unsafe`)).rows[0];
  if (!r || r.db !== database || r.actor !== "p4_ads_app" || r.unsafe) throw new RemoveAdsError("unavailable");
}
