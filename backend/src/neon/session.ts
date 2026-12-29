import type { NeonConfig } from "./config.js";

/** No bootstrap/migration/publication SQL: inspect this exact checked-out direct session only. */
export const SESSION_QUERY = `SELECT current_database() db,current_user role,session_user login,
 current_setting('server_version_num')::integer postgres_version,
 current_setting('default_transaction_read_only')='on' read_only,
 (SELECT ssl FROM pg_catalog.pg_stat_ssl WHERE pid=pg_backend_pid()) tls,
 r.rolcanlogin can_login,(r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls) elevated,
 EXISTS(SELECT FROM pg_catalog.pg_roles x WHERE x.rolname<>current_user AND pg_has_role(current_user,x.oid,'MEMBER')) member,
 has_database_privilege(current_user,current_database(),'CREATE,TEMPORARY') database_writer,
 (SELECT datdba=r.oid FROM pg_catalog.pg_database WHERE datname=current_database()) database_owner,
 EXISTS(SELECT FROM pg_catalog.pg_namespace n WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema'
  AND (n.nspowner=r.oid OR has_schema_privilege(current_user,n.oid,'CREATE'))) schema_writer,
 EXISTS(SELECT FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema' AND c.relkind IN ('r','p','v','m','f','S')
  AND (c.relowner=r.oid OR (c.relkind='S' AND has_sequence_privilege(current_user,c.oid,'USAGE,UPDATE')) OR
   (c.relkind<>'S' AND (has_table_privilege(current_user,c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') OR
    has_any_column_privilege(current_user,c.oid,'INSERT,UPDATE,REFERENCES') OR
    CASE WHEN current_setting('server_version_num')::integer>=170000 THEN has_table_privilege(current_user,c.oid,'MAINTAIN') ELSE false END)))) object_writer,
 EXISTS(SELECT FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
  WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema' AND
   (p.proowner=r.oid OR has_function_privilege(current_user,p.oid,'EXECUTE WITH GRANT OPTION') OR
    (has_function_privilege(current_user,p.oid,'EXECUTE') AND
     NOT COALESCE(p.oid=ANY(ARRAY[to_regprocedure('finance.api_guard(text)'),to_regprocedure('finance.audit_projection(text)')]),false)))) unsafe_function,
 EXISTS(SELECT FROM pg_catalog.pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) a
  WHERE a.grantee IN (0,r.oid) AND a.privilege_type<>'SELECT' AND a.grantee<>d.defaclrole) unsafe_default,
 EXISTS(SELECT FROM pg_catalog.pg_parameter_acl p CROSS JOIN LATERAL aclexplode(p.paracl) a
  WHERE a.grantee IN (0,r.oid)) parameter_writer
 FROM pg_catalog.pg_roles r WHERE r.rolname=current_user`;

export const MARKER_QUERY = `SELECT d.identity,d.project_id,d.environment,d.mode,d.schema_version,l.version lifecycle
 FROM finance.deployment d CROSS JOIN finance.lifecycle_schema l`;
export const UNSAFE_FLAGS = Object.freeze(["elevated", "member", "database_writer", "database_owner", "schema_writer",
  "object_writer", "unsafe_function", "unsafe_default", "parameter_writer"]);

/** SQL admission only: tls describes the proxy-to-backend hop; NeonDatabase separately verifies the actual client socket. */
export function validateNeonSession(c: NeonConfig, rows: readonly Record<string, unknown>[], count: number | null): void {
  const row = rows[0];
  if (count !== 1 || rows.length !== 1 || !row || row.db !== c.database || row.role !== c.user || row.login !== c.user ||
    row.postgres_version !== c.postgresVersion || typeof row.tls !== "boolean" || row.can_login !== true || row.read_only !== true ||
    UNSAFE_FLAGS.some(flag => row[flag] !== false)) throw new Error("neon-session-unavailable");
}

/** Existing test-only financial lineage remains required; no provider-specific synthetic publication is issued. */
export function validateNeonMarker(c: NeonConfig, rows: readonly Record<string, unknown>[], count: number | null): void {
  const row = rows[0];
  if (count !== 1 || rows.length !== 1 || !row || row.identity !== c.deploymentIdentity ||
    row.project_id !== "demo-nospace-wallet" || row.environment !== "test" || row.mode !== "diagnostic" ||
    row.schema_version !== 1 || row.lifecycle !== 2) throw new Error("neon-session-unavailable");
}
