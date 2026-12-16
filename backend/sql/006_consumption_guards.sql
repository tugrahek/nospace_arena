SET ROLE p1_owner;
SET search_path=finance,pg_catalog,pg_temp;
CREATE FUNCTION bind_account(u text,b opaque) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE result text;
BEGIN
 PERFORM lock_account(u);SELECT binding INTO result FROM bindings WHERE uid=u;IF FOUND THEN RETURN result;END IF;
 INSERT INTO bindings VALUES(u,b);
 SELECT binding INTO STRICT result FROM bindings WHERE uid=u;
 UPDATE accounts SET revision=revision+1 WHERE uid=u;RETURN result;
END $$;
CREATE FUNCTION issue_intent(u text,i opaque,sku text,sec seconds,nano nanos) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE b opaque;r intents;
BEGIN
 PERFORM lock_account(u); SELECT binding INTO STRICT b FROM bindings WHERE uid=u;
 INSERT INTO intents VALUES(i,u,b,sku,sec,nano,sec+900,nano,NULL) RETURNING * INTO r;
 UPDATE accounts SET revision=revision+1 WHERE uid=u;RETURN to_jsonb(r);
END $$;
CREATE FUNCTION claim_intent(u text,i opaque,p opaque,sku text,sec seconds,nano nanos) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE r intents;
BEGIN
 PERFORM lock_account(u);SELECT * INTO STRICT r FROM intents WHERE uid=u AND id=i FOR UPDATE;
 IF r.sku<>sku OR (sec,nano)<(r.created_sec,r.created_nano) OR (sec,nano)>(r.expires_sec,r.expires_nano)
 OR r.purchase_id IS NOT NULL AND r.purchase_id<>p OR NOT EXISTS(SELECT FROM bindings WHERE uid=u AND binding=r.binding)
 OR EXISTS(SELECT FROM purchases x WHERE x.id=p AND (x.uid<>u OR x.sku<>r.sku OR x.binding<>r.binding))
 OR EXISTS(SELECT FROM protected_tokens x WHERE x.id=p AND (x.uid<>u OR x.sku<>r.sku))
 THEN RAISE EXCEPTION 'purchase-blocked'; END IF;
 IF r.purchase_id IS NULL THEN UPDATE intents SET purchase_id=p WHERE uid=u AND id=i;UPDATE accounts SET revision=revision+1 WHERE uid=u; END IF;
END $$;
CREATE FUNCTION persist_token(u text,i opaque,p opaque,sku text,envelope jsonb) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE r protected_tokens;
BEGIN
 PERFORM lock_account(u);
 IF EXISTS(SELECT FROM purchases WHERE id=p) AND NOT EXISTS(SELECT FROM protected_tokens WHERE id=p) THEN RAISE EXCEPTION 'purchase-blocked';END IF;
 IF NOT EXISTS(SELECT FROM intents WHERE uid=u AND id=i AND purchase_id=p AND intents.sku=persist_token.sku)
 OR EXISTS(SELECT FROM tombstones WHERE id=p) THEN RAISE EXCEPTION 'purchase-blocked'; END IF;
 SELECT * INTO r FROM protected_tokens WHERE id=p;
 IF FOUND THEN
  IF r.uid<>u OR r.sku<>sku OR r.intent_id<>i THEN RAISE EXCEPTION 'purchase-conflict'; END IF;RETURN;
 END IF;
 INSERT INTO protected_tokens VALUES(p,u,sku,envelope,i);
 UPDATE accounts SET revision=revision+1 WHERE uid=u;
END $$;
CREATE FUNCTION clock_ns() RETURNS numeric LANGUAGE sql VOLATILE SET search_path=pg_catalog AS $$
 SELECT extract(epoch FROM clock_timestamp())*1000000000
