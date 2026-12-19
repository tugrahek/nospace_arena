-- New isolated staging databases only. Original financial SQL/guards are immutable.
BEGIN;
DO $$DECLARE n text;BEGIN
 IF current_database() !~ '^p2_staging_[a-z0-9_]+$' THEN RAISE EXCEPTION 'isolated-staging-required'; END IF;
 FOREACH n IN ARRAY ARRAY['p2_staging_reader','p2_staging_publisher'] LOOP
  IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname=n) THEN EXECUTE format('CREATE ROLE %I NOLOGIN',n);END IF;
  IF EXISTS(SELECT FROM pg_roles WHERE rolname=n AND (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls))
  OR pg_has_role(n,'p1_owner','MEMBER') OR pg_has_role(n,'p1_runtime','MEMBER') OR pg_has_role(n,'p1_enroller','MEMBER')
  THEN RAISE EXCEPTION 'staging-role-mismatch';END IF;
 END LOOP;
END$$;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
DO $$BEGIN EXECUTE format('REVOKE CREATE,TEMP ON DATABASE %I FROM PUBLIC',current_database()); END$$;
SET LOCAL ROLE p1_owner;
CREATE TABLE ops.publication_approval(
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton), id finance.opaque NOT NULL UNIQUE,
 config jsonb NOT NULL,config_digest finance.opaque NOT NULL,catalog jsonb NOT NULL,
 publisher name NOT NULL,runtime_login name NOT NULL,trusted_administrators name[] NOT NULL,
 source_evidence jsonb NOT NULL,schema_inventory jsonb NOT NULL,
 database_oid oid NOT NULL,approved_by name NOT NULL DEFAULT session_user,
 CHECK(jsonb_typeof(config)='object'),CHECK(jsonb_typeof(source_evidence)='object')
);
CREATE TABLE ops.staging_publication(
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),id finance.opaque NOT NULL UNIQUE REFERENCES finance.migration_stage(id),
 token finance.opaque NOT NULL,approval_id finance.opaque NOT NULL REFERENCES ops.publication_approval(id),
 binding jsonb NOT NULL,source jsonb NOT NULL,image jsonb NOT NULL,database_oid oid NOT NULL,
 audited_xid xid8 NOT NULL DEFAULT pg_current_xact_id()
);
CREATE TABLE ops.publication_sessions(
 id finance.opaque PRIMARY KEY,publication_id finance.opaque NOT NULL REFERENCES ops.staging_publication(id),
 config_digest finance.opaque NOT NULL,expires_at timestamptz NOT NULL,
 UNIQUE(publication_id,config_digest)
);
-- Root schema/functions/grants stay invariant when trusted enrollment creates partitions.
CREATE FUNCTION ops.publication_inventory() RETURNS jsonb LANGUAGE sql STABLE
SET search_path=pg_catalog,ops,finance,pg_temp AS $$
 SELECT jsonb_build_object(
 'schemas',(SELECT jsonb_agg(jsonb_build_array(nspname,nspowner,nspacl::text) ORDER BY nspname) FROM pg_namespace
 WHERE nspname NOT LIKE 'pg_%' AND nspname<>'information_schema'),
 'relations',(SELECT jsonb_agg(jsonb_build_array(n.nspname,c.relname,c.relkind,c.relowner,c.relacl::text,
 (SELECT jsonb_agg(jsonb_build_array(a.attname,a.atttypid,a.attnotnull,a.attacl::text) ORDER BY a.attnum) FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped),
 (SELECT jsonb_agg(pg_get_constraintdef(x.oid) ORDER BY x.conname) FROM pg_constraint x WHERE x.conrelid=c.oid AND x.conparentid=0)) ORDER BY n.nspname,c.relname)
 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('finance','ops','public') AND NOT c.relispartition AND c.relkind IN ('r','p','v','m','f','S')),
 'defaults',(SELECT jsonb_agg(jsonb_build_array(d.defaclrole,d.defaclnamespace,d.defaclobjtype,d.defaclacl::text)
 ORDER BY d.defaclrole,d.defaclnamespace,d.defaclobjtype) FROM pg_default_acl d WHERE d.defaclnamespace=0
 OR d.defaclnamespace IN (SELECT oid FROM pg_namespace WHERE nspname IN ('finance','ops','public'))),
 'functions',(SELECT jsonb_agg(jsonb_build_array(n.nspname,p.oid::regprocedure::text,p.proowner,p.proacl::text,pg_get_functiondef(p.oid)) ORDER BY p.oid::regprocedure::text)
 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN ('finance','ops')),
 'triggers',(SELECT jsonb_agg(pg_get_triggerdef(t.oid) ORDER BY t.tgname,t.tgrelid) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
 JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('finance','ops') AND NOT c.relispartition AND NOT t.tgisinternal))
