SET ROLE p1_owner;
SET search_path=finance,pg_catalog,pg_temp;
-- Every retained source, including exhausted and refunded sources, is inspected.
CREATE OR REPLACE FUNCTION audit_sources(u text) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,finance,pg_temp AS $$
BEGIN
 IF EXISTS(WITH totals AS MATERIALIZED(SELECT purchase_id,sum(coins) used FROM allocations WHERE uid=u GROUP BY purchase_id),
 moves AS MATERIALIZED(SELECT purchase_id,sum(coins) net,sum(coins) FILTER(WHERE kind='restore') restored,
 -sum(coins) FILTER(WHERE kind<>'restore') retired FROM source_movements WHERE uid=u GROUP BY purchase_id)
 SELECT FROM purchases p LEFT JOIN sources s USING(uid,id) LEFT JOIN ledger l ON l.uid=u AND l.kind='purchase_credit' AND l.ref=p.id
 LEFT JOIN totals x ON x.purchase_id=p.id LEFT JOIN moves m ON m.purchase_id=p.id LEFT JOIN outboxes o ON (o.uid,o.id)=(p.uid,p.id)
 LEFT JOIN commands c ON (c.uid,c.kind,c.id)=(u,'credit',p.id) LEFT JOIN refund_events f ON f.purchase_id=p.id
 LEFT JOIN worker_reviews w ON(w.uid,w.id)=(p.uid,p.id)
 WHERE p.uid=u AND (s.id IS NULL OR l.ref IS NULL OR o.id IS NULL OR p.status='review_required'
 OR (p.status='refunded' AND (s.available<>0 OR s.allocated<>0)) OR (p.status='refunded')<>(f.id IS NOT NULL) OR (p.status='credited' AND o.state='review_required' AND w.id IS NULL)
 OR p.coins<>s.original OR l.delta<>p.coins OR l.version<>s.credit_version OR (l.sec,l.nano)<>(s.sec,s.nano)
 OR (s.sec,s.nano)<(p.verified_sec,p.verified_nano) OR (o.deadline_sec,o.deadline_nano)<=(p.verified_sec,p.verified_nano)
 OR s.allocated<>coalesce(x.used,0)-coalesce(m.restored,0) OR s.retired<>coalesce(m.retired,0)
 OR s.available<>s.original-coalesce(x.used,0)+coalesce(m.net,0)
 OR c.state IS DISTINCT FROM 'complete' OR c.payload IS DISTINCT FROM jsonb_build_object('sku',p.sku,'binding',p.binding)
 OR c.result IS DISTINCT FROM jsonb_build_object('purchaseId',p.id,'coins',p.coins,'balanceAfter',l.balance,'walletVersion',l.version)))
 OR EXISTS(SELECT FROM sources s LEFT JOIN purchases p USING(uid,id) WHERE s.uid=u AND p.id IS NULL)
 OR EXISTS(SELECT FROM purchases p JOIN tombstones t ON t.id=p.id WHERE p.uid=u)
 OR EXISTS(SELECT FROM outboxes o LEFT JOIN purchases p ON (p.uid,p.id)=(o.uid,o.id) WHERE o.uid=u AND p.id IS NULL)
 OR EXISTS(SELECT FROM refunds f JOIN purchases p ON p.id=f.purchase_id LEFT JOIN refund_events e ON e.id=f.id AND e.purchase_id=f.purchase_id WHERE p.uid=u AND e.id IS NULL)
 THEN RAISE EXCEPTION 'spending-review-required'; END IF;
