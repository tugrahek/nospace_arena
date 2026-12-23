-- Forward-only LOCAL fixture extension. Never apply to an existing deployment.
BEGIN;
DO $$BEGIN
 IF current_database() !~ '^p2_staging_c3local_[a-f0-9]+$' OR inet_server_addr() <> inet '127.0.0.1'
 OR (SELECT count(*) FROM finance.deployment WHERE environment='test' AND mode='diagnostic'
     AND project_id='demo-nospace-wallet' AND schema_version=1) <> 1
 OR (SELECT count(*) FROM finance.lifecycle_schema WHERE version=2) <> 1
 OR EXISTS(SELECT FROM finance.accounts) OR EXISTS(SELECT FROM ops.publication_approval)
 THEN RAISE EXCEPTION 'isolated-empty-local-target-required'; END IF;
END$$;
CREATE ROLE p3_identity_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
CREATE ROLE p3_identity_executor_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
CREATE ROLE p3_identity_registrar NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
CREATE ROLE p3_identity_journal NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
CREATE ROLE p3_identity_enroller NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
CREATE SCHEMA identity_local AUTHORIZATION p3_identity_owner;
REVOKE ALL ON SCHEMA identity_local FROM PUBLIC;
GRANT USAGE ON SCHEMA identity_local TO p3_identity_executor_owner,p3_identity_registrar,p3_identity_journal,p3_identity_enroller;
GRANT USAGE ON SCHEMA finance TO p3_identity_owner,p3_identity_executor_owner;
GRANT SELECT ON finance.accounts,finance.deployment TO p3_identity_owner;
ALTER DEFAULT PRIVILEGES FOR ROLE p3_identity_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE p3_identity_executor_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
SET LOCAL ROLE p3_identity_owner;
CREATE TABLE identity_local.deployment(
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),identity finance.opaque NOT NULL,
 database_oid oid NOT NULL,synthetic_only boolean NOT NULL CHECK(synthetic_only)
);
CREATE TABLE identity_local.owners(
 uid text PRIMARY KEY CHECK(length(uid) BETWEEN 1 AND 128 AND uid=btrim(uid) AND uid !~ '[[:cntrl:]/]'
   AND uid NOT IN ('.','..') AND uid !~ '^__.*__$'),
 game_account_id finance.opaque NOT NULL UNIQUE,enrollment_id finance.opaque NOT NULL UNIQUE,
 ownership_revision finance.opaque NOT NULL,evidence_id finance.opaque NOT NULL UNIQUE,
 qualification text NOT NULL CHECK(qualification IN ('new_guest','existing_verified')),
 ever_enrolled boolean NOT NULL,active boolean NOT NULL DEFAULT true,
 UNIQUE(uid,game_account_id,enrollment_id),CHECK(qualification<>'existing_verified' OR ever_enrolled)
);
CREATE TABLE identity_local.requests(
 uid text NOT NULL,request_id finance.opaque NOT NULL,reason text NOT NULL
 CHECK(reason IN ('purchase_preparation','pending_purchase_recovery')),
 game_account_id finance.opaque NOT NULL,ownership_revision finance.opaque NOT NULL,enrollment_id finance.opaque NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),PRIMARY KEY(uid,request_id),
 FOREIGN KEY(uid,game_account_id,enrollment_id) REFERENCES identity_local.owners(uid,game_account_id,enrollment_id)
);
CREATE TABLE identity_local.executions(
 uid text NOT NULL,request_id finance.opaque NOT NULL,outcome text NOT NULL CHECK(outcome IN ('enrolled','already_enrolled')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),PRIMARY KEY(uid,request_id),
 FOREIGN KEY(uid,request_id) REFERENCES identity_local.requests(uid,request_id)
);
CREATE FUNCTION identity_local.assert_target() RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,identity_local,finance,pg_temp AS $$
BEGIN
 IF current_database() !~ '^p2_staging_c3local_[a-f0-9]+$' OR inet_server_addr() <> inet '127.0.0.1'
 OR NOT EXISTS(SELECT FROM identity_local.deployment x JOIN pg_database d ON d.oid=x.database_oid
 JOIN finance.deployment f ON f.identity=x.identity WHERE x.singleton AND x.synthetic_only AND d.datname=current_database()
 AND f.project_id='demo-nospace-wallet' AND f.environment='test' AND f.mode='diagnostic' AND f.schema_version=1)
 THEN RAISE EXCEPTION 'ownership-unverified'; END IF;