$$;
CREATE FUNCTION lease_owned(p opaque,t opaque,g bigint) RETURNS boolean LANGUAGE sql VOLATILE SET search_path=pg_catalog,finance,pg_temp AS $$
 SELECT EXISTS(SELECT FROM worker_leases w JOIN outboxes o ON o.id=w.id WHERE w.id=p AND w.token=t AND w.generation=g
 AND o.state='pending' AND w.expires_sec::numeric*1000000000+w.expires_nano>clock_ns())
$$;
CREATE FUNCTION claim_consumption(p opaque,t opaque) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE o outboxes;w worker_leases;a accounts;ns numeric;reconcile boolean;g bigint;
BEGIN
 SELECT * INTO o FROM outboxes WHERE id=p;IF NOT FOUND THEN RETURN NULL;END IF;
 a:=lock_account(o.uid);SELECT * INTO STRICT o FROM outboxes WHERE id=p FOR UPDATE;
 IF o.state<>'pending' THEN RETURN NULL;END IF;
 SELECT * INTO w FROM worker_leases WHERE id=p FOR UPDATE;ns:=clock_ns();
 IF w.token IS NOT NULL AND w.expires_sec::numeric*1000000000+w.expires_nano>ns THEN RETURN NULL;END IF;
 IF o.next_sec::numeric*1000000000+o.next_nano>ns THEN RETURN NULL;END IF;
 IF o.reconciliation_attempts>=3 THEN
  UPDATE outboxes SET state='review_required' WHERE id=p;
  INSERT INTO worker_reviews VALUES(o.uid,p,w.generation,a.revision+1);
  UPDATE accounts SET revision=revision+1 WHERE uid=o.uid;RETURN NULL;
 END IF;
 reconcile:=o.attempts>=8 OR o.deadline_sec::numeric*1000000000+o.deadline_nano<=ns;
 g:=coalesce(w.generation,0)+1;
 INSERT INTO worker_leases VALUES(p,g,t,floor(ns/1000000000)::bigint+120,mod(ns,1000000000)::integer,0)
 ON CONFLICT(id) DO UPDATE SET generation=excluded.generation,token=excluded.token,expires_sec=excluded.expires_sec,expires_nano=excluded.expires_nano,dispatches=0;
 UPDATE outboxes SET attempts=attempts+(NOT reconcile)::integer,reconciliation_attempts=reconciliation_attempts+reconcile::integer,
 next_sec=floor(ns/1000000000)::bigint+120,next_nano=mod(ns,1000000000)::integer WHERE id=p;
 UPDATE accounts SET revision=revision+1 WHERE uid=o.uid;
 RETURN jsonb_build_object('purchaseId',p,'uid',o.uid,'token',t,'generation',g,'reconciliationOnly',reconcile,'revision',a.revision+1);
END $$;
CREATE FUNCTION consumption_snapshot(p opaque,t opaque,g bigint) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE o outboxes;a accounts;v purchases;e protected_tokens;i intents;l ledger;
BEGIN
 IF NOT lease_owned(p,t,g) THEN RAISE EXCEPTION 'worker-stale';END IF;
 SELECT * INTO STRICT o FROM outboxes WHERE id=p;SELECT * INTO STRICT a FROM accounts WHERE uid=o.uid;
 IF a.frozen OR a.status<>'active' THEN RAISE EXCEPTION 'worker-stale';END IF;
 PERFORM audit_projection(o.uid);
 IF EXISTS(SELECT FROM refund_authorizations auth WHERE auth.uid=o.uid AND NOT EXISTS(SELECT FROM refund_events f WHERE f.id=auth.id)) THEN RAISE EXCEPTION 'worker-stale';END IF;
 SELECT * INTO STRICT v FROM purchases WHERE uid=o.uid AND id=p AND status='credited';
 SELECT * INTO STRICT e FROM protected_tokens WHERE uid=o.uid AND id=p;
 SELECT * INTO STRICT i FROM intents WHERE uid=o.uid AND id=e.intent_id AND purchase_id=p AND binding=v.binding AND sku=v.sku;
 SELECT * INTO STRICT l FROM ledger WHERE uid=o.uid AND kind='purchase_credit' AND ref=p;
 RETURN jsonb_build_object('purchase',to_jsonb(v),'envelope',e.envelope,'intent',to_jsonb(i),'outbox',to_jsonb(o),'credit',to_jsonb(l),'revision',a.revision);