END $$;
CREATE OR REPLACE FUNCTION audit_chain(u text) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE a accounts;
BEGIN
 SELECT * INTO STRICT a FROM accounts WHERE uid=u;
 IF EXISTS(SELECT FROM (SELECT l.*,row_number() OVER(ORDER BY version) n,sum(delta) OVER(ORDER BY version) total FROM ledger l WHERE uid=u) x
 WHERE version<>n OR total<>balance OR abs(total)>9007199254740991)
 OR a.wallet_version<>(SELECT count(*) FROM ledger WHERE uid=u)
 OR a.balance<>coalesce((SELECT sum(delta) FROM ledger WHERE uid=u),0)
 OR greatest(a.balance,0)<>coalesce((SELECT sum(available) FROM sources WHERE uid=u),0)
 OR (SELECT coalesce(sum(original),0)>9007199254740991 OR coalesce(sum(allocated),0)>9007199254740991 FROM sources WHERE uid=u)
 OR EXISTS(SELECT ref,version FROM ledger WHERE uid=u AND kind='purchase_credit' EXCEPT SELECT id,credit_version FROM sources WHERE uid=u)
 OR EXISTS(SELECT ref,version FROM ledger WHERE uid=u AND kind='unlock_debit' EXCEPT SELECT id,wallet_version FROM receipts WHERE uid=u AND outcome='purchased')
 OR EXISTS(SELECT ref,version FROM ledger WHERE uid=u AND kind='spend_reversal' EXCEPT SELECT spend_id,wallet_version FROM reversals WHERE uid=u)
 OR EXISTS(SELECT ref,version FROM ledger WHERE uid=u AND kind='refund_debit' EXCEPT SELECT id,wallet_version FROM refund_events WHERE uid=u)
 OR a.entitlement_version<>(SELECT count(*) FROM grant_events WHERE uid=u)
 OR EXISTS(SELECT FROM (SELECT version,row_number() OVER(ORDER BY version) n FROM grant_events WHERE uid=u) e WHERE version<>n)
 OR (SELECT count(*) FROM grants WHERE uid=u)>4
 OR EXISTS(SELECT FROM grants g LEFT JOIN grant_events e ON (e.uid,e.version)=(g.uid,g.version)
 LEFT JOIN receipts r ON (r.uid,r.id)=(e.uid,e.spend_id) WHERE g.uid=u AND
 (e.spend_id IS DISTINCT FROM g.spend_id OR g.item_id IS DISTINCT FROM r.request->>'itemId' OR g.item_kind IS DISTINCT FROM r.request->>'itemKind'
 OR g.status IS DISTINCT FROM CASE e.action WHEN 'acquired' THEN 'active' ELSE 'revoked' END
 OR EXISTS(SELECT FROM grant_events later JOIN receipts lr ON (lr.uid,lr.id)=(later.uid,later.spend_id)
 WHERE later.uid=u AND lr.request->>'itemId'=g.item_id AND later.version>g.version)))
 OR EXISTS(SELECT FROM historical_grants h WHERE h.uid=u AND NOT EXISTS(SELECT FROM grants WHERE uid=u AND item_id=h.item_id))
 THEN RAISE EXCEPTION 'spending-review-required'; END IF;
END $$;
CREATE OR REPLACE FUNCTION audit_outcomes(u text,target text DEFAULT NULL) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,finance,pg_temp AS $$
BEGIN
 IF EXISTS(SELECT FROM receipts r LEFT JOIN ledger l ON (l.uid,l.version)=(r.uid,r.wallet_version)
 LEFT JOIN catalogs cat ON cat.version=r.catalog_version LEFT JOIN commands cmd ON (cmd.uid,cmd.kind,cmd.id)=(r.uid,'spend',r.id)
 LEFT JOIN LATERAL(SELECT e.action FROM grant_events e JOIN receipts er ON (er.uid,er.id)=(e.uid,e.spend_id)
 WHERE e.uid=u AND er.request->>'itemId'=r.request->>'itemId' AND e.version<=r.entitlement_version ORDER BY e.version DESC LIMIT 1) owned ON true
 WHERE r.uid=u AND (target IS NULL OR r.id=target) AND (
 (r.wallet_version>0 AND l.version IS NULL) OR r.balance<>coalesce(l.balance,0)
 OR r.entitlement_version<>(SELECT count(*) FROM grant_events e WHERE e.uid=u AND e.wallet_version<=r.wallet_version)
 OR cmd.state IS DISTINCT FROM 'complete' OR cmd.payload IS DISTINCT FROM r.request OR cmd.result IS DISTINCT FROM jsonb_build_object('spendId',r.id)
 OR (r.outcome='insufficient-balance' AND (r.balance>=r.price OR owned.action='acquired'))
 OR (r.outcome='already-owned' AND owned.action IS DISTINCT FROM 'acquired')
 OR (r.outcome<>'catalog-changed' AND ((r.request->>'catalogVersion')::numeric<>r.catalog_version OR NOT EXISTS(
 SELECT FROM jsonb_array_elements(cat.data->'entries') e WHERE e->>'itemId'=r.request->>'itemId' AND e->>'itemKind'=r.request->>'itemKind' AND e->'enabled'='true'::jsonb AND (e->>'paidCoins')::bigint=r.price)))
 OR (r.outcome='catalog-changed' AND (r.request->>'catalogVersion')::numeric=r.catalog_version AND EXISTS(
 SELECT FROM jsonb_array_elements(cat.data->'entries') e WHERE e->>'itemId'=r.request->>'itemId' AND e->>'itemKind'=r.request->>'itemKind' AND e->'enabled'='true'::jsonb))))
 THEN RAISE EXCEPTION 'spending-review-required'; END IF;
