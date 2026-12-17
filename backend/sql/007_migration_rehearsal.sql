-- Isolated rehearsal only. Existing financial functions and production authority are unchanged.
SET ROLE p1_owner;
SET search_path=finance,pg_catalog,pg_temp;
CREATE TABLE migration_stage(
 id opaque PRIMARY KEY,token opaque NOT NULL,target_identity opaque NOT NULL,source_digest opaque NOT NULL,
 source jsonb NOT NULL,image jsonb,state text NOT NULL CHECK(state IN('staged','quarantined','published')),
 CHECK((state='quarantined')=(image IS NULL))
);
CREATE FUNCTION migration_target_identity() RETURNS opaque LANGUAGE sql SECURITY DEFINER
SET search_path=pg_catalog,finance,pg_temp AS $$ SELECT identity FROM deployment WHERE mode='diagnostic' $$;
CREATE FUNCTION stage_migration(i opaque,t opaque,target opaque,sd opaque,s jsonb,im jsonb) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE result text;
BEGIN
 IF current_database() !~ '^p1_lifecycle_integration_[a-z0-9_]+$' OR
 NOT EXISTS(SELECT FROM deployment WHERE identity=target AND project_id='demo-nospace-wallet' AND environment='test' AND mode='diagnostic')
 THEN RAISE EXCEPTION 'deployment-mismatch';END IF;
 IF jsonb_typeof(s) IS DISTINCT FROM 'object' OR jsonb_typeof(s->'records') IS DISTINCT FROM 'array'
 OR s->>'digest' IS DISTINCT FROM sd OR s->>'environment' IS DISTINCT FROM 'test'
 OR s->>'projectId' IS DISTINCT FROM 'demo-nospace-wallet' OR s->>'format' IS DISTINCT FROM '1'
 THEN RAISE EXCEPTION 'spending-review-required';END IF;
 IF im IS NOT NULL AND s->'audited' IS DISTINCT FROM 'true'::jsonb THEN RAISE EXCEPTION 'spending-review-required';END IF;
 INSERT INTO migration_stage VALUES(i,t,target,sd,s,im,CASE WHEN im IS NULL THEN 'quarantined' ELSE 'staged' END) ON CONFLICT DO NOTHING;
 SELECT state INTO STRICT result FROM migration_stage WHERE id=i AND token=t AND target_identity=target AND source_digest=sd
 AND source=s AND image IS NOT DISTINCT FROM im;
 RETURN result;
END $$;
CREATE FUNCTION migration_rows(tab text,rows jsonb) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,finance,pg_temp AS $$
BEGIN
 IF tab<>ALL(ARRAY['purchases','sources','ledger','outboxes','commands','receipts','allocations','grant_events','grants','bindings','intents'])
 THEN RAISE EXCEPTION 'spending-review-required';END IF;
 EXECUTE format('INSERT INTO finance.%I SELECT * FROM jsonb_populate_recordset(NULL::finance.%I,$1)',tab,tab) USING rows;
END $$;
CREATE FUNCTION migration_catalogs(im jsonb) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE c jsonb;
BEGIN
 FOR c IN SELECT value FROM jsonb_array_elements(im->'catalogs') LOOP
  IF NOT valid_catalog(c->'data') OR catalog_digest(c->'data')<>c->>'digest' THEN RAISE EXCEPTION 'spending-review-required';END IF;
  INSERT INTO catalogs SELECT * FROM jsonb_populate_record(NULL::catalogs,c) ON CONFLICT DO NOTHING;
  IF NOT EXISTS(SELECT FROM catalogs WHERE version=(c->>'version')::bigint AND data=c->'data' AND digest=c->>'digest')
  THEN RAISE EXCEPTION 'spending-review-required';END IF;
 END LOOP;
 IF EXISTS(SELECT FROM catalog_head WHERE version<>(im->'catalog_head'->0->>'version')::bigint) THEN RAISE EXCEPTION 'spending-review-required';END IF;
 INSERT INTO catalog_head SELECT * FROM jsonb_populate_recordset(NULL::catalog_head,im->'catalog_head') ON CONFLICT DO NOTHING;