END $$;
CREATE FUNCTION consumption_dispatch(p opaque,t opaque,g bigint,expected bigint,post boolean) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE o outboxes;a accounts;w worker_leases;ns numeric;
BEGIN
 SELECT * INTO STRICT o FROM outboxes WHERE id=p;a:=lock_account(o.uid);
 IF a.revision<>expected OR NOT lease_owned(p,t,g) THEN RAISE EXCEPTION 'worker-stale';END IF;
 SELECT * INTO STRICT w FROM worker_leases WHERE id=p;ns:=clock_ns();
 IF w.expires_sec::numeric*1000000000+w.expires_nano-ns<=31000000000 THEN RETURN -1;END IF;
 IF post THEN
  IF o.attempts>8 OR o.reconciliation_attempts>0 OR w.dispatches<>0 THEN RAISE EXCEPTION 'worker-stale';END IF;
  IF o.deadline_sec::numeric*1000000000+o.deadline_nano-ns<=30000000000 THEN RETURN -1;END IF;
  UPDATE worker_leases SET dispatches=1 WHERE id=p;
 END IF;
 RETURN a.revision;
END $$;
CREATE FUNCTION finish_consumption(p opaque,t opaque,g bigint,expected bigint,outcome text,delay_ms integer) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE o outboxes;a accounts;ns numeric;
BEGIN
 SELECT * INTO STRICT o FROM outboxes WHERE id=p;a:=lock_account(o.uid);
 IF a.revision<>expected OR NOT lease_owned(p,t,g) THEN RETURN false;END IF;
 IF outcome NOT IN ('retry','consumed','review_required') OR delay_ms<0 OR delay_ms>300000 THEN RAISE EXCEPTION 'worker-stale';END IF;
 IF outcome='consumed' THEN PERFORM consumption_snapshot(p,t,g);END IF;
 ns:=least(clock_ns()+delay_ms::numeric*1000000,o.deadline_sec::numeric*1000000000+o.deadline_nano);
 ns:=greatest(ns,clock_ns());
 UPDATE outboxes SET state=CASE outcome WHEN 'retry' THEN 'pending' ELSE outcome END,
 next_sec=floor(ns/1000000000)::bigint,next_nano=mod(ns,1000000000)::integer WHERE id=p;
 UPDATE worker_leases SET token=NULL,expires_sec=NULL,expires_nano=NULL WHERE id=p;
 IF outcome='review_required' THEN INSERT INTO worker_reviews VALUES(o.uid,p,g,a.revision+1);END IF;
 UPDATE accounts SET revision=revision+1 WHERE uid=o.uid;RETURN true;
END $$;
CREATE FUNCTION audit_projection(u text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance,pg_temp AS $$
BEGIN PERFORM audit_all(u);END $$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA finance FROM PUBLIC;
GRANT SELECT ON ALL TABLES IN SCHEMA finance TO p1_runtime;
GRANT EXECUTE ON FUNCTION apply_refund(text,opaque,seconds,nanos),recover_command(text,text,opaque,opaque,opaque),bind_account(text,opaque),
 issue_intent(text,opaque,text,seconds,nanos),claim_intent(text,opaque,opaque,text,seconds,nanos),persist_token(text,opaque,opaque,text,jsonb),
 claim_consumption(opaque,opaque),consumption_snapshot(opaque,opaque,bigint),consumption_dispatch(opaque,opaque,bigint,bigint,boolean),
 finish_consumption(opaque,opaque,bigint,bigint,text,integer),audit_projection(text) TO p1_runtime;
GRANT EXECUTE ON FUNCTION flag_refund_review(text,opaque,opaque,opaque,seconds,nanos) TO p1_enroller;
RESET ROLE;
