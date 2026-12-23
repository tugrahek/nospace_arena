-- Narrow LOCAL executor only. Existing finance.enroll and SQL001-009 stay immutable.
BEGIN;
DO $$BEGIN
 IF current_database() !~ '^p2_staging_c3local_[a-f0-9]+$' OR inet_server_addr() <> inet '127.0.0.1'
 OR to_regclass('identity_local.owners') IS NULL THEN RAISE EXCEPTION 'isolated-local-target-required'; END IF;
END$$;
GRANT EXECUTE ON FUNCTION finance.enroll(text,finance.opaque) TO p3_identity_executor_owner;
SET LOCAL ROLE p3_identity_owner;
CREATE FUNCTION identity_local.enroll_prepared(u text,q finance.opaque) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,identity_local,finance,pg_temp AS $$
DECLARE o jsonb; r identity_local.requests; x identity_local.executions; result text;
BEGIN
 PERFORM identity_local.assert_target();PERFORM 1 FROM identity_local.owners WHERE uid=u FOR UPDATE;
 o:=identity_local.read_ownership(u);SELECT * INTO r FROM identity_local.requests WHERE uid=u AND request_id=q;
 IF NOT FOUND THEN RAISE EXCEPTION 'ownership-unverified'; END IF;
 IF (r.game_account_id::text,r.ownership_revision::text,r.enrollment_id::text)
 IS DISTINCT FROM (o->>'gameAccountId',o->>'ownershipRevision',o->>'enrollmentId')
 THEN RAISE EXCEPTION 'identity-conflict'; END IF;
 SELECT * INTO x FROM identity_local.executions WHERE uid=u AND request_id=q;
 IF FOUND THEN result:=x.outcome;
 ELSE
  IF o->>'financialState'='eligible_new' THEN
   IF r.reason<>'purchase_preparation' THEN RAISE EXCEPTION 'ownership-unverified'; END IF;
   PERFORM finance.enroll(u,r.enrollment_id);
   UPDATE identity_local.owners SET ever_enrolled=true WHERE uid=u;result:='enrolled';
  ELSE result:='already_enrolled'; END IF;
  INSERT INTO identity_local.executions(uid,request_id,outcome) VALUES(u,q,result);
 END IF;
 RETURN jsonb_build_object('uid',u,'requestId',q,'gameAccountId',r.game_account_id,
 'enrollmentId',r.enrollment_id,'ownershipRevision',r.ownership_revision,'outcome',result);
END $$;
-- Inspect every SET-reachable role, column/default grants, functions and parameter privileges.
CREATE FUNCTION identity_local.role_safe(who name,allowed regprocedure[]) RETURNS boolean LANGUAGE sql STABLE
SET search_path=pg_catalog,pg_temp AS $$
 SELECT NOT EXISTS(SELECT FROM pg_roles r WHERE (r.rolname=who OR pg_has_role(who,r.oid,'SET')) AND (
 r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls
 OR EXISTS(SELECT FROM pg_roles d WHERE d.rolname IN
 ('pg_write_server_files','pg_execute_server_program','pg_read_server_files','pg_signal_backend','pg_checkpoint',
 'p1_owner','p1_runtime','p1_enroller','p3_identity_owner','p3_identity_executor_owner','p3_identity_registrar') AND pg_has_role(r.oid,d.oid,'MEMBER'))
 OR EXISTS(SELECT FROM pg_auth_members m WHERE m.admin_option AND (m.member=r.oid OR pg_has_role(r.oid,m.member,'USAGE')))
 OR EXISTS(SELECT FROM pg_database d WHERE d.datname=current_database() AND
 (has_database_privilege(r.oid,d.oid,'CREATE,TEMP') OR pg_has_role(r.oid,d.datdba,'USAGE')))
 OR EXISTS(SELECT FROM pg_namespace n WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema'
 AND (has_schema_privilege(r.oid,n.oid,'CREATE') OR pg_has_role(r.oid,n.nspowner,'USAGE')))
 OR EXISTS(SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname !~ '^pg_'
 AND n.nspname<>'information_schema' AND c.relkind IN ('r','p','v','m','f','S') AND
 (pg_has_role(r.oid,c.relowner,'USAGE') OR CASE WHEN c.relkind='S' THEN has_sequence_privilege(r.oid,c.oid,'SELECT,USAGE,UPDATE') ELSE
 has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
 OR has_any_column_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,REFERENCES') END))
 OR EXISTS(SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname !~ '^pg_'
 AND n.nspname<>'information_schema' AND has_function_privilege(r.oid,p.oid,'EXECUTE') AND (p.oid=ANY(allowed)) IS NOT TRUE)
 OR EXISTS(SELECT FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) x
 WHERE (x.grantee=0 OR pg_has_role(r.oid,x.grantee,'USAGE')) AND x.privilege_type<>'SELECT'
 AND x.grantee<>d.defaclrole AND d.defaclobjtype IN ('r','S','f'))
 OR EXISTS(SELECT FROM pg_parameter_acl p CROSS JOIN LATERAL aclexplode(p.paracl) x
 WHERE x.grantee=0 OR pg_has_role(r.oid,x.grantee,'USAGE'))))
$$;
CREATE FUNCTION identity_local.session_guard(expected finance.opaque,purpose text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,identity_local,pg_temp AS $$
DECLARE allowed regprocedure[]; member name;
BEGIN
 PERFORM identity_local.assert_target();
 IF NOT EXISTS(SELECT FROM identity_local.deployment WHERE identity=expected) THEN RETURN false; END IF;
 IF purpose='journal' THEN member:='p3_identity_journal';allowed:=ARRAY[
 'identity_local.read_ownership(text)'::regprocedure,'identity_local.read_request(text,finance.opaque)'::regprocedure,
 'identity_local.create_request(text,finance.opaque,text,finance.opaque,finance.opaque,finance.opaque)'::regprocedure];
 ELSIF purpose='enroller' THEN member:='p3_identity_enroller';allowed:=ARRAY['identity_local.enroll_prepared(text,finance.opaque)'::regprocedure];
 ELSE RETURN false; END IF;
 RETURN pg_has_role(session_user,member,'MEMBER') AND identity_local.role_safe(session_user,
 allowed||ARRAY['identity_local.session_guard(finance.opaque,text)'::regprocedure]);
END $$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA identity_local FROM PUBLIC;
RESET ROLE;
ALTER FUNCTION identity_local.enroll_prepared(text,finance.opaque) OWNER TO p3_identity_executor_owner;
GRANT EXECUTE ON FUNCTION identity_local.enroll_prepared(text,finance.opaque) TO p3_identity_enroller;
GRANT EXECUTE ON FUNCTION identity_local.session_guard(finance.opaque,text) TO p3_identity_journal,p3_identity_enroller;
COMMIT;
