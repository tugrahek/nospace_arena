import type { PoolClient } from "pg";
import { TransactionFault } from "../../relational/contracts.js";

const O = "finance.opaque", S = "finance.seconds", N = "finance.nanos";
const FUNCTIONS = [`lock_account(text)`,`reserve(text,text,${O},jsonb,${O})`,`lock_command(text,text,${O},${O})`,
  `abort_command(text,text,${O},${O})`,`complete_audit(text,${O},${O})`,`apply_credit(text,${O},${O},jsonb)`,
  `apply_spend(text,${O},${O},${S},${N})`,`validate_replay(text,${O})`,`credit_replay(text,${O})`,
  `apply_refund(text,${O},${S},${N})`,`recover_command(text,text,${O},${O},${O})`,`bind_account(text,${O})`,
  `issue_intent(text,${O},text,${S},${N})`,`claim_intent(text,${O},${O},text,${S},${N})`,`persist_token(text,${O},${O},text,jsonb)`,
  `claim_consumption(${O},${O})`,`consumption_snapshot(${O},${O},bigint)`,`consumption_dispatch(${O},${O},bigint,bigint,boolean)`,
  `finish_consumption(${O},${O},bigint,bigint,text,integer)`,`audit_projection(text)`,`api_guard(text)`].map(x => "finance."+x);

/** Fixed local runtime grant profile. No trusted inventory supplied by a request or a role name alone. */
export async function admitPurchaseSession(c: PoolClient, database: string, identity: string): Promise<void> {
  const query = { text: `SELECT current_database() db,session_user actor,
    (SELECT array_agg(rolname::text ORDER BY rolname) FROM pg_roles WHERE rolname=session_user OR pg_has_role(session_user,oid,'SET')) roles,
    EXISTS(SELECT FROM pg_roles r WHERE (r.rolname=session_user OR pg_has_role(session_user,r.oid,'SET')) AND (
      r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls
      OR EXISTS(SELECT FROM pg_auth_members m WHERE m.member=r.oid AND m.admin_option)
      OR has_database_privilege(r.oid,current_database(),'CREATE,TEMP')
      OR EXISTS(SELECT FROM pg_namespace n WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema' AND has_schema_privilege(r.oid,n.oid,'CREATE'))
      OR EXISTS(SELECT FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema'
        AND (pg_has_role(r.oid,t.relowner,'USAGE') OR CASE WHEN t.relkind='S' THEN has_sequence_privilege(r.oid,t.oid,'SELECT,UPDATE,USAGE')
        ELSE has_table_privilege(r.oid,t.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
        OR has_any_column_privilege(r.oid,t.oid,'INSERT,UPDATE,REFERENCES')
        OR (n.nspname<>'finance' AND t.oid<>'ops.staging_deployment'::regclass AND has_any_column_privilege(r.oid,t.oid,'SELECT')) END))
      OR EXISTS(SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema'
        AND has_function_privilege(r.oid,p.oid,'EXECUTE') AND NOT (p.oid=ANY($1::regprocedure[])
        OR p.oid=to_regprocedure('identity_local.purchase_guard(text,finance.opaque,finance.opaque,finance.opaque,finance.opaque,boolean)')))
      OR EXISTS(SELECT FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) x WHERE (x.grantee=0 OR pg_has_role(r.oid,x.grantee,'USAGE'))
        AND x.grantee<>d.defaclrole AND (d.defaclnamespace<>'finance'::regnamespace OR x.privilege_type<>'SELECT'))
      OR EXISTS(SELECT FROM pg_parameter_acl p CROSS JOIN LATERAL aclexplode(p.paracl) x WHERE x.grantee=0 OR pg_has_role(r.oid,x.grantee,'USAGE')))) unsafe,
    (SELECT count(*)=1 FROM finance.deployment WHERE identity=$2 AND project_id='demo-nospace-wallet' AND environment='test' AND mode='diagnostic' AND schema_version=1) marker,
    (SELECT count(*)=1 FROM finance.lifecycle_schema WHERE version=2) lifecycle`, values: [FUNCTIONS,identity], query_timeout: 1000 };
  const r = (await c.query(query)).rows[0];
  if (!r || r.db !== database || r.actor !== "p3_purchase_app" || r.unsafe || !r.marker || !r.lifecycle ||
      JSON.stringify(r.roles) !== JSON.stringify(["p1_runtime", "p3_purchase_app"])) throw new TransactionFault("aborted","unavailable");
}
