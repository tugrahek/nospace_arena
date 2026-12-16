-- Diagnostic-only extension. Apply to a new isolated database, never a sealed database.
SET ROLE p1_owner;
SET search_path=finance,pg_catalog,pg_temp;
CREATE TABLE lifecycle_schema(singleton boolean PRIMARY KEY CHECK(singleton),version integer NOT NULL CHECK(version=2));
INSERT INTO lifecycle_schema VALUES(true,2);
CREATE TABLE grant_events (
 uid text NOT NULL REFERENCES accounts, version safe_natural NOT NULL CHECK(version>0),
 spend_id opaque NOT NULL, action text NOT NULL CHECK(action IN ('acquired','revoked')),
 wallet_version safe_natural NOT NULL, event_id opaque NOT NULL,
 PRIMARY KEY(uid,version), UNIQUE(uid,spend_id,action), FOREIGN KEY(uid,spend_id) REFERENCES receipts(uid,id)
) PARTITION BY LIST(uid);
CREATE INDEX grant_events_spend ON grant_events(uid,spend_id,version);
CREATE TABLE reversals (
 uid text NOT NULL, spend_id opaque NOT NULL, refund_id opaque NOT NULL,
 wallet_version safe_natural NOT NULL, entitlement_version safe_natural NOT NULL,
 PRIMARY KEY(uid,spend_id), FOREIGN KEY(uid,spend_id) REFERENCES receipts(uid,id)
) PARTITION BY LIST(uid);
CREATE TABLE refund_authorizations (
 id opaque PRIMARY KEY, uid text NOT NULL REFERENCES accounts, purchase_id opaque NOT NULL,
 proof_digest opaque NOT NULL, UNIQUE(purchase_id), FOREIGN KEY(uid,purchase_id) REFERENCES purchases(uid,id)
);
CREATE TABLE refund_events (
 id opaque PRIMARY KEY REFERENCES refund_authorizations,uid text NOT NULL, purchase_id opaque NOT NULL UNIQUE,
 wallet_version safe_natural NOT NULL, result jsonb NOT NULL,
 FOREIGN KEY(uid,purchase_id) REFERENCES purchases(uid,id)
);
CREATE TABLE refund_reviews (
 id opaque PRIMARY KEY,uid text NOT NULL,purchase_id opaque NOT NULL,proof_digest opaque NOT NULL,
 revision safe_natural NOT NULL,sec seconds NOT NULL,nano nanos NOT NULL,
 FOREIGN KEY(uid,purchase_id) REFERENCES purchases(uid,id)
);
CREATE INDEX refund_reviews_owner ON refund_reviews(uid,revision);
CREATE TABLE worker_reviews (
 uid text NOT NULL REFERENCES accounts,id opaque NOT NULL REFERENCES outboxes,generation safe_natural NOT NULL,
 revision safe_natural NOT NULL,PRIMARY KEY(uid,id)
) PARTITION BY LIST(uid);
CREATE TABLE source_movements (
 uid text NOT NULL, purchase_id opaque NOT NULL, wallet_version safe_natural NOT NULL,
 kind text NOT NULL CHECK(kind IN ('restore','withdraw','debt-offset')), ref opaque NOT NULL,
 coins safe_amount NOT NULL CHECK(coins<>0),
 PRIMARY KEY(uid,purchase_id,wallet_version,kind), FOREIGN KEY(uid,purchase_id) REFERENCES sources(uid,id),
 CHECK((kind='restore')=(coins>0))
) PARTITION BY LIST(uid);
CREATE INDEX source_movements_version ON source_movements(uid,wallet_version);
CREATE TABLE recovery_events (
 uid text NOT NULL,kind text NOT NULL,id opaque NOT NULL,generation safe_natural NOT NULL CHECK(generation>0),
 previous_token_digest opaque NOT NULL, result text NOT NULL CHECK(result='aborted'),
 PRIMARY KEY(uid,kind,id,generation),FOREIGN KEY(uid,kind,id) REFERENCES commands(uid,kind,id)
) PARTITION BY LIST(uid);
CREATE TABLE command_births (
 uid text NOT NULL,kind text NOT NULL,id opaque NOT NULL,generation safe_natural NOT NULL DEFAULT 0,
 PRIMARY KEY(uid,kind,id),FOREIGN KEY(uid,kind,id) REFERENCES commands(uid,kind,id)
) PARTITION BY LIST(uid);
CREATE TABLE bindings(uid text PRIMARY KEY REFERENCES accounts,binding opaque NOT NULL UNIQUE);
CREATE TABLE intents (
 id opaque PRIMARY KEY,uid text NOT NULL REFERENCES bindings,binding opaque NOT NULL,
 sku text NOT NULL CHECK(sku IN ('coins_500','coins_1500','coins_4000')),
 created_sec seconds NOT NULL,created_nano nanos NOT NULL,expires_sec seconds NOT NULL,expires_nano nanos NOT NULL,
 purchase_id opaque, CHECK((expires_sec,expires_nano)>(created_sec,created_nano))
);
CREATE TABLE protected_tokens (
 id opaque PRIMARY KEY,uid text NOT NULL REFERENCES bindings,sku text NOT NULL,
 envelope jsonb NOT NULL,intent_id opaque NOT NULL REFERENCES intents,
 UNIQUE(uid,id)
);
CREATE TABLE worker_leases (
 id opaque PRIMARY KEY REFERENCES outboxes,generation safe_natural NOT NULL CHECK(generation>0),
 token opaque,expires_sec seconds,expires_nano nanos,dispatches safe_natural NOT NULL DEFAULT 0,
 CHECK((token IS NULL)=(expires_sec IS NULL)),CHECK((token IS NULL)=(expires_nano IS NULL))
);
-- Preserve immutable original allocation amounts; current allocation is net of reversals.
ALTER TABLE sources ADD COLUMN retired safe_natural NOT NULL DEFAULT 0;
ALTER TABLE sources DROP CONSTRAINT sources_check;
ALTER TABLE sources ADD CHECK(original=available+allocated+retired);
ALTER TABLE ledger ALTER COLUMN balance TYPE safe_amount;
DO $$DECLARE n text; BEGIN
 FOR n IN SELECT conname FROM pg_constraint WHERE conrelid='ledger'::regclass AND contype='c'
 AND (pg_get_constraintdef(oid) LIKE '%kind%' OR pg_get_constraintdef(oid) LIKE '%event_id%') LOOP
  EXECUTE format('ALTER TABLE ledger DROP CONSTRAINT %I',n);
 END LOOP;
