-- LOCAL FIXTURE ONLY. Not a provider migration or production publication authority.
-- Apply only after ownedCluster descriptor + nonce + actual data_directory verification.
DO $$ BEGIN
 PERFORM identity_local.assert_target();
 IF current_database() !~ '^p2_staging_c3local_[a-f0-9]+$' THEN RAISE EXCEPTION 'local-only'; END IF;
END $$;
CREATE ROLE p4_ads_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
CREATE ROLE p4_ads_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
CREATE SCHEMA remove_ads AUTHORIZATION p4_ads_owner;
GRANT USAGE ON SCHEMA identity_local TO p4_ads_owner;
GRANT EXECUTE ON FUNCTION identity_local.read_ownership(text) TO p4_ads_owner;
GRANT SELECT(uid) ON identity_local.owners TO p4_ads_owner;
-- Row locking also requires UPDATE on at least one column; no mutation function is granted.
GRANT UPDATE(uid) ON identity_local.owners TO p4_ads_owner;
SET ROLE p4_ads_owner;
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
CREATE TABLE remove_ads.accounts(uid text PRIMARY KEY,binding text NOT NULL UNIQUE,
 version bigint NOT NULL DEFAULT 0 CHECK(version BETWEEN 0 AND 9007199254740991),
 checkpoint bigint NOT NULL DEFAULT 0 CHECK(checkpoint>=0));
CREATE TABLE remove_ads.intents(id text PRIMARY KEY CHECK(id ~ '^[a-f0-9]{64}$'),
 uid text NOT NULL REFERENCES remove_ads.accounts(uid),created bigint NOT NULL,expires bigint NOT NULL,
 purchase text UNIQUE,CHECK(expires>created));
CREATE TABLE remove_ads.sources(id text PRIMARY KEY CHECK(id ~ '^[a-f0-9]{64}$'),
 uid text NOT NULL REFERENCES remove_ads.accounts(uid),intent text NOT NULL UNIQUE REFERENCES remove_ads.intents(id),
 envelope jsonb NOT NULL,active boolean NOT NULL DEFAULT true,completed bigint NOT NULL,deadline bigint NOT NULL,
 acknowledgement text NOT NULL CHECK(acknowledgement IN ('pending','done','review')),
 epoch bigint NOT NULL DEFAULT 0,attempts integer NOT NULL DEFAULT 0,next_attempt bigint NOT NULL DEFAULT 0,
 lease_until bigint NOT NULL DEFAULT 0,CHECK(deadline>completed));
CREATE TABLE remove_ads.events(seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 source text NOT NULL REFERENCES remove_ads.sources(id),kind text NOT NULL CHECK(kind IN ('granted','revoked','acknowledged')),
 at timestamptz NOT NULL DEFAULT clock_timestamp(),UNIQUE(source,kind));