END $$;
CREATE FUNCTION audit_lifecycle(u text) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,finance,pg_temp AS $$
BEGIN
 IF EXISTS(SELECT FROM reversals v LEFT JOIN receipts r ON (r.uid,r.id)=(v.uid,v.spend_id)
 LEFT JOIN refund_events f ON (f.uid,f.id)=(v.uid,v.refund_id)
 LEFT JOIN ledger l ON (l.uid,l.version)=(v.uid,v.wallet_version)
 LEFT JOIN grant_events g ON (g.uid,g.version)=(v.uid,v.entitlement_version)
 WHERE v.uid=u AND (r.outcome IS DISTINCT FROM 'purchased' OR f.id IS NULL OR l.kind IS DISTINCT FROM 'spend_reversal'
 OR l.ref IS DISTINCT FROM v.spend_id OR l.delta IS DISTINCT FROM r.debit OR g.action IS DISTINCT FROM 'revoked' OR g.spend_id IS DISTINCT FROM v.spend_id
 OR NOT EXISTS(SELECT FROM allocations WHERE uid=u AND spend_id=v.spend_id AND purchase_id=f.purchase_id)))
 OR EXISTS(SELECT FROM grant_events e LEFT JOIN receipts r ON (r.uid,r.id)=(e.uid,e.spend_id) LEFT JOIN reversals v ON (v.uid,v.spend_id)=(e.uid,e.spend_id)
 WHERE e.uid=u AND (r.outcome IS DISTINCT FROM 'purchased' OR
 (e.action='acquired' AND (e.version<>r.entitlement_version OR e.wallet_version<>r.wallet_version OR e.event_id<>r.id)) OR
 (e.action='revoked' AND (v.spend_id IS NULL OR e.version<>v.entitlement_version OR e.wallet_version<>v.wallet_version OR e.event_id<>v.refund_id))))
 OR EXISTS(SELECT FROM refund_events f LEFT JOIN refund_authorizations a ON a.id=f.id LEFT JOIN purchases p ON (p.uid,p.id)=(f.uid,f.purchase_id)
 LEFT JOIN refunds old ON (old.id,old.purchase_id)=(f.id,f.purchase_id) LEFT JOIN ledger l ON (l.uid,l.version)=(f.uid,f.wallet_version)
 WHERE f.uid=u AND (a.uid IS DISTINCT FROM u OR a.purchase_id IS DISTINCT FROM f.purchase_id OR p.status IS DISTINCT FROM 'refunded'
 OR old.id IS NULL OR l.kind IS DISTINCT FROM 'refund_debit' OR l.ref IS DISTINCT FROM f.id OR l.delta IS DISTINCT FROM -p.coins
 OR f.result IS DISTINCT FROM jsonb_build_object('refundId',f.id,'purchaseId',f.purchase_id,'walletVersion',f.wallet_version,'balanceAfter',l.balance)
 OR EXISTS(SELECT FROM allocations x WHERE x.uid=u AND x.purchase_id=f.purchase_id AND NOT EXISTS(SELECT FROM reversals WHERE uid=u AND spend_id=x.spend_id))))
 OR EXISTS(SELECT FROM source_movements m LEFT JOIN ledger l ON (l.uid,l.version)=(m.uid,m.wallet_version)
 WHERE m.uid=u AND (l.version IS NULL OR
 (m.kind='restore' AND (l.kind<>'spend_reversal' OR l.ref<>m.ref OR NOT EXISTS(SELECT FROM allocations WHERE uid=u AND spend_id=m.ref AND purchase_id=m.purchase_id AND coins=m.coins))) OR
 (m.kind='withdraw' AND (l.kind<>'refund_debit' OR l.ref<>m.ref OR NOT EXISTS(SELECT FROM refund_events WHERE uid=u AND id=m.ref AND purchase_id=m.purchase_id))) OR
 (m.kind='debt-offset' AND (l.kind NOT IN ('purchase_credit','spend_reversal') OR l.ref<>m.ref
 OR (l.kind='purchase_credit' AND m.purchase_id<>l.ref) OR (l.kind='spend_reversal' AND NOT EXISTS(SELECT FROM allocations WHERE uid=u AND spend_id=l.ref AND purchase_id=m.purchase_id AND coins>=-m.coins))))))
 OR EXISTS(SELECT FROM reversals v JOIN allocations x ON (x.uid,x.spend_id)=(v.uid,v.spend_id)
 LEFT JOIN source_movements m ON (m.uid,m.purchase_id,m.wallet_version,m.kind)=(u,x.purchase_id,v.wallet_version,'restore') WHERE v.uid=u AND m.coins IS DISTINCT FROM x.coins)
 OR EXISTS(SELECT FROM ledger l WHERE l.uid=u AND l.delta>0 AND
 least(greatest(-(l.balance-l.delta),0),l.delta)<>coalesce((SELECT -sum(coins) FROM source_movements WHERE uid=u AND wallet_version=l.version AND kind='debt-offset'),0))
 OR EXISTS(SELECT FROM refund_reviews q JOIN accounts a ON a.uid=q.uid WHERE q.uid=u AND (q.revision>a.revision OR a.status NOT IN ('review_required','closed')))
 THEN RAISE EXCEPTION 'spending-review-required'; END IF;
