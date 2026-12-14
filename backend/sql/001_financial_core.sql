-- Diagnostic financial core. No production enrollment or activation path.
DO $$BEGIN CREATE ROLE p1_owner NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END$$;
DO $$BEGIN CREATE ROLE p1_runtime NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END$$;
DO $$BEGIN CREATE ROLE p1_enroller NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END$$;
CREATE SCHEMA finance AUTHORIZATION p1_owner;
REVOKE ALL ON SCHEMA finance FROM PUBLIC;
GRANT USAGE ON SCHEMA finance TO p1_runtime, p1_enroller;
SET ROLE p1_owner;
SET search_path = finance, pg_catalog, pg_temp;
CREATE DOMAIN safe_amount AS bigint CHECK (VALUE BETWEEN -9007199254740991 AND 9007199254740991);
CREATE DOMAIN safe_natural AS safe_amount CHECK (VALUE >= 0);
CREATE DOMAIN opaque AS text CHECK (VALUE ~ '^[0-9a-f]{64}$');
CREATE DOMAIN seconds AS bigint CHECK (VALUE >= -62135596800 AND VALUE < 253402300800);
CREATE DOMAIN nanos AS integer CHECK (VALUE >= 0 AND VALUE < 1000000000);
CREATE TABLE deployment (
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton), identity opaque NOT NULL,
 project_id text NOT NULL CHECK(project_id LIKE 'demo-%'), environment text NOT NULL CHECK(environment='test'),
 mode text NOT NULL CHECK(mode='diagnostic'), schema_version integer NOT NULL CHECK(schema_version=1)
);
CREATE TABLE accounts (
 uid text PRIMARY KEY CHECK(length(uid) BETWEEN 1 AND 128 AND uid=btrim(uid) AND uid !~ '[[:cntrl:]/]' AND uid NOT IN ('.','..') AND uid !~ '^__.*__$'),
 enrollment opaque NOT NULL, frozen boolean NOT NULL DEFAULT false, status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','review_required','closed')),
 revision safe_natural NOT NULL DEFAULT 0, balance safe_amount NOT NULL DEFAULT 0,
 wallet_version safe_natural NOT NULL DEFAULT 0, entitlement_version safe_natural NOT NULL DEFAULT 0
) PARTITION BY LIST(uid);
CREATE TABLE catalogs(version safe_natural PRIMARY KEY CHECK(version>0), data jsonb NOT NULL, digest opaque NOT NULL);
CREATE TABLE catalog_head(singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton), version safe_natural NOT NULL REFERENCES catalogs);
CREATE TABLE commands (
 uid text NOT NULL REFERENCES accounts, kind text NOT NULL CHECK(kind IN ('credit','spend')), id opaque NOT NULL,
 payload jsonb NOT NULL, token opaque NOT NULL, state text NOT NULL CHECK(state IN ('reserved','aborted','complete')),
 audit_xid xid8, audit_revision safe_natural, result jsonb,
 PRIMARY KEY(uid,kind,id), CHECK((state='complete')=(result IS NOT NULL))
) PARTITION BY LIST(uid);
CREATE TABLE purchases (
 id opaque PRIMARY KEY, uid text NOT NULL REFERENCES accounts, package text NOT NULL CHECK(package='com.tugrahek.nospace'),
 environment text NOT NULL CHECK(environment='test'), sku text NOT NULL CHECK(sku IN ('coins_500','coins_1500','coins_4000')),
 quantity integer NOT NULL CHECK(quantity=1), coins safe_natural NOT NULL CHECK(coins=CASE sku WHEN 'coins_500' THEN 500 WHEN 'coins_1500' THEN 1500 ELSE 4000 END),
 catalog_version integer NOT NULL CHECK(catalog_version=1), binding text NOT NULL CHECK(length(binding)>0 AND binding=btrim(binding) AND binding !~ '[[:cntrl:]]'),
 status text NOT NULL CHECK(status IN ('credited','refunded','review_required')),
 verified_sec seconds NOT NULL, verified_nano nanos NOT NULL, UNIQUE(uid,id)
);
CREATE TABLE sources (
 uid text NOT NULL, id opaque NOT NULL, original safe_natural NOT NULL, available safe_natural NOT NULL, allocated safe_natural NOT NULL,
 credit_version safe_natural NOT NULL CHECK(credit_version>0), sec seconds NOT NULL, nano nanos NOT NULL,
 PRIMARY KEY(uid,id), FOREIGN KEY(uid,id) REFERENCES purchases(uid,id), CHECK(original=available+allocated)
) PARTITION BY LIST(uid);
CREATE INDEX sources_fifo ON sources(uid,sec,nano,id COLLATE "C");
CREATE TABLE outboxes (
 uid text NOT NULL, id opaque PRIMARY KEY, state text NOT NULL CHECK(state IN ('pending','consumed','review_required')),
 attempts safe_natural NOT NULL CHECK(attempts<=8), reconciliation_attempts safe_natural NOT NULL CHECK(reconciliation_attempts<=3),
 next_sec seconds NOT NULL, next_nano nanos NOT NULL, deadline_sec seconds NOT NULL, deadline_nano nanos NOT NULL,
 FOREIGN KEY(uid,id) REFERENCES purchases(uid,id)
);
CREATE TABLE ledger (
 uid text NOT NULL REFERENCES accounts, version safe_natural NOT NULL CHECK(version>0), event_id text NOT NULL,
 kind text NOT NULL CHECK(kind IN ('purchase_credit','unlock_debit')), ref opaque NOT NULL,
 delta safe_amount NOT NULL CHECK(delta<>0), balance safe_natural NOT NULL, sec seconds NOT NULL, nano nanos NOT NULL,
 PRIMARY KEY(uid,version), UNIQUE(uid,event_id), UNIQUE(uid,kind,ref),
 CHECK(event_id=kind||'_'||ref), CHECK((kind='purchase_credit')=(delta>0))
) PARTITION BY LIST(uid);
CREATE TABLE receipts (
 uid text NOT NULL REFERENCES accounts, id opaque NOT NULL, request_id opaque NOT NULL, request jsonb NOT NULL,
 outcome text NOT NULL CHECK(outcome IN ('purchased','already-owned','insufficient-balance','catalog-changed')),
 debit safe_natural NOT NULL, price safe_natural, catalog_version safe_natural NOT NULL REFERENCES catalogs,
 catalog_digest opaque NOT NULL, balance safe_natural NOT NULL, wallet_version safe_natural NOT NULL,
 entitlement_version safe_natural NOT NULL, sec seconds NOT NULL, nano nanos NOT NULL,
 funding_digest opaque NOT NULL DEFAULT encode(sha256(convert_to('[]','UTF8')),'hex'),
 PRIMARY KEY(uid,id), UNIQUE(uid,request_id), CHECK((outcome='purchased')=(debit>0)),
 CHECK((outcome='catalog-changed')=(price IS NULL)), CHECK(price IS NULL OR price>0)
) PARTITION BY LIST(uid);
CREATE TABLE allocations (
 uid text NOT NULL, spend_id opaque NOT NULL, ordinal safe_natural NOT NULL, purchase_id opaque NOT NULL, coins safe_natural NOT NULL CHECK(coins>0),
 PRIMARY KEY(uid,spend_id,ordinal), UNIQUE(uid,spend_id,purchase_id),
 FOREIGN KEY(uid,spend_id) REFERENCES receipts(uid,id), FOREIGN KEY(uid,purchase_id) REFERENCES sources(uid,id)
) PARTITION BY LIST(uid);
CREATE INDEX allocations_source ON allocations(uid,purchase_id);
CREATE TABLE grants (
 uid text NOT NULL, item_id text NOT NULL CHECK(item_id IN ('drag','halt','ember','frost')), item_kind text NOT NULL,
 spend_id opaque NOT NULL, version safe_natural NOT NULL CHECK(version BETWEEN 1 AND 4), status text NOT NULL CHECK(status IN ('active','revoked','review_required')),
 PRIMARY KEY(uid,item_id), UNIQUE(uid,spend_id), UNIQUE(uid,version), FOREIGN KEY(uid,spend_id) REFERENCES receipts(uid,id),
 CHECK(item_kind=CASE WHEN item_id IN ('drag','halt') THEN 'character' ELSE 'arena' END)
) PARTITION BY LIST(uid);
CREATE TABLE tombstones(id opaque PRIMARY KEY);
CREATE TABLE refunds(id opaque PRIMARY KEY, purchase_id opaque NOT NULL REFERENCES purchases);