CREATE FUNCTION remove_ads.owner_guard(o jsonb,marker text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,remove_ads,identity_local,pg_temp AS $$
DECLARE actual jsonb;
BEGIN
 IF NOT EXISTS(SELECT FROM identity_local.deployment WHERE identity=marker) THEN RAISE EXCEPTION 'owner'; END IF;
 PERFORM uid FROM identity_local.owners WHERE uid=o->>'uid' FOR SHARE;
 actual:=identity_local.read_ownership(o->>'uid');
 IF (actual->>'uid',actual->>'gameAccountId',actual->>'enrollmentId',actual->>'ownershipRevision',actual->>'financialState')
 IS DISTINCT FROM (o->>'uid',o->>'gameAccountId',o->>'enrollmentId',o->>'ownershipRevision','enrolled')
 THEN RAISE EXCEPTION 'owner'; END IF;
END $$;
CREATE FUNCTION remove_ads.snapshot(u text) RETURNS jsonb LANGUAGE sql STABLE
 SET search_path=pg_catalog,remove_ads,pg_temp AS $$
 SELECT jsonb_build_object('uid',u,'version',coalesce((SELECT version FROM remove_ads.accounts WHERE uid=u),0),
 'status',CASE WHEN EXISTS(SELECT FROM remove_ads.sources WHERE uid=u AND active) THEN 'active'
 WHEN EXISTS(SELECT FROM remove_ads.sources WHERE uid=u) THEN 'revoked' ELSE 'unknown' END)
$$;
CREATE FUNCTION remove_ads.issue(u text,a jsonb) RETURNS jsonb LANGUAGE plpgsql
 SET search_path=pg_catalog,remove_ads,pg_temp AS $$
DECLARE t bigint:=floor(extract(epoch FROM clock_timestamp())*1000); i remove_ads.intents;
BEGIN
 IF a->>'id' !~ '^[a-f0-9]{64}$' OR a->>'binding' !~ '^[a-f0-9]{64}$' THEN RAISE EXCEPTION 'request'; END IF;
 INSERT INTO remove_ads.accounts(uid,binding) VALUES(u,a->>'binding') ON CONFLICT(uid) DO NOTHING;
 IF EXISTS(SELECT FROM remove_ads.sources WHERE uid=u AND active) THEN RAISE EXCEPTION 'owned'; END IF;
 INSERT INTO remove_ads.intents(id,uid,created,expires) VALUES(a->>'id',u,t,t+900000) RETURNING * INTO i;
 RETURN to_jsonb(i)||jsonb_build_object('binding',(SELECT binding FROM remove_ads.accounts WHERE uid=u));
END $$;
CREATE FUNCTION remove_ads.grant_source(u text,a jsonb) RETURNS jsonb LANGUAGE plpgsql
 SET search_path=pg_catalog,remove_ads,pg_temp AS $$
DECLARE i remove_ads.intents; s remove_ads.sources; t bigint:=floor(extract(epoch FROM clock_timestamp())*1000);
BEGIN
 SELECT * INTO i FROM remove_ads.intents WHERE id=a->>'intent' AND uid=u;
 IF NOT FOUND OR a->>'id' !~ '^[a-f0-9]{64}$' OR a->'envelope' IS NULL THEN RAISE EXCEPTION 'request'; END IF;
 SELECT * INTO s FROM remove_ads.sources WHERE id=a->>'id';
 IF FOUND THEN
  IF s.uid<>u OR s.intent<>i.id THEN RAISE EXCEPTION 'owner'; END IF;
  RETURN remove_ads.snapshot(u);
 END IF;
 IF i.purchase IS NOT NULL OR (a->>'completed')::bigint NOT BETWEEN i.created AND i.expires
 OR (a->>'completed')::bigint>t OR (a->>'deadline')::bigint<>(a->>'completed')::bigint+180000
 OR (NOT (a->>'acknowledged')::boolean AND (a->>'deadline')::bigint<=t)
 THEN RAISE EXCEPTION 'review'; END IF;
 INSERT INTO remove_ads.sources(id,uid,intent,envelope,completed,deadline,acknowledgement)
 VALUES(a->>'id',u,i.id,a->'envelope',(a->>'completed')::bigint,(a->>'deadline')::bigint,
 CASE WHEN (a->>'acknowledged')::boolean THEN 'done' ELSE 'pending' END);
 UPDATE remove_ads.intents SET purchase=a->>'id' WHERE id=i.id;
 UPDATE remove_ads.accounts SET version=version+1 WHERE uid=u;
 INSERT INTO remove_ads.events(source,kind) VALUES(a->>'id','granted');
 RETURN remove_ads.snapshot(u);
END $$;
CREATE FUNCTION remove_ads.revoke_source(u text,id text) RETURNS void LANGUAGE plpgsql
 SET search_path=pg_catalog,remove_ads,pg_temp AS $$
BEGIN
 UPDATE remove_ads.sources s SET active=false,lease_until=0 WHERE s.id=revoke_source.id AND s.uid=u AND s.active;
 IF FOUND THEN
  UPDATE remove_ads.accounts SET version=version+1 WHERE uid=u;
  INSERT INTO remove_ads.events(source,kind) VALUES(id,'revoked') ON CONFLICT DO NOTHING;
 END IF;
END $$;
CREATE FUNCTION remove_ads.work(u text,op text,a jsonb) RETURNS jsonb LANGUAGE plpgsql
 SET search_path=pg_catalog,remove_ads,pg_temp AS $$
DECLARE s remove_ads.sources; t bigint:=floor(extract(epoch FROM clock_timestamp())*1000);
BEGIN
 SELECT * INTO s FROM remove_ads.sources WHERE uid=u AND id=a->>'id' FOR UPDATE;
 IF NOT FOUND THEN RETURN 'null'::jsonb; END IF;
 IF op='claim' THEN
  IF NOT s.active OR s.acknowledgement<>'pending' OR s.next_attempt>t OR s.lease_until>t THEN RETURN 'null'::jsonb; END IF;
  IF s.deadline<=t OR s.attempts>=12 THEN
   UPDATE remove_ads.sources SET acknowledgement='review' WHERE id=s.id; RETURN 'null'::jsonb;
  END IF;
  UPDATE remove_ads.sources SET epoch=epoch+1,attempts=attempts+1,lease_until=t+30000
   WHERE id=s.id RETURNING * INTO s; RETURN to_jsonb(s);
 END IF;
 IF s.epoch<>(a->>'epoch')::bigint OR s.acknowledgement<>'pending' OR NOT s.active OR s.lease_until<=t
 THEN RETURN 'null'::jsonb; END IF;
 IF op='dispatch' THEN RETURN to_jsonb(s); END IF;
 IF op='ack' THEN
  UPDATE remove_ads.sources SET acknowledgement='done',lease_until=0 WHERE id=s.id;
  INSERT INTO remove_ads.events(source,kind) VALUES(s.id,'acknowledged') ON CONFLICT DO NOTHING;
 ELSIF op='retry' THEN
  UPDATE remove_ads.sources SET lease_until=0,next_attempt=t+least(60000,10000*s.attempts) WHERE id=s.id;
 ELSE RAISE EXCEPTION 'request'; END IF;
 RETURN to_jsonb(s);
END $$;
CREATE FUNCTION remove_ads.catchup(u text,a jsonb) RETURNS jsonb LANGUAGE plpgsql
 SET search_path=pg_catalog,remove_ads,pg_temp AS $$
DECLARE id text;
BEGIN
 IF jsonb_typeof(a->'ids')<>'array' OR jsonb_array_length(a->'ids')>1000
 OR (a->>'end')::bigint>floor(extract(epoch FROM clock_timestamp())*1000) THEN RAISE EXCEPTION 'request'; END IF;
 FOR id IN SELECT jsonb_array_elements_text(a->'ids') LOOP
  IF id !~ '^[a-f0-9]{64}$' THEN RAISE EXCEPTION 'request'; END IF;
  PERFORM remove_ads.revoke_source(u,id);
 END LOOP;
 UPDATE remove_ads.accounts SET checkpoint=greatest(checkpoint,(a->>'end')::bigint) WHERE uid=u;
 RETURN remove_ads.snapshot(u);
END $$;
CREATE FUNCTION remove_ads.api(o jsonb,marker text,op text,a jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,remove_ads,identity_local,pg_temp AS $$
DECLARE u text:=o->>'uid'; result jsonb;
BEGIN
 PERFORM remove_ads.owner_guard(o,marker);
 PERFORM uid FROM remove_ads.accounts WHERE uid=u FOR UPDATE;
 CASE op
 WHEN 'issue' THEN RETURN remove_ads.issue(u,a);
 WHEN 'snapshot' THEN RETURN remove_ads.snapshot(u);
 WHEN 'intent' THEN
  SELECT to_jsonb(i)||jsonb_build_object('binding',b.binding) INTO result FROM remove_ads.intents i
  JOIN remove_ads.accounts b USING(uid) WHERE i.uid=u AND i.id=a->>'id'; RETURN result;
 WHEN 'source' THEN SELECT to_jsonb(s) INTO result FROM remove_ads.sources s WHERE uid=u AND id=a->>'id'; RETURN result;
 WHEN 'sources' THEN RETURN coalesce((SELECT jsonb_agg(to_jsonb(s)) FROM remove_ads.sources s WHERE uid=u),'[]'::jsonb);
 WHEN 'grant' THEN RETURN remove_ads.grant_source(u,a);
 WHEN 'revoke' THEN PERFORM remove_ads.revoke_source(u,a->>'id'); RETURN remove_ads.snapshot(u);
 WHEN 'catchup' THEN RETURN remove_ads.catchup(u,a);
 WHEN 'checkpoint' THEN RETURN coalesce((SELECT to_jsonb(checkpoint) FROM remove_ads.accounts WHERE uid=u),'0'::jsonb);
 WHEN 'claim','dispatch','ack','retry' THEN RETURN remove_ads.work(u,op,a);
 ELSE RAISE EXCEPTION 'request'; END CASE;
END $$;
REVOKE ALL ON ALL TABLES IN SCHEMA remove_ads FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA remove_ads FROM PUBLIC;
GRANT USAGE ON SCHEMA remove_ads TO p4_ads_app;
GRANT EXECUTE ON FUNCTION remove_ads.api(jsonb,text,text,jsonb) TO p4_ads_app;
RESET ROLE;
-- Narrow internal reads needed by owner_guard; runtime still has no table rights.
GRANT SELECT(identity) ON identity_local.deployment TO p4_ads_owner;