$$;
-- Check every SET-reachable role, including NOLOGIN and non-inherited membership.
-- PostgreSQL SET reachability follows the complete transitive set_option graph.
CREATE FUNCTION ops.role_isolated(who name,allowed regprocedure[]) RETURNS boolean LANGUAGE sql STABLE
SET search_path=pg_catalog,finance,ops,pg_temp AS $$
 SELECT EXISTS(SELECT FROM pg_roles WHERE rolname=who)
 AND NOT EXISTS(SELECT FROM pg_roles r WHERE (r.rolname=who OR pg_has_role(who,r.oid,'SET')) AND (
 r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls
 OR EXISTS(SELECT FROM pg_roles d WHERE d.rolname IN
 ('pg_write_server_files','pg_execute_server_program','pg_read_server_files','pg_signal_backend','pg_checkpoint')
 AND pg_has_role(r.oid,d.oid,'USAGE'))
 OR EXISTS(SELECT FROM pg_auth_members m WHERE m.admin_option AND (m.member=r.oid OR pg_has_role(r.oid,m.member,'USAGE')))
 OR EXISTS(SELECT FROM pg_database d WHERE d.datname=current_database() AND
 (has_database_privilege(r.oid,d.oid,'CREATE,TEMP') OR pg_has_role(r.oid,d.datdba,'USAGE')))
 OR EXISTS(SELECT FROM pg_namespace n WHERE n.nspname IN ('finance','ops','public')
 AND (has_schema_privilege(r.oid,n.oid,'CREATE') OR pg_has_role(r.oid,n.nspowner,'USAGE')))
 OR EXISTS(SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('finance','ops','public')
 AND c.relkind IN ('r','p','v','m','f','S') AND (pg_has_role(r.oid,c.relowner,'USAGE') OR
 CASE WHEN c.relkind='S' THEN has_sequence_privilege(r.oid,c.oid,'USAGE,UPDATE') ELSE
 has_table_privilege(r.oid,c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
 OR has_any_column_privilege(r.oid,c.oid,'INSERT,UPDATE,REFERENCES') END))
 OR EXISTS(SELECT FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) x
 WHERE (d.defaclnamespace=0 OR d.defaclnamespace IN (SELECT oid FROM pg_namespace WHERE nspname IN ('finance','ops','public')))
 AND (x.grantee=0 OR pg_has_role(r.oid,x.grantee,'USAGE')) AND x.privilege_type<>'SELECT' AND x.grantee<>d.defaclrole
 AND d.defaclobjtype IN ('r','S','f'))
 OR EXISTS(SELECT FROM pg_parameter_acl p CROSS JOIN LATERAL aclexplode(p.paracl) x
 WHERE x.grantee=0 OR pg_has_role(r.oid,x.grantee,'USAGE'))
 OR EXISTS(SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN ('finance','ops','public')
 AND (pg_has_role(r.oid,p.proowner,'USAGE') OR (has_function_privilege(r.oid,p.oid,'EXECUTE') AND (p.oid=ANY(allowed)) IS NOT TRUE)))))
$$;
-- Reader membership alone is insufficient: all usable roles must retain read-only authority.
CREATE FUNCTION ops.reader_isolated(who name) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,finance,ops,pg_temp AS $$
 SELECT pg_has_role(who,'p2_staging_reader','MEMBER')
 AND NOT(pg_has_role(who,'p1_runtime','MEMBER') OR pg_has_role(who,'p1_owner','MEMBER') OR pg_has_role(who,'p1_enroller','MEMBER') OR pg_has_role(who,'p2_staging_publisher','MEMBER'))
 AND ops.role_isolated(who,ARRAY['finance.api_guard(text)'::regprocedure,'finance.audit_projection(text)'::regprocedure,
 'finance.validate_replay(text,finance.opaque)'::regprocedure,'finance.credit_replay(text,finance.opaque)'::regprocedure,
 to_regprocedure('ops.reader_isolated(name)'),to_regprocedure('ops.writers_isolated()')])
