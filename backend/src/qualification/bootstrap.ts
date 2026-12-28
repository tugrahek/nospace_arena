import type { QualificationConfig } from "./config.js";
import { assertA3Target } from "./job_config.js";

/** Offline SQL candidates only. Rendering neither proves ownership/ACLs nor authorizes execution or login. */
export function qualificationBootstrap(c: QualificationConfig) {
  assertA3Target(c);
  return {
    status: "BLOCKED_REMOTE_OWNER_IAM_AND_PROVIDER_ACCEPTANCE", executable: false,
    createDatabaseSql: `CREATE DATABASE "${c.neon.database}" TEMPLATE template0;`,
    initializeSql: initialization(c),
    activation: "BLOCKED: seed throwaway password while NOLOGIN; provider reset; compare role/ACLs; separate login approval",
    boundaries: ["Fresh empty owner-verified synthetic branch only; database owner is the executing administrator, never reader",
      "No existing-target adoption, IF NOT EXISTS, upsert, retry, drop, financial schema or functions",
      "PASSWORD NULL cannot be reset by Neon; no final or throwaway password is rendered",
      "Inspect both directions of role membership and all reachable databases before and after provider reset",
      "Only the exact new database is hardened; unrelated roles/databases and provider-owned objects are not altered"],
  };
}

function initialization(c: QualificationConfig): string {
  return `BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='5s';
DO $qualification$
BEGIN
  IF current_database() <> '${c.neon.database}' OR current_user <> session_user OR
    current_setting('server_version_num')::integer <> ${c.neon.postgresVersion} OR
    NOT EXISTS (SELECT FROM pg_catalog.pg_database WHERE datname=current_database() AND datdba=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname=current_user)) OR
    EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname='${c.neon.user}') OR
    EXISTS (SELECT FROM pg_catalog.pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public','information_schema')) OR
    EXISTS (SELECT FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema') OR
    EXISTS (SELECT FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema')
  THEN RAISE EXCEPTION 'qualification-bootstrap-target-rejected'; END IF;
END
$qualification$;
CREATE ROLE "${c.neon.user}" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
ALTER ROLE "${c.neon.user}" SET default_transaction_read_only=on;
ALTER ROLE "${c.neon.user}" SET search_path=pg_catalog;
REVOKE ALL ON DATABASE "${c.neon.database}" FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
CREATE SCHEMA finance;
REVOKE ALL ON SCHEMA finance FROM PUBLIC;
${markerTables(c)}
GRANT CONNECT ON DATABASE "${c.neon.database}" TO "${c.neon.user}";
GRANT USAGE ON SCHEMA finance TO "${c.neon.user}";
GRANT SELECT ON finance.deployment,finance.lifecycle_schema TO "${c.neon.user}";
COMMIT;`;
}

function markerTables(c: QualificationConfig): string {
  return `CREATE TABLE finance.deployment (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  identity text NOT NULL CHECK(identity ~ '^[a-f0-9]{64}$' AND identity <> repeat('0',64)),
  project_id text NOT NULL CHECK(project_id='demo-nospace-wallet'),
  environment text NOT NULL CHECK(environment='test'), mode text NOT NULL CHECK(mode='diagnostic'),
  schema_version integer NOT NULL CHECK(schema_version=1)
);
CREATE TABLE finance.lifecycle_schema (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton), version integer NOT NULL CHECK(version=2)
);
INSERT INTO finance.deployment(singleton,identity,project_id,environment,mode,schema_version)
  VALUES(true,'${c.neon.deploymentIdentity}','demo-nospace-wallet','test','diagnostic',1);
INSERT INTO finance.lifecycle_schema(singleton,version) VALUES(true,2);`;
}