END $$;
CREATE FUNCTION identity_local.prevent_rewrite() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,identity_local,pg_temp AS $$
BEGIN
 IF TG_TABLE_NAME<>'owners' OR TG_OP<>'UPDATE' THEN RAISE EXCEPTION 'immutable-identity-record'; END IF;
 IF (NEW.uid,NEW.game_account_id,NEW.enrollment_id,NEW.evidence_id,NEW.qualification)
 IS DISTINCT FROM (OLD.uid,OLD.game_account_id,OLD.enrollment_id,OLD.evidence_id,OLD.qualification)
 OR (OLD.ever_enrolled AND NOT NEW.ever_enrolled) OR (NOT OLD.active AND NEW.active)
 OR (NEW.ownership_revision<>OLD.ownership_revision AND NEW.active)
 THEN RAISE EXCEPTION 'immutable-identity-record'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER owners_immutable BEFORE UPDATE OR DELETE ON identity_local.owners
 FOR EACH ROW EXECUTE FUNCTION identity_local.prevent_rewrite();
CREATE TRIGGER requests_immutable BEFORE UPDATE OR DELETE ON identity_local.requests
 FOR EACH ROW EXECUTE FUNCTION identity_local.prevent_rewrite();
CREATE TRIGGER executions_immutable BEFORE UPDATE OR DELETE ON identity_local.executions
 FOR EACH ROW EXECUTE FUNCTION identity_local.prevent_rewrite();