END $$;
CREATE FUNCTION publish_migration(i opaque,t opaque,sd opaque) RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE r migration_stage;a jsonb;tab text;
BEGIN
 IF current_setting('transaction_isolation')<>'serializable' THEN RAISE EXCEPTION 'serializable-required';END IF;
 SELECT * INTO STRICT r FROM migration_stage WHERE id=i AND token=t AND source_digest=sd FOR UPDATE NOWAIT;
 IF r.state='quarantined' THEN RAISE EXCEPTION 'spending-review-required';END IF;
 IF r.state='published' THEN RETURN 'published';END IF;
 IF current_database() !~ '^p1_lifecycle_integration_[a-z0-9_]+$' OR
 NOT EXISTS(SELECT FROM deployment WHERE identity=r.target_identity AND mode='diagnostic') THEN RAISE EXCEPTION 'deployment-mismatch';END IF;
 PERFORM migration_catalogs(r.image);
 FOR a IN SELECT value FROM jsonb_array_elements(r.image->'accounts') LOOP
  PERFORM enroll(a->>'uid',(a->>'enrollment')::opaque);
  UPDATE accounts SET frozen=true,status=a->>'status',balance=(a->>'balance')::bigint,wallet_version=(a->>'wallet_version')::bigint,
   entitlement_version=(a->>'entitlement_version')::bigint,revision=(a->>'revision')::bigint WHERE uid=a->>'uid';
 END LOOP;
 FOREACH tab IN ARRAY ARRAY['purchases','sources','ledger','outboxes','commands','receipts','allocations','grant_events','grants','bindings','intents'] LOOP
  PERFORM migration_rows(tab,r.image->tab);
 END LOOP;
 FOR a IN SELECT value FROM jsonb_array_elements(r.image->'accounts') LOOP
  PERFORM audit_all(a->>'uid');
  UPDATE accounts SET frozen=false WHERE uid=a->>'uid';
 END LOOP;
 UPDATE migration_stage SET state='published' WHERE id=i;
 RETURN 'published';
END $$;
CREATE FUNCTION api_guard(u text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE a accounts;
BEGIN
 IF current_setting('transaction_isolation')<>'serializable' THEN RAISE EXCEPTION 'serializable-required';END IF;
 IF current_setting('transaction_read_only')='on' THEN SELECT * INTO STRICT a FROM accounts WHERE uid=u;
 ELSE SELECT * INTO STRICT a FROM accounts WHERE uid=u FOR UPDATE NOWAIT;END IF;
 IF a.frozen OR NOT EXISTS(SELECT FROM migration_stage m CROSS JOIN LATERAL jsonb_array_elements(m.image->'accounts') x
 WHERE m.state='published' AND x->>'uid'=u) OR a.entitlement_version<>(SELECT count(*) FROM grants WHERE uid=u)
 OR EXISTS(SELECT FROM (SELECT version,row_number() OVER(ORDER BY version) n FROM grants WHERE uid=u) g WHERE g.version<>g.n)
 OR EXISTS(SELECT FROM refund_events WHERE uid=u) OR EXISTS(SELECT FROM refund_authorizations WHERE uid=u)
 OR EXISTS(SELECT FROM refund_reviews WHERE uid=u) OR EXISTS(SELECT FROM worker_reviews WHERE uid=u)
 THEN RAISE EXCEPTION 'api-version-incompatible';END IF;
END $$;
REVOKE ALL ON migration_stage FROM PUBLIC,p1_runtime,p1_enroller;
GRANT SELECT ON migration_stage TO p1_enroller;
REVOKE ALL ON FUNCTION stage_migration(opaque,opaque,opaque,opaque,jsonb,jsonb),publish_migration(opaque,opaque,opaque),
 migration_rows(text,jsonb),migration_catalogs(jsonb),api_guard(text),migration_target_identity() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION migration_target_identity() TO p1_enroller;
GRANT EXECUTE ON FUNCTION stage_migration(opaque,opaque,opaque,opaque,jsonb,jsonb),publish_migration(opaque,opaque,opaque) TO p1_enroller;
GRANT EXECUTE ON FUNCTION api_guard(text) TO p1_runtime;
RESET ROLE;