END $$;
ALTER TABLE ledger ADD CHECK(kind IN ('purchase_credit','unlock_debit','spend_reversal','refund_debit'));
ALTER TABLE ledger ADD CHECK(event_id=kind||'_'||ref);
ALTER TABLE ledger ADD CHECK((kind IN ('purchase_credit','spend_reversal'))=(delta>0));
ALTER TABLE grants DROP CONSTRAINT grants_version_check;
ALTER TABLE grants ADD CHECK(version>0);
ALTER TABLE receipts ADD COLUMN format_version integer NOT NULL DEFAULT 1 CHECK(format_version IN (1,2));
CREATE VIEW historical_grants AS SELECT e.uid,e.version,e.spend_id,r.request->>'itemId' item_id,
 r.request->>'itemKind' item_kind,'active'::text status FROM grant_events e JOIN receipts r
 ON (r.uid,r.id)=(e.uid,e.spend_id) WHERE e.action='acquired';
CREATE OR REPLACE FUNCTION enroll(u text, enrollment_id opaque) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance,pg_temp AS $$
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
 FOREACH parent IN ARRAY ARRAY['commands','sources','ledger','receipts','allocations','grants','grant_events','reversals','source_movements','recovery_events','command_births','worker_reviews'] LOOP
  child:=parent||'_u'||substr(encode(sha256(convert_to(u,'UTF8')),'hex'),1,40);
  EXECUTE format('CREATE TABLE finance.%I PARTITION OF finance.%I FOR VALUES IN (%L)',child,parent,u);
  IF parent IN ('commands','sources') THEN EXECUTE format('ALTER TABLE finance.%I SET (fillfactor=70)',child); END IF;
 END LOOP;
END $$;
-- Append-only financial evidence: only owner functions can create it; no runtime DML.
CREATE FUNCTION immutable_evidence() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,finance,pg_temp AS $$
BEGIN RAISE EXCEPTION 'spending-review-required'; END $$;
DO $$DECLARE n text; BEGIN
 FOREACH n IN ARRAY ARRAY['grant_events','reversals','refund_authorizations','refund_events','source_movements','recovery_events','refund_reviews','worker_reviews'] LOOP
  EXECUTE format('CREATE TRIGGER immutable BEFORE UPDATE OR DELETE ON finance.%I FOR EACH ROW EXECUTE FUNCTION finance.immutable_evidence()',n);
 END LOOP;
END $$;
CREATE FUNCTION remember_command_birth() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance,pg_temp AS $$
BEGIN INSERT INTO command_births(uid,kind,id) VALUES(NEW.uid,NEW.kind,NEW.id); RETURN NEW; END $$;
CREATE TRIGGER lifecycle_birth AFTER INSERT ON commands FOR EACH ROW EXECUTE FUNCTION remember_command_birth();
CREATE FUNCTION authorize_refund(u text,i opaque,p opaque,d opaque) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance,pg_temp AS $$
BEGIN
 PERFORM lock_account(u);
 IF NOT EXISTS(SELECT FROM purchases WHERE uid=u AND id=p) THEN RAISE EXCEPTION 'purchase-blocked'; END IF;
 INSERT INTO refund_authorizations VALUES(i,u,p,d) ON CONFLICT DO NOTHING;
 IF NOT EXISTS(SELECT FROM refund_authorizations WHERE (id,uid,purchase_id,proof_digest)=(i,u,p,d)) THEN RAISE EXCEPTION 'purchase-conflict'; END IF;
 UPDATE accounts SET revision=revision+1 WHERE uid=u;
END $$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA finance FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA finance FROM PUBLIC;
GRANT SELECT ON ALL TABLES IN SCHEMA finance TO p1_runtime;
GRANT EXECUTE ON FUNCTION authorize_refund(text,opaque,opaque,opaque) TO p1_enroller;
RESET ROLE;