$$;
-- Resolve signatures at execution, after the complete target-only schema has been installed.
CREATE FUNCTION ops.publisher_isolated(who name) RETURNS boolean LANGUAGE sql STABLE
SET search_path=pg_catalog,finance,ops,pg_temp AS $$
 SELECT ops.role_isolated(who,ARRAY[to_regprocedure('ops.publication_preflight(boolean)'),
 to_regprocedure('ops.initialize_empty(finance.opaque,finance.opaque)'),
 to_regprocedure('ops.renew_staging_session(finance.opaque,finance.opaque,jsonb,finance.opaque)'),
 to_regprocedure('ops.publication_outcome(finance.opaque,finance.opaque)')])
$$;
-- The same global writer gate is used before publication and by live readiness.
-- Trusted administrators remain an explicit owner/account acceptance boundary.
CREATE FUNCTION ops.writers_isolated() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,finance,ops,pg_temp AS $$
 SELECT COALESCE((SELECT ops.reader_isolated(a.runtime_login) AND ops.publisher_isolated(a.publisher)
 AND NOT EXISTS(SELECT FROM pg_roles r WHERE r.rolcanlogin AND r.rolname<>a.publisher AND r.rolname<>a.runtime_login
 AND r.rolname<>ALL(a.trusted_administrators) AND NOT ops.role_isolated(r.rolname,ARRAY[]::regprocedure[]))
 FROM ops.publication_approval a WHERE singleton),false)
$$;
-- Serialize every owner operation and exclude active/unknown writers without terminating clients.
CREATE FUNCTION ops.publication_admit() RETURNS ops.publication_approval LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,finance,ops,pg_temp AS $$
DECLARE a ops.publication_approval;
BEGIN
 IF current_setting('transaction_isolation')<>'serializable' THEN RAISE EXCEPTION 'serializable-required';END IF;
 PERFORM pg_advisory_xact_lock(702109,1);
 SELECT * INTO STRICT a FROM ops.publication_approval WHERE singleton FOR UPDATE NOWAIT;
 IF session_user<>a.publisher OR NOT pg_has_role(session_user,'p2_staging_publisher','MEMBER') OR
 EXISTS(SELECT FROM pg_roles WHERE rolname=session_user AND (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)) OR
 pg_has_role(session_user,'p1_owner','MEMBER') OR pg_has_role(session_user,'p1_enroller','MEMBER') OR pg_has_role(session_user,'p1_runtime','MEMBER') OR
 current_database() !~ '^p2_staging_[a-z0-9_]+$' OR a.database_oid<>(SELECT oid FROM pg_database WHERE datname=current_database())
 OR a.approved_by<>ALL(a.trusted_administrators) OR NOT ops.reader_isolated(a.runtime_login) OR NOT ops.publisher_isolated(session_user)
 OR a.source_evidence->>'kind' IS DISTINCT FROM 'verified-empty-owned-staging/v1'
 OR a.source_evidence->>'upstream' IS DISTINCT FROM 'verified-empty'
 OR jsonb_typeof(a.source_evidence->'creationEvidence') IS DISTINCT FROM 'object'
 OR a.source_evidence->'creationEvidence'='{}'::jsonb
 OR jsonb_typeof(a.source_evidence->'writerExclusion') IS DISTINCT FROM 'object'
 OR a.source_evidence->'writerExclusion'='{}'::jsonb
 THEN RAISE EXCEPTION 'publication-authority-unavailable';END IF;
 IF EXISTS(SELECT FROM pg_stat_activity WHERE datid=a.database_oid AND pid<>pg_backend_pid())
 THEN RAISE EXCEPTION 'publication-writer-window-unavailable';END IF;
 IF NOT ops.writers_isolated() THEN RAISE EXCEPTION 'publication-unknown-writer';END IF;
 IF a.schema_inventory IS DISTINCT FROM ops.publication_inventory() THEN RAISE EXCEPTION 'publication-schema-mismatch';END IF;
 RETURN a;
