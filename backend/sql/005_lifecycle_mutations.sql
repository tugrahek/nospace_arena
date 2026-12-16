SET ROLE p1_owner;
SET search_path=finance,pg_catalog,pg_temp;
-- Debt blocks new spend at complete_audit, while credit/refund/recovery may settle debt.
CREATE OR REPLACE FUNCTION lock_account(u text) RETURNS accounts LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE a accounts;
BEGIN
 IF current_setting('transaction_isolation')<>'serializable' THEN RAISE EXCEPTION 'serializable-required';END IF;
 SELECT * INTO STRICT a FROM accounts WHERE uid=u FOR UPDATE NOWAIT;
 IF a.frozen OR a.status<>'active' THEN RAISE EXCEPTION 'spending-review-required'; END IF; RETURN a;
EXCEPTION WHEN lock_not_available THEN RAISE EXCEPTION USING ERRCODE='40001', MESSAGE='concurrent account writer', DETAIL='nonblocking-account-write-guard';
END $$;
CREATE FUNCTION source_return(u text,s opaque,v bigint,ref opaque,amount bigint) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE offset_amount bigint;balance_before bigint;
BEGIN
 SELECT balance INTO STRICT balance_before FROM accounts WHERE uid=u;
 offset_amount:=least(greatest(-balance_before,0),amount);
 UPDATE sources SET available=available+amount-offset_amount,allocated=allocated-amount,retired=retired+offset_amount WHERE uid=u AND id=s;
 INSERT INTO source_movements VALUES(u,s,v,'restore',ref,amount);
 IF offset_amount>0 THEN INSERT INTO source_movements VALUES(u,s,v,'debt-offset',ref,-offset_amount); END IF;
 UPDATE accounts SET balance=balance+amount WHERE uid=u;
END $$;
CREATE FUNCTION reverse_original(u text,spend opaque,refund opaque,sec seconds,nano nanos) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE r receipts;a accounts;x allocations;
BEGIN
 IF EXISTS(SELECT FROM reversals WHERE uid=u AND spend_id=spend) THEN RETURN; END IF;
 SELECT * INTO STRICT r FROM receipts WHERE uid=u AND id=spend AND outcome='purchased';
 SELECT * INTO STRICT a FROM accounts WHERE uid=u;
 FOR x IN SELECT * FROM allocations WHERE uid=u AND spend_id=spend ORDER BY ordinal LOOP
  PERFORM source_return(u,x.purchase_id,a.wallet_version+1,spend,x.coins);
 END LOOP;
 INSERT INTO ledger VALUES(u,a.wallet_version+1,'spend_reversal_'||spend,'spend_reversal',spend,r.debit,a.balance+r.debit,sec,nano);
 INSERT INTO reversals VALUES(u,spend,refund,a.wallet_version+1,a.entitlement_version+1);
 INSERT INTO grant_events VALUES(u,a.entitlement_version+1,spend,'revoked',a.wallet_version+1,refund);
 -- Match the exact acquisition. A later acquisition is never targeted by item alone.
 UPDATE grants SET status='revoked',version=a.entitlement_version+1 WHERE uid=u AND spend_id=spend;
 UPDATE accounts SET wallet_version=a.wallet_version+1,entitlement_version=a.entitlement_version+1 WHERE uid=u;
