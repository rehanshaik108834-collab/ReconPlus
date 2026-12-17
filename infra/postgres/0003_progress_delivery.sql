-- Both projection services persist non-financial progress without a domain write.
-- The full recovery path handles duplicates, prior failures and dependencies.
DO $migration$
DECLARE
  runtime_role text := regexp_replace(current_database(), '_db$', '');
BEGIN
  IF runtime_role NOT IN ('payments','ledger','recon') THEN RETURN; END IF;

  -- Keep the coordinate, failure row and payment locks in the same order as
  -- replay. Separate statements take fresh snapshots after waiting on a lock.
  CREATE FUNCTION app.lock_delivery(
    coordinates text, consumer_name text, topic_name text, part integer,
    msg_offset bigint, payment uuid
  ) RETURNS TABLE(id uuid, status text, history jsonb, wait_ms numeric, blocked boolean)
  LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=pg_catalog AS $function$
  DECLARE
    prior_ordinal bigint;
  BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(coordinates,0));
    SELECT f.id, f.ordinal, f.status, f.history,
      ceil(extract(epoch FROM f.next_at-clock_timestamp())*1000)
    INTO id, prior_ordinal, status, history, wait_ms
    FROM app.failed_deliveries f
    WHERE f.consumer=consumer_name AND f.topic=topic_name AND f.partition_no=part
      AND f.source_offset=msg_offset FOR UPDATE;
    blocked := false;
    IF payment IS NOT NULL AND (id IS NULL OR (status='RETRY' AND coalesce(wait_ms,0)<=0)) THEN
      PERFORM pg_advisory_xact_lock(hashtextextended(payment::text,0));
      blocked := EXISTS (
        SELECT FROM app.failed_deliveries f WHERE f.payment_id=payment
          AND f.status<>'RESOLVED' AND (prior_ordinal IS NULL OR f.ordinal<prior_ordinal)
      );
    END IF;
    RETURN NEXT;
  END;
  $function$;
  REVOKE ALL ON FUNCTION app.lock_delivery FROM PUBLIC;
  EXECUTE format('GRANT EXECUTE ON FUNCTION app.lock_delivery TO %I', runtime_role);

  IF runtime_role='payments' THEN RETURN; END IF;

  CREATE FUNCTION app.record_progress(
    coordinates text, consumer_name text, topic_name text, part integer,
    msg_offset bigint, payload_json jsonb
  ) RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=pg_catalog AS $function$
  DECLARE
    payment uuid := (payload_json#>>'{data,paymentId}')::uuid;
    guard record;
  BEGIN
    IF payment IS NULL OR payload_json->>'producer' IS DISTINCT FROM 'payments'
       OR NOT coalesce(payload_json->>'type' IN ('AttemptCreated','Pending'),false)
    THEN RETURN false; END IF;
    SELECT * INTO STRICT guard FROM app.lock_delivery(
      coordinates,consumer_name,topic_name,part,msg_offset,payment);
    IF guard.id IS NOT NULL OR guard.blocked THEN RETURN false; END IF;
    INSERT INTO app.inbox(consumer,event_id,payload)
      VALUES(consumer_name,(payload_json->>'eventId')::uuid,payload_json)
      ON CONFLICT DO NOTHING;
    RETURN FOUND;
  END;
  $function$;
  REVOKE ALL ON FUNCTION app.record_progress FROM PUBLIC;
  EXECUTE format('GRANT EXECUTE ON FUNCTION app.record_progress TO %I', runtime_role);
END $migration$;