END$$;
-- Bind a newly approved config to real owner-controlled deployment rows.
CREATE FUNCTION ops.publication_binding(c jsonb,active boolean DEFAULT true) RETURNS void LANGUAGE plpgsql
SET search_path=pg_catalog,finance,ops,pg_temp AS $$
DECLARE d ops.staging_deployment;f finance.deployment;
BEGIN
 SELECT * INTO STRICT d FROM ops.staging_deployment WHERE singleton;
 SELECT * INTO STRICT f FROM finance.deployment WHERE singleton;
 IF c->>'mode'<>'isolated-staging' OR c->>'lifecycle'<>'on-demand' OR c->'invokerExceptionApproved'<>'true'::jsonb
 OR c->>'database'<>current_database() OR c->>'projectId'<>d.project_id OR d.firebase_project_id<>d.project_id
 OR c->>'sqlInstance'<>d.sql_instance OR c->>'runtimeServiceAccount'<>d.runtime_identity
 OR c->>'deploymentIdentity'<>d.deployment_identity OR c->>'schemaDigest'<>d.schema_digest OR c->>'image'<>d.image
 OR f.identity<>d.deployment_identity OR f.project_id<>'demo-nospace-wallet' OR f.environment<>'test' OR f.mode<>'diagnostic'
 OR f.schema_version<>1 OR NOT EXISTS(SELECT FROM finance.lifecycle_schema WHERE version=2)
 OR jsonb_typeof(c->'syntheticUids')<>'array' OR jsonb_array_length(c->'syntheticUids') NOT BETWEEN 1 AND 20
 OR (SELECT count(DISTINCT value) FROM jsonb_array_elements_text(c->'syntheticUids'))<>jsonb_array_length(c->'syntheticUids')
 OR (active AND ((c->>'sessionExpiresAt')::timestamptz<=clock_timestamp() OR (c->>'sessionExpiresAt')::timestamptz>clock_timestamp()+interval '12 hours'))
 THEN RAISE EXCEPTION 'publication-binding-mismatch';END IF;
END$$;
-- Empty initialization remains an empty-history fixture throughout its read-only lifetime.
CREATE FUNCTION ops.publication_zero_history() RETURNS void LANGUAGE plpgsql
SET search_path=pg_catalog,finance,ops,pg_temp AS $$
DECLARE r record;occupied boolean;
BEGIN
 IF EXISTS(SELECT FROM finance.accounts WHERE balance<>0 OR wallet_version<>0 OR entitlement_version<>0 OR revision<>0)
 THEN RAISE EXCEPTION 'publication-audit-invalid';END IF;
 FOR r IN SELECT c.oid::regclass rel FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='finance'
 AND c.relkind IN ('r','p') AND NOT c.relispartition AND c.relname NOT IN ('deployment','lifecycle_schema','accounts','catalogs','catalog_head','migration_stage') LOOP
  EXECUTE format('SELECT EXISTS(SELECT FROM %s)',r.rel) INTO occupied;
  IF occupied THEN RAISE EXCEPTION 'publication-history-not-empty';END IF;
 END LOOP;
END$$;
-- A small real source proof: every financial relation must be empty before initialization.
CREATE FUNCTION ops.publication_empty() RETURNS void LANGUAGE plpgsql
SET search_path=pg_catalog,finance,ops,pg_temp AS $$
DECLARE r record;occupied boolean;
BEGIN
 IF EXISTS(SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='finance' AND c.relispartition)
 THEN RAISE EXCEPTION 'publication-target-not-pristine';END IF;
 FOR r IN SELECT c.oid::regclass rel FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname='finance' AND c.relkind IN ('r','p') AND c.relname NOT IN ('deployment','lifecycle_schema') ORDER BY c.oid LOOP
  EXECUTE format('LOCK TABLE %s IN ACCESS EXCLUSIVE MODE NOWAIT',r.rel);
  EXECUTE format('SELECT EXISTS(SELECT FROM %s)',r.rel) INTO occupied;
  IF occupied THEN RAISE EXCEPTION 'publication-target-not-empty';END IF;
 END LOOP;
 IF EXISTS(SELECT FROM ops.staging_publication) OR EXISTS(SELECT FROM ops.publication_sessions) THEN RAISE EXCEPTION 'publication-target-not-empty';END IF;
