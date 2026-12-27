-- Fresh owned local fixture only; never deployment, financial authority or provider provisioning.
BEGIN;
DO $$
BEGIN
  IF current_database() !~ '^p2_staging_c3local_[a-f0-9]+$' OR NOT EXISTS (
    SELECT 1 FROM identity_local.deployment WHERE database_oid=(SELECT oid FROM pg_database WHERE datname=current_database())
  ) THEN RAISE EXCEPTION 'local-progress-only'; END IF;
END $$;
CREATE ROLE p5_progress_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
CREATE ROLE p5_progress_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
CREATE SCHEMA progress_sync AUTHORIZATION p5_progress_owner;
REVOKE ALL ON SCHEMA progress_sync FROM PUBLIC;
SET ROLE p5_progress_owner;
ALTER DEFAULT PRIVILEGES IN SCHEMA progress_sync REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
CREATE TABLE progress_sync.deployment(identity text NOT NULL CHECK(identity ~ '^[a-f0-9]{64}$'));
CREATE TABLE progress_sync.profiles(
  uid text PRIMARY KEY CHECK(length(uid) BETWEEN 1 AND 128),
  stars jsonb NOT NULL DEFAULT '{}' CHECK(jsonb_typeof(stars)='object'),
  revision bigint NOT NULL DEFAULT 0 CHECK(revision BETWEEN 0 AND 9007199254740991)
);

CREATE FUNCTION progress_sync.exchange(owner_uid text, operation text, incoming jsonb, catalog integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,progress_sync,pg_temp AS $$
DECLARE
  old_stars jsonb; merged jsonb; rev bigint; item record;
BEGIN
  IF owner_uid IS NULL OR length(owner_uid) NOT BETWEEN 1 AND 128 OR owner_uid<>btrim(owner_uid)
    OR owner_uid ~ '[[:cntrl:]/]' OR owner_uid IN ('.','..') OR owner_uid ~ '^__.*__$'
    OR operation NOT IN ('preview','merge') OR operation IS NULL OR catalog IS DISTINCT FROM 1
    OR incoming IS NULL OR jsonb_typeof(incoming)<>'object' OR octet_length(incoming::text)>8192
  THEN RAISE EXCEPTION 'invalid-progress'; END IF;
  FOR item IN SELECT key,value FROM jsonb_each(incoming) LOOP
    IF item.key !~ '^c(0[1-9]|1[0-2])$' OR jsonb_typeof(item.value)<>'number'
      OR item.value::text !~ '^[0-3]$' THEN RAISE EXCEPTION 'invalid-progress'; END IF;
  END LOOP;
  IF operation='preview' THEN
    IF incoming<>'{}'::jsonb THEN RAISE EXCEPTION 'invalid-progress'; END IF;
    SELECT stars,revision INTO old_stars,rev FROM progress_sync.profiles WHERE uid=owner_uid;
  ELSE
    INSERT INTO progress_sync.profiles(uid) VALUES(owner_uid) ON CONFLICT DO NOTHING;
    SELECT stars,revision INTO old_stars,rev FROM progress_sync.profiles WHERE uid=owner_uid FOR UPDATE;
    SELECT coalesce(jsonb_object_agg(key,best),'{}') INTO merged FROM (
      SELECT key,max(value::integer) best FROM (
        SELECT key,value FROM jsonb_each_text(old_stars) UNION ALL SELECT key,value FROM jsonb_each_text(incoming)
      ) all_values GROUP BY key HAVING max(value::integer)>0
    ) best_values;
    IF merged<>old_stars THEN
      UPDATE progress_sync.profiles SET stars=merged,revision=revision+1 WHERE uid=owner_uid RETURNING revision INTO rev;
      old_stars:=merged;
    END IF;
  END IF;
  RETURN jsonb_build_object('schema',1,'catalog',1,'uid',owner_uid,'revision',coalesce(rev,0),'stars',coalesce(old_stars,'{}'));
END $$;
-- Guard is invoker-scoped: unexpected inherited roles or financial ACLs reject every checkout.
CREATE FUNCTION progress_sync.runtime_guard(expected text) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,progress_sync,pg_temp AS $$
  SELECT session_user='p5_progress_app'
    AND (SELECT count(*)=1 AND bool_and(identity=expected) FROM progress_sync.deployment)
    AND NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=session_user AND
      (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls))
    AND NOT EXISTS (SELECT 1 FROM pg_auth_members WHERE member=(SELECT oid FROM pg_roles WHERE rolname=session_user))
    AND NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname !~ '^pg_' AND
      (c.relowner=(SELECT oid FROM pg_roles WHERE rolname=session_user) OR
       CASE WHEN c.relkind='S' THEN has_sequence_privilege(session_user,c.oid,'USAGE,SELECT,UPDATE')
       WHEN c.relkind IN ('r','p','v','m','f') THEN has_table_privilege(session_user,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         OR has_any_column_privilege(session_user,c.oid,'SELECT,INSERT,UPDATE,REFERENCES') ELSE false END))
    AND NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname !~ '^pg_' AND
      has_function_privilege(session_user,p.oid,'EXECUTE') AND p.oid NOT IN
        ('progress_sync.runtime_guard(text)'::regprocedure,'progress_sync.exchange(text,text,jsonb,integer)'::regprocedure))
$$;

RESET ROLE;
GRANT USAGE ON SCHEMA progress_sync TO p5_progress_app;
GRANT EXECUTE ON FUNCTION progress_sync.runtime_guard(text),progress_sync.exchange(text,text,jsonb,integer) TO p5_progress_app;
INSERT INTO progress_sync.deployment SELECT identity FROM identity_local.deployment;
COMMIT;