END $$;
CREATE FUNCTION audit_consumption(u text) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,finance,pg_temp AS $$
BEGIN
 IF EXISTS(SELECT FROM worker_reviews w LEFT JOIN outboxes o ON(o.uid,o.id)=(w.uid,w.id)
 LEFT JOIN worker_leases l ON l.id=w.id JOIN accounts a ON a.uid=w.uid
 WHERE w.uid=u AND (o.id IS NULL OR o.state<>'review_required' OR l.id IS NULL OR w.generation>l.generation OR w.revision>a.revision))
 THEN RAISE EXCEPTION 'spending-review-required';END IF;
END $$;
CREATE FUNCTION audit_recovery(u text) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,finance,pg_temp AS $$
BEGIN
 IF EXISTS(SELECT FROM command_births b LEFT JOIN (SELECT kind,id,count(*) n,max(generation) last FROM recovery_events WHERE uid=u GROUP BY kind,id) e USING(kind,id)
 WHERE b.uid=u AND (b.generation<>coalesce(e.n,0) OR b.generation<>coalesce(e.last,0)))
 OR EXISTS(SELECT FROM recovery_events e LEFT JOIN command_births b ON(b.uid,b.kind,b.id)=(e.uid,e.kind,e.id) WHERE e.uid=u AND b.id IS NULL)
 THEN RAISE EXCEPTION 'spending-review-required';END IF;
END $$;
CREATE FUNCTION audit_all(u text) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,finance,pg_temp AS $$
BEGIN
 PERFORM audit_sources(u); PERFORM audit_receipts(u); PERFORM audit_outcomes(u);
 PERFORM audit_chain(u); PERFORM audit_fifo(u); PERFORM audit_lifecycle(u);PERFORM audit_consumption(u);PERFORM audit_recovery(u);
END $$;
CREATE OR REPLACE FUNCTION complete_audit(u text,i opaque,t opaque) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE a accounts;
BEGIN
 PERFORM lock_command(u,'spend',i,t); PERFORM read_active_catalog();SELECT * INTO STRICT a FROM accounts WHERE uid=u;
 IF a.balance<0 OR EXISTS(SELECT FROM refund_authorizations auth WHERE auth.uid=u AND NOT EXISTS(SELECT FROM refund_events f WHERE f.id=auth.id))
 OR EXISTS(SELECT FROM purchases p JOIN outboxes o ON(o.uid,o.id)=(p.uid,p.id) WHERE p.uid=u AND p.status='credited' AND o.state='review_required')
 THEN RAISE EXCEPTION 'spending-review-required'; END IF;
 PERFORM audit_all(u);
 UPDATE commands SET audit_xid=pg_current_xact_id(),audit_revision=a.revision WHERE uid=u AND kind='spend' AND id=i;