END$$;
-- Only approved empty initialization can materialize these rows; no caller image or published flag.
CREATE FUNCTION ops.initialize_empty(i finance.opaque,t finance.opaque) RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,finance,ops,pg_temp AS $$
DECLARE a ops.publication_approval;u text;im jsonb;s jsonb;sd finance.opaque;
BEGIN
 a:=ops.publication_admit();PERFORM ops.publication_binding(a.config);PERFORM ops.publication_empty();
 IF NOT finance.valid_catalog(a.catalog) OR a.catalog->>'version' IS NULL THEN RAISE EXCEPTION 'publication-catalog-invalid';END IF;
 PERFORM finance.publish_catalog(a.catalog);
 FOR u IN SELECT value FROM jsonb_array_elements_text(a.config->'syntheticUids') LOOP
  PERFORM finance.enroll(u,encode(sha256(convert_to(i||':'||u,'UTF8')),'hex')::finance.opaque);
  UPDATE finance.accounts SET frozen=true WHERE uid=u;
 END LOOP;
 im:=jsonb_build_object('accounts',(SELECT jsonb_agg(to_jsonb(x) ORDER BY uid) FROM finance.accounts x),
 'catalogs',(SELECT jsonb_agg(to_jsonb(x) ORDER BY version) FROM finance.catalogs x),
 'catalog_head',(SELECT jsonb_agg(to_jsonb(x)) FROM finance.catalog_head x));
 s:=jsonb_build_object('format','nospace.staging-empty-init/v1','approval',a.id,'evidence',a.source_evidence,
 'target',a.config->>'deploymentIdentity','databaseOid',a.database_oid,'uidSet',a.config->'syntheticUids','emptyVerified',true);
 sd:=encode(sha256(convert_to(s::text,'UTF8')),'hex')::finance.opaque;
 INSERT INTO finance.migration_stage VALUES(i,t,(a.config->>'deploymentIdentity')::finance.opaque,sd,s,im,'staged');
 FOR u IN SELECT uid FROM finance.accounts LOOP PERFORM finance.audit_all(u); END LOOP;
 PERFORM ops.publication_zero_history();
 IF NOT ops.writers_isolated() THEN RAISE EXCEPTION 'publication-unknown-writer';END IF;
 UPDATE finance.accounts SET frozen=false;
 UPDATE finance.migration_stage SET state='published' WHERE id=i AND token=t;
 INSERT INTO ops.staging_publication(singleton,id,token,approval_id,binding,source,image,database_oid)
 VALUES(true,i,t,a.id,a.config-'sessionExpiresAt',s,im,a.database_oid);
 INSERT INTO ops.publication_sessions VALUES(i,i,a.config_digest,(a.config->>'sessionExpiresAt')::timestamptz);
 RETURN 'published';
END$$;
-- Source/data checks are re-run on renewal. Never recreate an account or rewrite publication history.
CREATE FUNCTION ops.renew_staging_session(i finance.opaque,t finance.opaque,c jsonb,cd finance.opaque) RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,finance,ops,pg_temp AS $$
DECLARE a ops.publication_approval;p ops.staging_publication;u text;
BEGIN
 a:=ops.publication_admit();SELECT * INTO STRICT p FROM ops.staging_publication WHERE token=t;
 PERFORM ops.publication_binding(c);
 IF p.binding IS DISTINCT FROM c-'sessionExpiresAt' OR p.database_oid<>a.database_oid OR
 NOT EXISTS(SELECT FROM finance.migration_stage m WHERE m.id=p.id AND m.token=p.token AND m.state='published' AND m.source=p.source AND m.image=p.image)
 THEN RAISE EXCEPTION 'publication-provenance-mismatch';END IF;
 FOR u IN SELECT value FROM jsonb_array_elements_text(c->'syntheticUids') LOOP PERFORM finance.api_guard(u);PERFORM finance.audit_all(u);END LOOP;
 PERFORM ops.publication_zero_history();
 IF (SELECT count(*) FROM finance.accounts)<>jsonb_array_length(c->'syntheticUids') THEN RAISE EXCEPTION 'publication-account-set-mismatch';END IF;
 INSERT INTO ops.publication_sessions VALUES(i,p.id,cd,(c->>'sessionExpiresAt')::timestamptz);
 UPDATE ops.staging_deployment SET config_digest=cd WHERE singleton;
 RETURN 'renewed';