END $$;
CREATE FUNCTION apply_refund(u text,i opaque,sec seconds,nano nanos) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE auth refund_authorizations;p purchases;a accounts;spend opaque;available_amount bigint;result jsonb;
BEGIN
 PERFORM lock_account(u);SELECT * INTO STRICT auth FROM refund_authorizations WHERE id=i AND uid=u;
 SELECT f.result INTO result FROM refund_events f WHERE f.id=i AND f.uid=u;
 IF FOUND THEN PERFORM audit_all(u);RETURN result; END IF;
 PERFORM audit_all(u);SELECT * INTO STRICT p FROM purchases WHERE uid=u AND id=auth.purchase_id AND status='credited';
 FOR spend IN SELECT DISTINCT x.spend_id FROM allocations x WHERE x.uid=u AND x.purchase_id=p.id ORDER BY x.spend_id LOOP
  PERFORM reverse_original(u,spend,i,sec,nano);
 END LOOP;
 SELECT * INTO STRICT a FROM accounts WHERE uid=u;
 SELECT available INTO STRICT available_amount FROM sources WHERE uid=u AND id=p.id;
 IF available_amount>0 THEN
  INSERT INTO source_movements VALUES(u,p.id,a.wallet_version+1,'withdraw',i,-available_amount);
  UPDATE sources SET retired=retired+available,available=0 WHERE uid=u AND id=p.id;
 END IF;
 INSERT INTO ledger VALUES(u,a.wallet_version+1,'refund_debit_'||i,'refund_debit',i,-p.coins,a.balance-p.coins,sec,nano);
 UPDATE purchases SET status='refunded' WHERE uid=u AND id=p.id;
 UPDATE outboxes SET state='review_required' WHERE uid=u AND id=p.id AND state='pending';
 UPDATE worker_leases SET token=NULL,expires_sec=NULL,expires_nano=NULL WHERE id=p.id;
 UPDATE accounts SET balance=a.balance-p.coins,wallet_version=a.wallet_version+1,revision=revision+1 WHERE uid=u;
 result:=jsonb_build_object('refundId',i,'purchaseId',p.id,'walletVersion',a.wallet_version+1,'balanceAfter',a.balance-p.coins);
 INSERT INTO refund_events VALUES(i,u,p.id,a.wallet_version+1,result);INSERT INTO refunds VALUES(i,p.id);
 PERFORM audit_all(u);RETURN result;
END $$;
CREATE FUNCTION recover_command(u text,k text,i opaque,expected opaque,replacement opaque) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE c commands;birth command_births;
BEGIN
 PERFORM lock_account(u);
 SELECT * INTO STRICT c FROM commands WHERE uid=u AND kind=k AND id=i FOR UPDATE;
 SELECT * INTO STRICT birth FROM command_births WHERE uid=u AND kind=k AND id=i FOR UPDATE;
 -- Only commands born after this extension can be recovered. No historical backfill.
 IF c.state='complete' THEN PERFORM audit_all(u); RETURN 'complete'; END IF;
 IF c.state='aborted' AND EXISTS(SELECT FROM recovery_events e WHERE (e.uid,e.kind,e.id,e.generation)=(u,k,i,birth.generation)
 AND e.previous_token_digest=encode(sha256(convert_to(expected,'UTF8')),'hex')) THEN
  PERFORM audit_all(u);RETURN 'aborted';
 END IF;
 IF c.state<>'reserved' OR c.token<>expected OR replacement=expected THEN RAISE EXCEPTION 'command-fenced'; END IF;
 PERFORM audit_all(u);
 IF k='spend' AND EXISTS(SELECT FROM receipts WHERE uid=u AND id=i) OR k='credit' AND EXISTS(SELECT FROM purchases WHERE id=i)
 THEN RAISE EXCEPTION 'spending-review-required'; END IF;
 -- Both executor locks are held. Revocation and disposition commit atomically.
 UPDATE commands SET token=replacement,state='aborted',audit_xid=NULL,audit_revision=NULL WHERE uid=u AND kind=k AND id=i;
 UPDATE command_births SET generation=generation+1 WHERE uid=u AND kind=k AND id=i;
 INSERT INTO recovery_events VALUES(u,k,i,birth.generation+1,encode(sha256(convert_to(expected,'UTF8')),'hex'),'aborted');
 UPDATE accounts SET revision=revision+1 WHERE uid=u; RETURN 'aborted';