CREATE FUNCTION identity_local.read_ownership(u text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,identity_local,finance,pg_temp AS $$
DECLARE o identity_local.owners; a finance.accounts; state text;
BEGIN
 PERFORM identity_local.assert_target();SELECT * INTO o FROM identity_local.owners WHERE uid=u;
 IF NOT FOUND OR NOT o.active THEN RAISE EXCEPTION 'ownership-unverified'; END IF;
 SELECT * INTO a FROM finance.accounts WHERE uid=u;
 IF o.ever_enrolled THEN
  IF a.uid IS NULL OR a.enrollment<>o.enrollment_id OR a.frozen OR a.status<>'active'
  THEN RAISE EXCEPTION 'ownership-unverified'; END IF;state:='enrolled';
 ELSE
  IF o.qualification<>'new_guest' OR a.uid IS NOT NULL
  OR EXISTS(SELECT FROM finance.accounts WHERE enrollment=o.enrollment_id)
  THEN RAISE EXCEPTION 'ownership-unverified'; END IF;state:='eligible_new';
 END IF;
 RETURN jsonb_build_object('uid',o.uid,'gameAccountId',o.game_account_id,'enrollmentId',o.enrollment_id,
 'ownershipRevision',o.ownership_revision,'ownership','verified_game_account','financialState',state);
END $$;
-- Only the independent trusted registrar can assert NEW eligibility or verified existing history.
CREATE FUNCTION identity_local.register_ownership(u text,g finance.opaque,e finance.opaque,r finance.opaque,
 proof finance.opaque,q text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,identity_local,finance,pg_temp AS $$
DECLARE o identity_local.owners; enrolled boolean;
BEGIN
 PERFORM identity_local.assert_target();SELECT * INTO o FROM identity_local.owners WHERE uid=u FOR UPDATE;
 IF FOUND THEN
  IF (o.game_account_id,o.enrollment_id,o.ownership_revision,o.evidence_id,o.qualification)
   IS DISTINCT FROM (g,e,r,proof,q) THEN RAISE EXCEPTION 'enrollment-conflict'; END IF;RETURN;
 END IF;
 IF q='new_guest' THEN
  IF EXISTS(SELECT FROM finance.accounts WHERE uid=u OR enrollment=e) THEN RAISE EXCEPTION 'enrollment-conflict'; END IF;
  enrolled:=false;
 ELSIF q='existing_verified' THEN
  IF NOT EXISTS(SELECT FROM finance.accounts WHERE uid=u AND enrollment=e AND NOT frozen AND status='active')
  THEN RAISE EXCEPTION 'ownership-unverified'; END IF;enrolled:=true;
 ELSE RAISE EXCEPTION 'ownership-unverified'; END IF;
 INSERT INTO identity_local.owners VALUES(u,g,e,r,proof,q,enrolled,true);
EXCEPTION WHEN unique_violation THEN RAISE EXCEPTION 'enrollment-conflict';
END $$;
CREATE FUNCTION identity_local.block_ownership(u text,old_revision finance.opaque,new_revision finance.opaque)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,identity_local,pg_temp AS $$
BEGIN
 PERFORM identity_local.assert_target();
 UPDATE identity_local.owners SET active=false,ownership_revision=new_revision
 WHERE uid=u AND active AND ownership_revision=old_revision AND new_revision<>old_revision;
 IF NOT FOUND THEN RAISE EXCEPTION 'identity-conflict'; END IF;
END $$;
CREATE FUNCTION identity_local.read_request(u text,q finance.opaque) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,identity_local,pg_temp AS $$
DECLARE r identity_local.requests;
BEGIN
 PERFORM identity_local.read_ownership(u);SELECT * INTO r FROM identity_local.requests WHERE uid=u AND request_id=q;
 IF NOT FOUND THEN RETURN NULL; END IF;
 RETURN jsonb_build_object('uid',r.uid,'requestId',r.request_id,'reason',r.reason,'gameAccountId',r.game_account_id,
 'ownershipRevision',r.ownership_revision,'enrollmentId',r.enrollment_id);
END $$;
CREATE FUNCTION identity_local.create_request(u text,q finance.opaque,why text,g finance.opaque,r finance.opaque,e finance.opaque)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,identity_local,pg_temp AS $$
DECLARE o jsonb; prior identity_local.requests;
BEGIN
 PERFORM 1 FROM identity_local.owners WHERE uid=u FOR UPDATE;o:=identity_local.read_ownership(u);
 IF (o->>'gameAccountId',o->>'ownershipRevision',o->>'enrollmentId') IS DISTINCT FROM (g::text,r::text,e::text)
 THEN RAISE EXCEPTION 'identity-conflict'; END IF;
 IF why NOT IN ('purchase_preparation','pending_purchase_recovery') OR why IS NULL THEN RAISE EXCEPTION 'invalid-request'; END IF;
 IF why='pending_purchase_recovery' AND o->>'financialState'<>'enrolled' THEN RAISE EXCEPTION 'ownership-unverified'; END IF;
 INSERT INTO identity_local.requests(uid,request_id,reason,game_account_id,ownership_revision,enrollment_id)
 VALUES(u,q,why,g,r,e) ON CONFLICT(uid,request_id) DO NOTHING;
 SELECT * INTO STRICT prior FROM identity_local.requests WHERE uid=u AND request_id=q;
 IF (prior.reason,prior.game_account_id,prior.ownership_revision,prior.enrollment_id) IS DISTINCT FROM (why,g,r,e)
 THEN RAISE EXCEPTION 'enrollment-conflict'; END IF;
END $$;
REVOKE ALL ON ALL TABLES IN SCHEMA identity_local FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA identity_local FROM PUBLIC;
GRANT EXECUTE ON FUNCTION identity_local.register_ownership(text,finance.opaque,finance.opaque,finance.opaque,finance.opaque,text),
 identity_local.block_ownership(text,finance.opaque,finance.opaque) TO p3_identity_registrar;
GRANT EXECUTE ON FUNCTION identity_local.read_ownership(text),identity_local.read_request(text,finance.opaque),
 identity_local.create_request(text,finance.opaque,text,finance.opaque,finance.opaque,finance.opaque) TO p3_identity_journal;
GRANT SELECT ON identity_local.owners,identity_local.requests,identity_local.executions TO p3_identity_executor_owner;
GRANT INSERT ON identity_local.executions TO p3_identity_executor_owner;
GRANT UPDATE(ever_enrolled) ON identity_local.owners TO p3_identity_executor_owner;
GRANT EXECUTE ON FUNCTION identity_local.assert_target(),identity_local.read_ownership(text) TO p3_identity_executor_owner;
RESET ROLE;
COMMIT;