END$$;
-- Read-only exact outcome lookup. Receipt absence is UNKNOWN, never permission to repeat initialization.
CREATE FUNCTION ops.publication_outcome(i finance.opaque,t finance.opaque) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,finance,ops,pg_temp AS $$
DECLARE a ops.publication_approval;r jsonb;
BEGIN
 SELECT * INTO STRICT a FROM ops.publication_approval WHERE singleton;
 IF current_setting('transaction_read_only')<>'on' OR session_user<>a.publisher
 OR NOT pg_has_role(session_user,'p2_staging_publisher','MEMBER') OR NOT ops.publisher_isolated(session_user)
 OR a.approved_by<>ALL(a.trusted_administrators) THEN RAISE EXCEPTION 'publication-issuer-mismatch';END IF;
 PERFORM ops.publication_binding(a.config,false);
 SELECT jsonb_build_object('id',i,'publicationId',p.id,'binding',p.binding,'state',m.state,'databaseOid',p.database_oid,'sessionConfigDigest',s.config_digest) INTO r
 FROM ops.staging_publication p JOIN finance.migration_stage m ON m.id=p.id
 JOIN ops.publication_sessions s ON s.publication_id=p.id AND s.id=i
 WHERE p.token=t AND m.token=t AND m.source=p.source AND m.image=p.image AND m.state='published'
 AND p.approval_id=a.id AND p.source->'evidence'=a.source_evidence
 AND p.binding=a.config-'sessionExpiresAt' AND m.target_identity=(a.config->>'deploymentIdentity')::finance.opaque
 AND p.database_oid=(SELECT oid FROM pg_database WHERE datname=current_database());
 RETURN r;
END$$;
-- Preflight output never grants SQL authority; publication independently rechecks every predicate.
CREATE FUNCTION ops.publication_preflight(renewal boolean DEFAULT false) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,finance,ops,pg_temp AS $$
DECLARE a ops.publication_approval;
BEGIN a:=ops.publication_admit();PERFORM ops.publication_binding(a.config,NOT renewal);
 RETURN jsonb_build_object('approval',a.id,'config',a.config,'configDigest',a.config_digest,'publisher',a.publisher,'databaseOid',a.database_oid::bigint);
END$$;
CREATE VIEW ops.runtime_publication WITH(security_barrier=true) AS
SELECT p.id publication_id,p.binding,p.database_oid,
 (ops.writers_isolated() AND m.state='published' AND m.source=p.source AND m.image=p.image AND m.token=p.token
 AND m.target_identity=d.deployment_identity AND a.id=p.approval_id
 AND p.database_oid=(SELECT oid FROM pg_database WHERE datname=current_database()) AND p.binding=a.config-'sessionExpiresAt'
 AND p.source->'evidence'=a.source_evidence
 AND EXISTS(SELECT FROM ops.publication_sessions s WHERE s.publication_id=p.id AND s.config_digest=d.config_digest AND s.expires_at>clock_timestamp())) publication_valid
FROM ops.staging_publication p JOIN finance.migration_stage m ON m.id=p.id
CROSS JOIN ops.staging_deployment d JOIN ops.publication_approval a ON a.singleton;
REVOKE ALL ON ALL TABLES IN SCHEMA ops FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ops FROM PUBLIC;
GRANT USAGE ON SCHEMA ops,finance TO p2_staging_reader,p2_staging_publisher;
GRANT SELECT ON ALL TABLES IN SCHEMA finance TO p2_staging_reader;
REVOKE SELECT ON finance.migration_stage FROM p2_staging_reader;
GRANT SELECT ON ops.staging_deployment,ops.runtime_publication TO p2_staging_reader;
GRANT EXECUTE ON FUNCTION finance.api_guard(text),finance.audit_projection(text),finance.validate_replay(text,finance.opaque),finance.credit_replay(text,finance.opaque),ops.reader_isolated(name),ops.writers_isolated() TO p2_staging_reader;
GRANT EXECUTE ON FUNCTION ops.publication_preflight(boolean),ops.initialize_empty(finance.opaque,finance.opaque),
 ops.renew_staging_session(finance.opaque,finance.opaque,jsonb,finance.opaque),ops.publication_outcome(finance.opaque,finance.opaque) TO p2_staging_publisher;
COMMIT;