END $$;
-- Quarantine decreases eligibility only. It never repairs funding, clears debt or restores rights.
CREATE FUNCTION flag_refund_review(u text,i opaque,p opaque,d opaque,sec seconds,nano nanos) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE a accounts;
BEGIN
 IF current_setting('transaction_isolation')<>'serializable' THEN RAISE EXCEPTION 'serializable-required';END IF;
 SELECT * INTO STRICT a FROM accounts WHERE uid=u FOR UPDATE NOWAIT;
 IF a.frozen OR a.status='closed' OR NOT EXISTS(SELECT FROM purchases WHERE uid=u AND id=p) THEN RAISE EXCEPTION 'purchase-blocked';END IF;
 IF EXISTS(SELECT FROM refund_reviews WHERE id=i AND uid=u AND purchase_id=p AND proof_digest=d) THEN RETURN;END IF;
 INSERT INTO refund_reviews VALUES(i,u,p,d,a.revision+1,sec,nano);
 UPDATE accounts SET status='review_required',revision=revision+1 WHERE uid=u;
EXCEPTION WHEN lock_not_available THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='concurrent account writer',DETAIL='nonblocking-account-write-guard';
END $$;
CREATE OR REPLACE FUNCTION apply_credit(u text,i opaque,t opaque,v jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE c commands;a accounts;p purchases;amount bigint;offset_amount bigint;result jsonb;
BEGIN
 c:=lock_command(u,'credit',i,t);SELECT * INTO STRICT a FROM accounts WHERE uid=u;
 IF EXISTS(SELECT FROM tombstones WHERE id=i) OR EXISTS(SELECT FROM refunds WHERE purchase_id=i) THEN RAISE EXCEPTION 'purchase-blocked'; END IF;
 IF c.payload<>v->'identity' OR ((v->>'sec')::bigint,(v->>'nano')::integer)<((v->>'verifiedSec')::bigint,(v->>'verifiedNano')::integer)
 OR ((v->>'deadlineSec')::bigint,(v->>'deadlineNano')::integer)<=((v->>'verifiedSec')::bigint,(v->>'verifiedNano')::integer) THEN RAISE EXCEPTION 'invalid-verified-purchase'; END IF;
 IF EXISTS(SELECT FROM purchases WHERE id=i) THEN RAISE EXCEPTION 'purchase-conflict'; END IF;
 PERFORM audit_all(u);
 amount:=CASE c.payload->>'sku' WHEN 'coins_500' THEN 500 WHEN 'coins_1500' THEN 1500 WHEN 'coins_4000' THEN 4000 ELSE NULL END;
 IF amount IS NULL OR a.balance+amount>9007199254740991 OR a.wallet_version=9007199254740991
 OR (SELECT coalesce(sum(original),0)+amount>9007199254740991 FROM sources WHERE uid=u) THEN RAISE EXCEPTION 'numeric-overflow'; END IF;
 offset_amount:=least(greatest(-a.balance,0),amount);
 INSERT INTO purchases VALUES(i,u,'com.tugrahek.nospace','test',c.payload->>'sku',1,amount,1,c.payload->>'binding','credited',(v->>'verifiedSec')::bigint,(v->>'verifiedNano')::integer);
 INSERT INTO sources VALUES(u,i,amount,amount-offset_amount,0,a.wallet_version+1,(v->>'sec')::bigint,(v->>'nano')::integer,offset_amount);
 IF offset_amount>0 THEN INSERT INTO source_movements VALUES(u,i,a.wallet_version+1,'debt-offset',i,-offset_amount); END IF;
 INSERT INTO ledger VALUES(u,a.wallet_version+1,'purchase_credit_'||i,'purchase_credit',i,amount,a.balance+amount,(v->>'sec')::bigint,(v->>'nano')::integer);
 INSERT INTO outboxes VALUES(u,i,'pending',0,0,(v->>'sec')::bigint,(v->>'nano')::integer,(v->>'deadlineSec')::bigint,(v->>'deadlineNano')::integer);
 UPDATE accounts SET balance=balance+amount,wallet_version=wallet_version+1 WHERE uid=u;
 result:=jsonb_build_object('purchaseId',i,'coins',amount,'balanceAfter',a.balance+amount,'walletVersion',a.wallet_version+1);
 PERFORM finish_command(u,'credit',i,t,result);RETURN result;
END $$;













CREATE OR REPLACE FUNCTION apply_spend(u text,i opaque,t opaque,sec seconds,nano nanos) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE c commands; a accounts; cat catalogs; entry jsonb; outcome text; price bigint; amount bigint; remaining bigint; s sources; n integer:=0; result jsonb;
BEGIN
 c:=lock_command(u,'spend',i,t); SELECT * INTO STRICT a FROM accounts WHERE uid=u;
 IF c.audit_xid IS DISTINCT FROM pg_current_xact_id() OR c.audit_revision IS DISTINCT FROM a.revision THEN RAISE EXCEPTION 'audit-required'; END IF;
 cat:=read_active_catalog();
 SELECT e INTO entry FROM jsonb_array_elements(cat.data->'entries') e WHERE e->>'itemId'=c.payload->>'itemId' AND e->>'itemKind'=c.payload->>'itemKind' AND e->'enabled'='true'::jsonb;
 IF (c.payload->>'catalogVersion')::numeric<>cat.version OR entry IS NULL THEN outcome:='catalog-changed';price:=NULL;
 ELSE price:=(entry->>'paidCoins')::bigint;
  IF EXISTS(SELECT FROM grants WHERE uid=u AND item_id=c.payload->>'itemId' AND status='active') THEN outcome:='already-owned';
  ELSIF a.balance<price THEN outcome:='insufficient-balance'; ELSE outcome:='purchased'; END IF;
 END IF;
 amount:=CASE WHEN outcome='purchased' THEN price ELSE 0 END;
 INSERT INTO receipts(uid,id,request_id,request,outcome,debit,price,catalog_version,catalog_digest,balance,wallet_version,entitlement_version,sec,nano) VALUES(u,i,c.payload->>'requestId',c.payload,outcome,amount,price,cat.version,cat.digest,a.balance-amount,a.wallet_version+(amount>0)::integer,a.entitlement_version+(amount>0)::integer,sec,nano);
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
  INSERT INTO grants VALUES(u,c.payload->>'itemId',c.payload->>'itemKind',i,a.entitlement_version+1,'active')
  ON CONFLICT(uid,item_id) DO UPDATE SET spend_id=excluded.spend_id,version=excluded.version,status='active';
  INSERT INTO grant_events VALUES(u,a.entitlement_version+1,i,'acquired',a.wallet_version+1,i);
  UPDATE accounts SET balance=balance-amount,wallet_version=wallet_version+1,entitlement_version=entitlement_version+1 WHERE uid=u;
 END IF;
 UPDATE receipts SET format_version=2 WHERE uid=u AND id=i AND EXISTS(SELECT FROM refund_events WHERE uid=u);
 result:=jsonb_build_object('spendId',i); PERFORM finish_command(u,'spend',i,t,result); RETURN result;
END $$;
CREATE OR REPLACE FUNCTION credit_replay(u text,i opaque) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance,pg_temp AS $$
DECLARE c commands; p purchases; l ledger; result jsonb;
BEGIN
 PERFORM audit_all(u);
 SELECT * INTO STRICT c FROM commands WHERE uid=u AND kind='credit' AND id=i AND state='complete';
 SELECT * INTO STRICT p FROM purchases WHERE uid=u AND id=i AND status IN ('credited','refunded');
 SELECT * INTO STRICT l FROM ledger WHERE uid=u AND kind='purchase_credit' AND ref=i;
 IF p.sku<>c.payload->>'sku' OR p.binding<>c.payload->>'binding' OR l.delta<>p.coins OR NOT EXISTS(SELECT FROM outboxes WHERE uid=u AND id=i)
 THEN RAISE EXCEPTION 'invalid-credit-state'; END IF;
 result:=jsonb_build_object('purchaseId',i,'coins',p.coins,'balanceAfter',l.balance,'walletVersion',l.version);
 IF result<>c.result THEN RAISE EXCEPTION 'invalid-credit-state'; END IF;
 RETURN result;
END $$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA finance FROM PUBLIC;
RESET ROLE;
