-- Apply only to a NEW isolated staging database after immutable SQL001-007.
-- This transaction creates no financial state, marker, user, membership or enrollment.
-- An authorized schema operator publishes a reviewed marker separately; absence stays closed.
BEGIN;
DO $$BEGIN
 IF current_database() !~ '^p2_staging_[a-z0-9_]+$' OR
    (SELECT count(*) FROM finance.deployment WHERE environment='test' AND mode='diagnostic'
      AND project_id='demo-nospace-wallet' AND schema_version=1) <> 1 OR
    (SELECT count(*) FROM finance.lifecycle_schema WHERE version=2) <> 1
 THEN RAISE EXCEPTION 'isolated-staging-required'; END IF;
END$$;
CREATE SCHEMA ops AUTHORIZATION p1_owner;
REVOKE ALL ON SCHEMA ops FROM PUBLIC;
SET LOCAL ROLE p1_owner;
CREATE TABLE ops.staging_deployment (
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
 project_id text NOT NULL CHECK(project_id ~ '^nospace-stg-[a-z0-9-]+$'),
 firebase_project_id text NOT NULL CHECK(firebase_project_id=project_id),
 sql_instance text NOT NULL CHECK(sql_instance LIKE project_id||':%:nospace-stg-%'),
 database_name text NOT NULL CHECK(database_name ~ '^p2_staging_[a-z0-9_]+$'),
 runtime_identity text NOT NULL,
 deployment_identity finance.opaque NOT NULL,
 image text NOT NULL CHECK(image ~ '@sha256:[a-f0-9]{64}$'),
 schema_digest finance.opaque NOT NULL,
 config_digest finance.opaque NOT NULL,
 synthetic_only boolean NOT NULL CHECK(synthetic_only)
);
REVOKE ALL ON ALL TABLES IN SCHEMA ops FROM PUBLIC;
GRANT USAGE ON SCHEMA ops TO p1_runtime;
GRANT SELECT ON ops.staging_deployment TO p1_runtime;
COMMIT;