EXCEPTION WHEN data_exception THEN RAISE EXCEPTION 'spending-review-required';
END $$;
CREATE OR REPLACE FUNCTION audit_receipts(u text,target text DEFAULT NULL) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,finance,pg_temp AS $$
BEGIN
 IF EXISTS(WITH checked_catalogs AS MATERIALIZED (
 SELECT c.*,valid_catalog(c.data) validated,catalog_digest(c.data) expected_digest FROM catalogs c
 WHERE c.version IN (SELECT r.catalog_version FROM receipts r WHERE r.uid=u AND (target IS NULL OR r.id=target))), funding AS MATERIALIZED (
 SELECT spend_id,encode(sha256(convert_to('['||string_agg('["'||purchase_id||'",'||coins::text||']',',' ORDER BY ordinal)||']','UTF8')),'hex') expected_digest
 FROM allocations WHERE uid=u AND (target IS NULL OR spend_id=target) GROUP BY spend_id)
 SELECT FROM receipts r LEFT JOIN checked_catalogs c ON c.version=r.catalog_version
 LEFT JOIN funding f ON f.spend_id=r.id
 LEFT JOIN historical_grants g ON (g.uid,g.spend_id)=(r.uid,r.id)
 LEFT JOIN ledger l ON l.uid=r.uid AND l.kind='unlock_debit' AND l.ref=r.id
 WHERE r.uid=u AND (target IS NULL OR r.id=target) AND (c.validated IS DISTINCT FROM true OR c.digest<>c.expected_digest OR c.digest<>r.catalog_digest
 OR r.id<>encode(sha256(convert_to('["nospace:paid-unlock:v1",'||to_json(u)::text||','||to_json(r.request_id)::text||']','UTF8')),'hex')
 OR /* Expanded valid_request avoids one search_path SQL-function call per historical receipt.
 Keep this exact predicate synchronized with 002; the integration test checks equivalence. */
 /* request predicate start */(jsonb_typeof(r.request)='object' AND (SELECT array_agg(x ORDER BY x) FROM jsonb_object_keys(r.request) x)=ARRAY['catalogVersion','itemId','itemKind','requestId']
 AND jsonb_typeof(r.request->'requestId')='string' AND r.request->>'requestId' ~ '^[0-9a-f]{64}$'
 AND jsonb_typeof(r.request->'itemId')='string' AND r.request->>'itemId' IN ('drag','halt','ember','frost')
 AND r.request->>'itemKind'=CASE WHEN r.request->>'itemId' IN ('drag','halt') THEN 'character' ELSE 'arena' END
 AND jsonb_typeof(r.request->'catalogVersion')='number' AND (r.request->>'catalogVersion')::numeric BETWEEN 1 AND 9007199254740991
 AND trunc((r.request->>'catalogVersion')::numeric)=(r.request->>'catalogVersion')::numeric)/* request predicate end */ IS DISTINCT FROM true OR r.request->>'requestId'<>r.request_id
 OR r.funding_digest<>coalesce(f.expected_digest,encode(sha256(convert_to('[]','UTF8')),'hex'))
 OR (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(r.request) k)<>ARRAY['catalogVersion','itemId','itemKind','requestId']
 OR (r.outcome='purchased' AND (l.ref IS NULL OR g.spend_id IS NULL OR g.status<>'active' OR l.version<>r.wallet_version
 OR l.delta<>-r.debit OR l.balance<>r.balance OR (l.sec,l.nano)<>(r.sec,r.nano) OR g.version<>r.entitlement_version
 OR g.item_id<>r.request->>'itemId' OR g.item_kind<>r.request->>'itemKind' OR r.debit<>r.price
 OR (r.request->>'catalogVersion')::numeric<>r.catalog_version
 OR NOT EXISTS(SELECT FROM jsonb_array_elements(c.data->'entries') e WHERE e->>'itemId'=g.item_id AND e->>'itemKind'=g.item_kind AND e->'enabled'='true'::jsonb AND (e->>'paidCoins')::bigint=r.debit)
 OR coalesce((SELECT sum(a.coins) FROM allocations a WHERE (a.uid,a.spend_id)=(u,r.id)),0)<>r.debit))
 OR (r.outcome<>'purchased' AND (l.ref IS NOT NULL OR g.spend_id IS NOT NULL))))
 OR EXISTS(SELECT FROM historical_grants g LEFT JOIN receipts r ON (r.uid,r.id)=(g.uid,g.spend_id) WHERE g.uid=u AND (r.id IS NULL OR r.outcome<>'purchased' OR g.status<>'active'))
 OR EXISTS(SELECT FROM allocations a LEFT JOIN sources s ON (s.uid,s.id)=(a.uid,a.purchase_id) LEFT JOIN receipts r ON (r.uid,r.id)=(a.uid,a.spend_id)
 WHERE a.uid=u AND (s.id IS NULL OR r.id IS NULL OR r.outcome<>'purchased'))
 OR EXISTS(SELECT FROM (SELECT ordinal,row_number() OVER(PARTITION BY spend_id ORDER BY ordinal)-1 expected FROM allocations
 WHERE uid=u AND (target IS NULL OR spend_id=target)) x WHERE ordinal<>expected)
 THEN RAISE EXCEPTION 'spending-review-required'; END IF;
