SET ROLE p1_owner;
SET search_path=finance,pg_catalog,pg_temp;
-- Original allocation commitment replaces the legacy duplicate funding document.
-- This is an evidence-consistency check, never a trusted financial root.
CREATE FUNCTION allocation_digest(u text,i text) RETURNS text LANGUAGE sql SET search_path=pg_catalog,finance,pg_temp AS $$
 SELECT encode(sha256(convert_to('['||coalesce(string_agg('["'||purchase_id||'",'||coins::text||']',',' ORDER BY ordinal),'')||']','UTF8')),'hex')
 FROM allocations WHERE uid=u AND spend_id=i
$$;
CREATE FUNCTION valid_request(p jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,finance,pg_temp AS $$
 SELECT jsonb_typeof(p)='object' AND (SELECT array_agg(x ORDER BY x) FROM jsonb_object_keys(p) x)=ARRAY['catalogVersion','itemId','itemKind','requestId']
 AND jsonb_typeof(p->'requestId')='string' AND p->>'requestId' ~ '^[0-9a-f]{64}$'
 AND jsonb_typeof(p->'itemId')='string' AND p->>'itemId' IN ('drag','halt','ember','frost')
 AND p->>'itemKind'=CASE WHEN p->>'itemId' IN ('drag','halt') THEN 'character' ELSE 'arena' END
 AND jsonb_typeof(p->'catalogVersion')='number' AND (p->>'catalogVersion')::numeric BETWEEN 1 AND 9007199254740991
 AND trunc((p->>'catalogVersion')::numeric)=(p->>'catalogVersion')::numeric
$$;
-- All persisted sources, including exhausted/unselected ones, are checked.
-- Plan the complete invalid-source search, avoiding a first-row nested-loop bias.
CREATE FUNCTION audit_sources(u text) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,finance,pg_temp AS $$
BEGIN
 IF EXISTS(WITH inspected AS MATERIALIZED(SELECT FROM purchases p LEFT JOIN sources s USING(uid,id) LEFT JOIN ledger l ON l.uid=p.uid AND l.kind='purchase_credit' AND l.ref=p.id
 LEFT JOIN (SELECT purchase_id,sum(coins) total FROM allocations WHERE uid=u GROUP BY purchase_id) sums ON sums.purchase_id=p.id
 LEFT JOIN outboxes o ON (o.uid,o.id)=(p.uid,p.id) LEFT JOIN commands c ON (c.uid,c.kind,c.id)=(p.uid,'credit',p.id) WHERE p.uid=u AND
 (p.id IS NULL OR s.id IS NULL OR l.ref IS NULL OR o.id IS NULL OR o.uid<>u OR p.status<>'credited' OR o.state='review_required'
 OR p.coins<>s.original OR l.delta<>p.coins OR l.version<>s.credit_version OR (l.sec,l.nano)<>(s.sec,s.nano)
 OR (s.sec,s.nano)<(p.verified_sec,p.verified_nano) OR (o.deadline_sec,o.deadline_nano)<=(p.verified_sec,p.verified_nano)
 OR s.allocated<>coalesce(sums.total,0)
 OR c.state IS DISTINCT FROM 'complete' OR c.payload IS DISTINCT FROM jsonb_build_object('sku',p.sku,'binding',p.binding)
 OR c.result IS DISTINCT FROM jsonb_build_object('purchaseId',p.id,'coins',p.coins,'balanceAfter',l.balance,'walletVersion',l.version))) SELECT FROM inspected)
 OR EXISTS(SELECT FROM sources s LEFT JOIN purchases p USING(uid,id) WHERE s.uid=u AND p.id IS NULL)
 OR EXISTS(SELECT FROM purchases p JOIN tombstones t ON t.id=p.id WHERE p.uid=u)
 OR EXISTS(SELECT FROM purchases p JOIN refunds r ON r.purchase_id=p.id WHERE p.uid=u)
 OR EXISTS(SELECT FROM outboxes o LEFT JOIN purchases p ON (p.uid,p.id)=(o.uid,o.id) WHERE o.uid=u AND p.id IS NULL)
 THEN RAISE EXCEPTION 'spending-review-required'; END IF;
END $$;
CREATE FUNCTION audit_outcomes(u text,target text DEFAULT NULL) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,finance,pg_temp AS $$
BEGIN
 IF EXISTS(WITH grant_history AS MATERIALIZED (
 SELECT g.version,g.item_id,gr.wallet_version FROM grants g JOIN receipts gr ON (gr.uid,gr.id)=(g.uid,g.spend_id) WHERE g.uid=u)
 SELECT FROM receipts r LEFT JOIN ledger l ON l.uid=u AND l.version=r.wallet_version
 LEFT JOIN catalogs cat ON cat.version=r.catalog_version LEFT JOIN commands cmd ON (cmd.uid,cmd.kind,cmd.id)=(r.uid,'spend',r.id)
 WHERE r.uid=u AND (target IS NULL OR r.id=target) AND (
 (r.wallet_version>0 AND l.version IS NULL) OR r.balance<>coalesce(l.balance,0)
 OR r.entitlement_version<>(SELECT count(*) FROM grant_history g WHERE g.wallet_version<=r.wallet_version)
 OR cmd.state IS DISTINCT FROM 'complete' OR cmd.payload IS DISTINCT FROM r.request OR cmd.result IS DISTINCT FROM jsonb_build_object('spendId',r.id)
 OR (r.outcome='insufficient-balance' AND (r.balance>=r.price OR EXISTS(SELECT FROM grants g WHERE g.uid=u AND g.item_id=r.request->>'itemId' AND g.version<=r.entitlement_version)))
 OR (r.outcome='already-owned' AND NOT EXISTS(SELECT FROM grants g WHERE g.uid=u AND g.item_id=r.request->>'itemId' AND g.version<=r.entitlement_version))
 OR (r.outcome<>'catalog-changed' AND ((r.request->>'catalogVersion')::numeric<>r.catalog_version OR NOT EXISTS(SELECT FROM jsonb_array_elements(cat.data->'entries') e WHERE e->>'itemId'=r.request->>'itemId' AND e->>'itemKind'=r.request->>'itemKind' AND e->'enabled'='true'::jsonb AND (e->>'paidCoins')::bigint=r.price)))
 OR (r.outcome='catalog-changed' AND (r.request->>'catalogVersion')::numeric=r.catalog_version AND EXISTS(SELECT FROM jsonb_array_elements(cat.data->'entries') e WHERE e->>'itemId'=r.request->>'itemId' AND e->>'itemKind'=r.request->>'itemKind' AND e->'enabled'='true'::jsonb))))
 THEN RAISE EXCEPTION 'spending-review-required'; END IF;
END $$;
-- Materialize complete allocation evidence only within this SQL snapshot; never cache audit authority.
CREATE FUNCTION audit_receipts(u text,target text DEFAULT NULL) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,finance,pg_temp AS $$
BEGIN
 IF EXISTS(WITH checked_catalogs AS MATERIALIZED (
 SELECT c.*,valid_catalog(c.data) validated,catalog_digest(c.data) expected_digest FROM catalogs c
 WHERE c.version IN (SELECT r.catalog_version FROM receipts r WHERE r.uid=u AND (target IS NULL OR r.id=target))), funding AS MATERIALIZED (
 SELECT spend_id,encode(sha256(convert_to('['||string_agg('["'||purchase_id||'",'||coins::text||']',',' ORDER BY ordinal)||']','UTF8')),'hex') expected_digest
 FROM allocations WHERE uid=u AND (target IS NULL OR spend_id=target) GROUP BY spend_id)
 SELECT FROM receipts r LEFT JOIN checked_catalogs c ON c.version=r.catalog_version
 LEFT JOIN funding f ON f.spend_id=r.id
 LEFT JOIN grants g ON (g.uid,g.spend_id)=(r.uid,r.id)
 LEFT JOIN ledger l ON l.uid=r.uid AND l.kind='unlock_debit' AND l.ref=r.id
 WHERE r.uid=u AND (target IS NULL OR r.id=target) AND (c.validated IS DISTINCT FROM true OR c.digest<>c.expected_digest OR c.digest<>r.catalog_digest
 OR r.id<>encode(sha256(convert_to('["nospace:paid-unlock:v1",'||to_json(u)::text||','||to_json(r.request_id)::text||']','UTF8')),'hex')
 OR valid_request(r.request) IS DISTINCT FROM true OR r.request->>'requestId'<>r.request_id
 OR r.funding_digest<>coalesce(f.expected_digest,encode(sha256(convert_to('[]','UTF8')),'hex'))
 OR (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(r.request) k)<>ARRAY['catalogVersion','itemId','itemKind','requestId']
 OR (r.outcome='purchased' AND (l.ref IS NULL OR g.spend_id IS NULL OR g.status<>'active' OR l.version<>r.wallet_version
 OR l.delta<>-r.debit OR l.balance<>r.balance OR (l.sec,l.nano)<>(r.sec,r.nano) OR g.version<>r.entitlement_version
 OR g.item_id<>r.request->>'itemId' OR g.item_kind<>r.request->>'itemKind' OR r.debit<>r.price
 OR (r.request->>'catalogVersion')::numeric<>r.catalog_version
 OR NOT EXISTS(SELECT FROM jsonb_array_elements(c.data->'entries') e WHERE e->>'itemId'=g.item_id AND e->>'itemKind'=g.item_kind AND e->'enabled'='true'::jsonb AND (e->>'paidCoins')::bigint=r.debit)
 OR coalesce((SELECT sum(a.coins) FROM allocations a WHERE (a.uid,a.spend_id)=(u,r.id)),0)<>r.debit))
 OR (r.outcome<>'purchased' AND (l.ref IS NOT NULL OR g.spend_id IS NOT NULL))))
 OR EXISTS(SELECT FROM grants g LEFT JOIN receipts r ON (r.uid,r.id)=(g.uid,g.spend_id) WHERE g.uid=u AND (r.id IS NULL OR r.outcome<>'purchased' OR g.status<>'active'))
 OR EXISTS(SELECT FROM allocations a LEFT JOIN sources s ON (s.uid,s.id)=(a.uid,a.purchase_id) LEFT JOIN receipts r ON (r.uid,r.id)=(a.uid,a.spend_id)
 WHERE a.uid=u AND (s.id IS NULL OR r.id IS NULL OR r.outcome<>'purchased'))
 OR EXISTS(SELECT FROM (SELECT ordinal,row_number() OVER(PARTITION BY spend_id ORDER BY ordinal)-1 expected FROM allocations
 WHERE uid=u AND (target IS NULL OR spend_id=target)) x WHERE ordinal<>expected)
 THEN RAISE EXCEPTION 'spending-review-required'; END IF;
END $$;
CREATE FUNCTION audit_chain(u text) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE a accounts;
BEGIN
 SELECT * INTO STRICT a FROM accounts WHERE uid=u;
 IF EXISTS(SELECT FROM (SELECT l.*,row_number() OVER(ORDER BY version) n,sum(delta) OVER(ORDER BY version) total FROM ledger l WHERE uid=u) x
 WHERE version<>n OR total<>balance OR total<0 OR total>9007199254740991
 )
 OR EXISTS(SELECT ref,version FROM ledger WHERE uid=u AND kind='purchase_credit'
 EXCEPT SELECT id,credit_version FROM sources WHERE uid=u)
 OR EXISTS(SELECT ref,version FROM ledger WHERE uid=u AND kind='unlock_debit'
 EXCEPT SELECT id,wallet_version FROM receipts WHERE uid=u AND outcome='purchased')
 OR a.wallet_version<>(SELECT count(*) FROM ledger WHERE uid=u)
 OR a.balance<>coalesce((SELECT sum(delta) FROM ledger WHERE uid=u),0)
 OR a.balance<>coalesce((SELECT sum(available) FROM sources WHERE uid=u),0)
 OR (SELECT coalesce(sum(original),0)>9007199254740991 OR coalesce(sum(allocated),0)>9007199254740991 FROM sources WHERE uid=u)
 OR a.entitlement_version<>(SELECT count(*) FROM grants WHERE uid=u)
 OR EXISTS(SELECT FROM (SELECT version,row_number() OVER(ORDER BY version) n FROM grants WHERE uid=u) x WHERE version<>n)
 OR (SELECT count(*) FROM grants WHERE uid=u)>4
 THEN RAISE EXCEPTION 'spending-review-required'; END IF;
END $$;
-- Reconstruct THEN-available sources for EACH original debit, not today's pool.
CREATE FUNCTION audit_fifo(u text) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE r receipts;
BEGIN
 FOR r IN SELECT * FROM receipts WHERE uid=u AND outcome='purchased' ORDER BY wallet_version LOOP
  IF EXISTS(WITH previous AS MATERIALIZED (
   SELECT a.purchase_id,sum(a.coins) used FROM allocations a JOIN receipts p ON (p.uid,p.id)=(a.uid,a.spend_id)
   WHERE a.uid=u AND p.wallet_version<r.wallet_version GROUP BY a.purchase_id), pool AS MATERIALIZED (
   SELECT s.id,s.sec,s.nano,s.original-coalesce(p.used,0) available_then
   FROM sources s LEFT JOIN previous p ON p.purchase_id=s.id WHERE s.uid=u AND s.credit_version<r.wallet_version), ordered AS MATERIALIZED (
   SELECT *,coalesce(sum(available_then) OVER(ORDER BY sec,nano,id COLLATE "C" ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) prior FROM pool), expected AS MATERIALIZED (
   SELECT id,sec,nano,least(available_then,greatest(r.debit-prior,0)) coins FROM ordered), positive AS (
   SELECT id,coins,row_number() OVER(ORDER BY sec,nano,id COLLATE "C")-1 ordinal FROM expected WHERE coins>0)
   SELECT FROM positive e FULL JOIN (SELECT * FROM allocations WHERE uid=u AND spend_id=r.id) a ON a.purchase_id=e.id
   WHERE a.purchase_id IS NULL OR e.id IS NULL OR a.coins<>e.coins OR a.ordinal<>e.ordinal)
  THEN RAISE EXCEPTION 'spending-review-required'; END IF;
 END LOOP;
END $$;
CREATE FUNCTION read_active_catalog() RETURNS catalogs LANGUAGE plpgsql SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE cat catalogs;
BEGIN
 SELECT x.* INTO cat FROM catalogs x JOIN catalog_head h ON h.version=x.version FOR SHARE OF h;
 IF NOT FOUND OR valid_catalog(cat.data) IS DISTINCT FROM true OR cat.digest<>catalog_digest(cat.data) THEN RAISE EXCEPTION 'catalog-unavailable'; END IF;
 RETURN cat;
EXCEPTION WHEN data_exception THEN RAISE EXCEPTION 'catalog-unavailable';
END $$;
CREATE FUNCTION complete_audit(u text,i opaque,t opaque) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE a accounts;
BEGIN
 PERFORM lock_command(u,'spend',i,t); PERFORM read_active_catalog(); SELECT * INTO STRICT a FROM accounts WHERE uid=u;
 PERFORM audit_sources(u); PERFORM audit_receipts(u); PERFORM audit_outcomes(u); PERFORM audit_chain(u); PERFORM audit_fifo(u);
 UPDATE commands SET audit_xid=pg_current_xact_id(),audit_revision=a.revision WHERE uid=u AND kind='spend' AND id=i;
EXCEPTION WHEN data_exception THEN RAISE EXCEPTION 'spending-review-required';
END $$;
CREATE FUNCTION finish_command(u text,k text,i opaque,t opaque,r jsonb) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,finance,pg_temp AS $$
BEGIN
 UPDATE commands SET state='complete',result=r WHERE uid=u AND kind=k AND id=i AND token=t AND state='reserved';
 IF NOT FOUND THEN RAISE EXCEPTION 'command-fenced'; END IF;
 UPDATE accounts SET revision=revision+1 WHERE uid=u;
END $$;
CREATE FUNCTION apply_credit(u text,i opaque,t opaque,v jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE c commands; a accounts; p purchases; l ledger; result jsonb; amount bigint;
BEGIN
 c:=lock_command(u,'credit',i,t); SELECT * INTO STRICT a FROM accounts WHERE uid=u;
 IF EXISTS(SELECT FROM tombstones WHERE id=i) OR EXISTS(SELECT FROM refunds WHERE purchase_id=i) THEN RAISE EXCEPTION 'purchase-blocked'; END IF;
 IF c.payload<>v->'identity' OR ((v->>'sec')::bigint,(v->>'nano')::integer)<((v->>'verifiedSec')::bigint,(v->>'verifiedNano')::integer) OR ((v->>'deadlineSec')::bigint,(v->>'deadlineNano')::integer)<=((v->>'verifiedSec')::bigint,(v->>'verifiedNano')::integer) THEN RAISE EXCEPTION 'invalid-verified-purchase'; END IF;
 SELECT * INTO p FROM purchases WHERE id=i;
 IF FOUND THEN
  IF p.uid<>u OR p.status<>'credited' OR p.sku<>c.payload->>'sku' OR p.binding<>c.payload->>'binding' THEN RAISE EXCEPTION 'purchase-conflict'; END IF;
  SELECT * INTO STRICT l FROM ledger WHERE uid=u AND kind='purchase_credit' AND ref=i;
  result:=jsonb_build_object('purchaseId',i,'coins',p.coins,'balanceAfter',l.balance,'walletVersion',l.version);
 ELSE
  amount:=CASE c.payload->>'sku' WHEN 'coins_500' THEN 500 WHEN 'coins_1500' THEN 1500 WHEN 'coins_4000' THEN 4000 ELSE NULL END;
  IF amount IS NULL OR a.balance+amount>9007199254740991 OR a.wallet_version=9007199254740991 THEN RAISE EXCEPTION 'numeric-overflow'; END IF;
  INSERT INTO purchases VALUES(i,u,'com.tugrahek.nospace','test',c.payload->>'sku',1,amount,1,c.payload->>'binding','credited',(v->>'verifiedSec')::bigint,(v->>'verifiedNano')::integer);
  INSERT INTO sources VALUES(u,i,amount,amount,0,a.wallet_version+1,(v->>'sec')::bigint,(v->>'nano')::integer);
  INSERT INTO ledger VALUES(u,a.wallet_version+1,'purchase_credit_'||i,'purchase_credit',i,amount,a.balance+amount,(v->>'sec')::bigint,(v->>'nano')::integer);
  INSERT INTO outboxes VALUES(u,i,'pending',0,0,(v->>'sec')::bigint,(v->>'nano')::integer,(v->>'deadlineSec')::bigint,(v->>'deadlineNano')::integer);
  UPDATE accounts SET balance=balance+amount,wallet_version=wallet_version+1 WHERE uid=u;
  result:=jsonb_build_object('purchaseId',i,'coins',amount,'balanceAfter',a.balance+amount,'walletVersion',a.wallet_version+1);
 END IF;
 PERFORM finish_command(u,'credit',i,t,result); RETURN result;
END $$;
CREATE FUNCTION apply_spend(u text,i opaque,t opaque,sec seconds,nano nanos) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE c commands; a accounts; cat catalogs; entry jsonb; outcome text; price bigint; amount bigint; remaining bigint; s sources; n integer:=0; result jsonb;
BEGIN
 c:=lock_command(u,'spend',i,t); SELECT * INTO STRICT a FROM accounts WHERE uid=u;
 IF c.audit_xid IS DISTINCT FROM pg_current_xact_id() OR c.audit_revision IS DISTINCT FROM a.revision THEN RAISE EXCEPTION 'audit-required'; END IF;
 cat:=read_active_catalog();
 SELECT e INTO entry FROM jsonb_array_elements(cat.data->'entries') e WHERE e->>'itemId'=c.payload->>'itemId' AND e->>'itemKind'=c.payload->>'itemKind' AND e->'enabled'='true'::jsonb;
 IF (c.payload->>'catalogVersion')::numeric<>cat.version OR entry IS NULL THEN outcome:='catalog-changed';price:=NULL;
 ELSE price:=(entry->>'paidCoins')::bigint;
  IF EXISTS(SELECT FROM grants WHERE uid=u AND item_id=c.payload->>'itemId') THEN outcome:='already-owned';
  ELSIF a.balance<price THEN outcome:='insufficient-balance'; ELSE outcome:='purchased'; END IF;
 END IF;
 amount:=CASE WHEN outcome='purchased' THEN price ELSE 0 END;
 INSERT INTO receipts VALUES(u,i,c.payload->>'requestId',c.payload,outcome,amount,price,cat.version,cat.digest,a.balance-amount,a.wallet_version+(amount>0)::integer,a.entitlement_version+(amount>0)::integer,sec,nano);
 IF amount>0 THEN
  remaining:=amount;
  FOR s IN SELECT * FROM sources WHERE uid=u AND available>0 ORDER BY sources.sec,sources.nano,id COLLATE "C" LOOP
   EXIT WHEN remaining=0;
   INSERT INTO allocations VALUES(u,i,n,s.id,least(s.available,remaining)); n:=n+1;
   UPDATE sources SET available=available-least(s.available,remaining),allocated=allocated+least(s.available,remaining) WHERE uid=u AND id=s.id;
   remaining:=remaining-least(s.available,remaining);
  END LOOP;
  IF remaining<>0 THEN RAISE EXCEPTION 'spending-review-required'; END IF;
  UPDATE receipts SET funding_digest=allocation_digest(u,i) WHERE uid=u AND id=i;
  INSERT INTO ledger VALUES(u,a.wallet_version+1,'unlock_debit_'||i,'unlock_debit',i,-amount,a.balance-amount,sec,nano);
  INSERT INTO grants VALUES(u,c.payload->>'itemId',c.payload->>'itemKind',i,a.entitlement_version+1,'active');
  UPDATE accounts SET balance=balance-amount,wallet_version=wallet_version+1,entitlement_version=entitlement_version+1 WHERE uid=u;
 END IF;
 result:=jsonb_build_object('spendId',i); PERFORM finish_command(u,'spend',i,t,result); RETURN result;
END $$;
CREATE FUNCTION validate_replay(u text,i opaque) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance,pg_temp AS $$
BEGIN
 PERFORM audit_receipts(u,i); PERFORM audit_outcomes(u,i);
 IF EXISTS(SELECT FROM receipts r LEFT JOIN commands c ON (c.uid,c.kind,c.id)=(r.uid,'spend',r.id)
 WHERE r.uid=u AND r.id=i AND (c.state IS DISTINCT FROM 'complete' OR c.payload<>r.request OR c.result<>jsonb_build_object('spendId',i)))
 OR EXISTS(SELECT FROM allocations a JOIN purchases p ON (p.uid,p.id)=(a.uid,a.purchase_id)
 LEFT JOIN sources s ON (s.uid,s.id)=(p.uid,p.id) LEFT JOIN outboxes o ON (o.uid,o.id)=(p.uid,p.id)
 WHERE a.uid=u AND a.spend_id=i AND (p.status<>'credited' OR s.id IS NULL OR o.id IS NULL OR o.state='review_required'
 OR EXISTS(SELECT FROM tombstones WHERE id=p.id) OR EXISTS(SELECT FROM refunds WHERE purchase_id=p.id)))
 THEN RAISE EXCEPTION 'spending-review-required'; END IF;
EXCEPTION WHEN data_exception THEN RAISE EXCEPTION 'spending-review-required';
END $$;
CREATE FUNCTION credit_replay(u text,i opaque) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE c commands; p purchases; l ledger; result jsonb;
BEGIN
 SELECT * INTO STRICT c FROM commands WHERE uid=u AND kind='credit' AND id=i AND state='complete';
 SELECT * INTO STRICT p FROM purchases WHERE uid=u AND id=i AND status='credited';
 SELECT * INTO STRICT l FROM ledger WHERE uid=u AND kind='purchase_credit' AND ref=i;
 IF p.sku<>c.payload->>'sku' OR p.binding<>c.payload->>'binding' OR l.delta<>p.coins OR NOT EXISTS(SELECT FROM outboxes WHERE uid=u AND id=i)
 THEN RAISE EXCEPTION 'invalid-credit-state'; END IF;
 result:=jsonb_build_object('purchaseId',i,'coins',p.coins,'balanceAfter',l.balance,'walletVersion',l.version);
 IF result<>c.result THEN RAISE EXCEPTION 'invalid-credit-state'; END IF;
 RETURN result;
END $$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA finance FROM PUBLIC;
GRANT EXECUTE ON FUNCTION complete_audit(text,opaque,opaque),apply_credit(text,opaque,opaque,jsonb),apply_spend(text,opaque,opaque,seconds,nanos) TO p1_runtime;
GRANT EXECUTE ON FUNCTION validate_replay(text,opaque),credit_replay(text,opaque) TO p1_runtime;
RESET ROLE;