-- Wallet partitions are created only by trusted enrollment, never by the runtime role.
-- Global purchase/outbox identity remains unpartitioned and globally unique.
CREATE INDEX outboxes_owner ON outboxes(uid,id);
CREATE INDEX refunds_purchase ON refunds(purchase_id);

-- Catalog fingerprint is byte-compatible with catalogDigest(), not jsonb::text.
CREATE FUNCTION catalog_digest(d jsonb) RETURNS text LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,finance,pg_temp AS $$
 SELECT encode(sha256(convert_to('["nospace:unlock-catalog:v1",'||(d->>'version')::numeric::bigint::text||',['||
 string_agg('['||to_json(e->>'itemKind')::text||','||to_json(e->>'itemId')::text||','||(e->>'paidCoins')::numeric::bigint::text||','||(e->>'enabled')||']',',' ORDER BY e->>'itemId' COLLATE "C")||']]','UTF8')),'hex')
 FROM jsonb_array_elements(d->'entries') e
$$;
CREATE FUNCTION valid_catalog(d jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,finance,pg_temp AS $$
 SELECT jsonb_typeof(d)='object' AND (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(d) k)=ARRAY['entries','schemaVersion','version']
 AND d->'schemaVersion'='1'::jsonb AND jsonb_typeof(d->'version')='number' AND (d->>'version')::numeric BETWEEN 1 AND 9007199254740991
 AND trunc((d->>'version')::numeric)=(d->>'version')::numeric AND jsonb_array_length(d->'entries') BETWEEN 1 AND 4
 AND (SELECT count(DISTINCT e->>'itemId')=count(*) AND bool_and(
  (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(e) k)=ARRAY['enabled','itemId','itemKind','paidCoins']
  AND e->>'itemId' IN ('drag','halt','ember','frost') AND e->>'itemKind'=CASE WHEN e->>'itemId' IN ('drag','halt') THEN 'character' ELSE 'arena' END
  AND jsonb_typeof(e->'enabled')='boolean' AND jsonb_typeof(e->'paidCoins')='number'
  AND (e->>'paidCoins')::numeric BETWEEN 1 AND 9007199254740991 AND trunc((e->>'paidCoins')::numeric)=(e->>'paidCoins')::numeric)
 FROM jsonb_array_elements(d->'entries') e)
$$;
CREATE FUNCTION enroll(u text, enrollment_id opaque) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE parent text; child text;
BEGIN
 IF NOT EXISTS(SELECT FROM deployment WHERE mode='diagnostic') THEN RAISE EXCEPTION 'deployment-mismatch'; END IF;
 -- The account index must not couple otherwise independent wallet writers.
 IF EXISTS(SELECT FROM accounts WHERE uid=u) THEN RAISE unique_violation USING MESSAGE='account already enrolled'; END IF;
 child:='accounts_u'||substr(encode(sha256(convert_to(u,'UTF8')),'hex'),1,40);
 BEGIN
  EXECUTE format('CREATE TABLE finance.%I PARTITION OF finance.accounts FOR VALUES IN (%L)',child,u);
 EXCEPTION WHEN duplicate_table THEN RAISE unique_violation USING MESSAGE='account partition already exists'; END;
 EXECUTE format('ALTER TABLE finance.%I SET (fillfactor=50)',child);
 INSERT INTO accounts(uid,enrollment) VALUES(u,enrollment_id);
 FOREACH parent IN ARRAY ARRAY['commands','sources','ledger','receipts','allocations','grants'] LOOP
  child:=parent||'_u'||substr(encode(sha256(convert_to(u,'UTF8')),'hex'),1,40);
  EXECUTE format('CREATE TABLE finance.%I PARTITION OF finance.%I FOR VALUES IN (%L)',child,parent,u);
  IF parent IN ('commands','sources') THEN EXECUTE format('ALTER TABLE finance.%I SET (fillfactor=70)',child); END IF;
 END LOOP;
END $$;
CREATE FUNCTION publish_catalog(d jsonb) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance,pg_temp AS $$
BEGIN
 IF valid_catalog(d) IS DISTINCT FROM true THEN RAISE EXCEPTION 'catalog-unavailable'; END IF;
 d:=jsonb_build_object('schemaVersion',1,'version',(d->>'version')::numeric::bigint,'entries',
  (SELECT jsonb_agg(jsonb_build_object('itemKind',e->'itemKind','itemId',e->'itemId','paidCoins',(e->>'paidCoins')::numeric::bigint,'enabled',e->'enabled') ORDER BY ordinal)
   FROM jsonb_array_elements(d->'entries') WITH ORDINALITY x(e,ordinal)));
 INSERT INTO catalogs VALUES((d->>'version')::bigint,d,catalog_digest(d));
 INSERT INTO catalog_head VALUES(true,(d->>'version')::bigint) ON CONFLICT(singleton) DO UPDATE SET version=excluded.version;
END $$;
CREATE FUNCTION lock_account(u text) RETURNS accounts LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE a accounts;
BEGIN
 SELECT * INTO STRICT a FROM accounts WHERE uid=u FOR UPDATE NOWAIT;
 IF a.frozen OR a.status<>'active' OR a.balance<0 THEN RAISE EXCEPTION 'spending-review-required'; END IF;
 RETURN a;
EXCEPTION WHEN lock_not_available THEN
 -- Explicit account-writer exclusion, distinguishable from a native SSI conflict.
 RAISE EXCEPTION USING ERRCODE='40001', MESSAGE='concurrent account writer', DETAIL='nonblocking-account-write-guard';
END $$;
CREATE FUNCTION reserve(u text,k text,i opaque,p jsonb,t opaque) RETURNS commands LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE c commands;
BEGIN
 IF k='spend' THEN
  IF valid_request(p) IS DISTINCT FROM true OR i<>encode(sha256(convert_to('["nospace:paid-unlock:v1",'||to_json(u)::text||','||to_json(p->>'requestId')::text||']','UTF8')),'hex') THEN RAISE EXCEPTION 'invalid-unlock-request'; END IF;
 ELSIF k='credit' THEN
  IF (SELECT array_agg(x ORDER BY x) FROM jsonb_object_keys(p) x) IS DISTINCT FROM ARRAY['binding','sku'] OR jsonb_typeof(p->'sku') IS DISTINCT FROM 'string' OR p->>'sku' NOT IN ('coins_500','coins_1500','coins_4000') OR jsonb_typeof(p->'binding') IS DISTINCT FROM 'string' OR length(p->>'binding')=0 THEN RAISE EXCEPTION 'invalid-verified-purchase'; END IF;
 ELSE RAISE EXCEPTION 'command-fenced'; END IF;
 PERFORM lock_account(u);
 SELECT * INTO c FROM commands WHERE uid=u AND kind=k AND id=i FOR UPDATE;
 IF FOUND THEN
  IF c.payload<>p THEN
   IF k='credit' THEN RAISE EXCEPTION 'purchase-conflict'; ELSE RAISE EXCEPTION 'request-conflict'; END IF;
  END IF;
  IF c.state='aborted' THEN UPDATE commands SET state='reserved',token=t WHERE uid=u AND kind=k AND id=i RETURNING * INTO c; END IF;
 ELSE INSERT INTO commands(uid,kind,id,payload,token,state) VALUES(u,k,i,p,t,'reserved') RETURNING * INTO c;
 END IF;
 RETURN c;
END $$;
CREATE FUNCTION lock_command(u text,k text,i opaque,t opaque) RETURNS commands LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE c commands;
BEGIN
 PERFORM lock_account(u);
 SELECT * INTO STRICT c FROM commands WHERE uid=u AND kind=k AND id=i FOR UPDATE;
 IF c.state<>'reserved' OR c.token<>t THEN RAISE EXCEPTION 'command-fenced'; END IF;
 RETURN c;
END $$;
CREATE FUNCTION abort_command(u text,k text,i opaque,t opaque) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance,pg_temp AS $$
BEGIN
 PERFORM lock_command(u,k,i,t);
 UPDATE commands SET state='aborted',audit_xid=NULL,audit_revision=NULL WHERE uid=u AND kind=k AND id=i;
END $$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA finance FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA finance FROM PUBLIC;
GRANT SELECT ON ALL TABLES IN SCHEMA finance TO p1_runtime;
GRANT EXECUTE ON FUNCTION enroll(text,opaque),publish_catalog(jsonb) TO p1_enroller;
GRANT EXECUTE ON FUNCTION lock_account(text),reserve(text,text,opaque,jsonb,opaque),lock_command(text,text,opaque,opaque),abort_command(text,text,opaque,opaque) TO p1_runtime;
RESET ROLE;