END $$;
CREATE OR REPLACE FUNCTION audit_fifo(u text) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE r receipts;
BEGIN
 FOR r IN SELECT * FROM receipts WHERE uid=u AND outcome='purchased' ORDER BY wallet_version LOOP
  IF EXISTS(WITH previous AS MATERIALIZED (
   SELECT a.purchase_id,sum(a.coins) used FROM allocations a JOIN receipts p ON (p.uid,p.id)=(a.uid,a.spend_id)
   WHERE a.uid=u AND p.wallet_version<r.wallet_version GROUP BY a.purchase_id), pool AS MATERIALIZED (
   SELECT s.id,s.sec,s.nano,s.original-coalesce(p.used,0)+coalesce((SELECT sum(m.coins) FROM source_movements m WHERE m.uid=u AND m.purchase_id=s.id AND m.wallet_version<r.wallet_version),0) available_then
   FROM sources s LEFT JOIN previous p ON p.purchase_id=s.id WHERE s.uid=u AND s.credit_version<r.wallet_version), ordered AS MATERIALIZED (
   SELECT *,coalesce(sum(available_then) OVER(ORDER BY sec,nano,id COLLATE "C" ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) prior FROM pool), expected AS MATERIALIZED (
   SELECT id,sec,nano,least(available_then,greatest(r.debit-prior,0)) coins FROM ordered), positive AS (
   SELECT id,coins,row_number() OVER(ORDER BY sec,nano,id COLLATE "C")-1 ordinal FROM expected WHERE coins>0)
   SELECT FROM positive e FULL JOIN (SELECT * FROM allocations WHERE uid=u AND spend_id=r.id) a ON a.purchase_id=e.id
   WHERE a.purchase_id IS NULL OR e.id IS NULL OR a.coins<>e.coins OR a.ordinal<>e.ordinal)
  THEN RAISE EXCEPTION 'spending-review-required'; END IF;
 END LOOP;
END $$;
CREATE OR REPLACE FUNCTION validate_replay(u text,i opaque) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance,pg_temp AS $$
BEGIN
 PERFORM audit_receipts(u,i); PERFORM audit_outcomes(u,i); PERFORM audit_lifecycle(u);PERFORM audit_consumption(u);
 IF EXISTS(SELECT FROM receipts r LEFT JOIN commands c ON (c.uid,c.kind,c.id)=(r.uid,'spend',r.id)
 WHERE r.uid=u AND r.id=i AND (c.state IS DISTINCT FROM 'complete' OR c.payload<>r.request OR c.result<>jsonb_build_object('spendId',i)))
 OR EXISTS(SELECT FROM allocations a LEFT JOIN purchases p ON (p.uid,p.id)=(a.uid,a.purchase_id)
 LEFT JOIN sources s ON (s.uid,s.id)=(p.uid,p.id) LEFT JOIN outboxes o ON (o.uid,o.id)=(p.uid,p.id)
 WHERE a.uid=u AND a.spend_id=i AND (p.id IS NULL OR p.status NOT IN ('credited','refunded') OR s.id IS NULL OR o.id IS NULL OR (p.status='credited' AND o.state='review_required' AND NOT EXISTS(SELECT FROM worker_reviews w WHERE w.uid=u AND w.id=p.id))
 OR EXISTS(SELECT FROM tombstones WHERE id=p.id) OR EXISTS(SELECT FROM refunds f WHERE f.purchase_id=p.id AND NOT EXISTS(SELECT FROM refund_events e WHERE e.id=f.id AND e.purchase_id=p.id))))
 THEN RAISE EXCEPTION 'spending-review-required'; END IF;
EXCEPTION WHEN data_exception THEN RAISE EXCEPTION 'spending-review-required';
END $$;REVOKE ALL ON ALL FUNCTIONS IN SCHEMA finance FROM PUBLIC;
RESET ROLE;
