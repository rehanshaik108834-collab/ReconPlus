-- A single statement commits the order, attempt, job, event and replay result.
-- Explicit retries run inside the caller's existing order lock and transaction.
CREATE FUNCTION app.admit_attempt(
  payload jsonb, stream_key text, event_topic text, ordinal integer,
  burst uuid, identity_key jsonb, admission jsonb
) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE
  data jsonb := payload->'data';
  merchant text := data->>'merchantId';
  provider text := data->>'gateway';
  payment uuid := (data->>'paymentId')::uuid;
  parent uuid := (data->>'orderId')::uuid;
  event uuid := (payload->>'eventId')::uuid;
  policy app.fee_policies%ROWTYPE;
  previous app.idempotency%ROWTYPE;
BEGIN
  IF ordinal = 1 THEN
    -- At READ COMMITTED a separate lookup after locking sees a concurrent winner.
    -- Demo commands already own their burst lock and have no merchant key.
    IF burst IS NULL THEN
      PERFORM pg_advisory_xact_lock(hashtextextended(identity_key->>'lock',0));
      SELECT * INTO previous FROM app.idempotency i
        WHERE i.merchant_id=merchant AND i.scope='checkout'
        AND i.key_hash=identity_key->>'keyHash';
      IF FOUND THEN
        IF previous.request_hash <> identity_key->>'digest' THEN
          RAISE EXCEPTION 'Idempotency conflict' USING ERRCODE='RP001';
        END IF;
        RETURN previous.response;
      END IF;
    END IF;
    INSERT INTO app.orders(id,merchant_id,order_ref,amount_paise,currency)
      VALUES(parent,merchant,data->>'orderRef',(data->>'amountPaise')::bigint,data->>'currency');
  END IF;

  -- The service computes fees from its authenticated policy snapshot. A
  -- concurrent policy change invalidates the entire statement, including the order.
  SELECT * INTO policy FROM app.fee_policies p WHERE p.gateway=provider
    AND p.effective_from<=now() ORDER BY p.effective_from DESC LIMIT 1;
  IF NOT FOUND OR policy.id IS DISTINCT FROM data->>'feePolicyId'
    OR policy.fee_bps IS DISTINCT FROM (data#>>'{rates,feeBps}')::integer
    OR policy.tax_bps IS DISTINCT FROM (data#>>'{rates,taxBps}')::integer THEN
    RAISE EXCEPTION 'Fee policy changed' USING ERRCODE='40001';
  END IF;

  INSERT INTO app.attempts(id,order_id,attempt_no,gateway,status,fee_policy_id,
      expected_fee,expected_tax,correlation_id,burst_id)
    VALUES(payment,parent,ordinal,provider,'CREATED',policy.id,
      (data->>'expectedFeePaise')::bigint,(data->>'expectedTaxPaise')::bigint,
      (payload->>'correlationId')::uuid,burst);
  INSERT INTO app.dispatch_jobs(payment_id) VALUES(payment);
  INSERT INTO app.state_history(payment_id,version,from_state,to_state,event_id,occurred_at)
    VALUES(payment,1,NULL,'CREATED',event,(payload->>'occurredAt')::timestamptz);
  -- The attempt primary key fences creation. Later versions use ordered enqueue.
  INSERT INTO app.outbox(event_id,stream,sequence,topic,partition_key,payload)
    VALUES(event,stream_key,1,event_topic,payment::text,payload);
  IF burst IS NULL THEN
    INSERT INTO app.idempotency(merchant_id,scope,key_hash,request_hash,payment_id,response)
      VALUES(merchant,identity_key->>'scope',identity_key->>'keyHash',identity_key->>'digest',payment,admission);
  END IF;
  RETURN admission;
END;
$$;
REVOKE ALL ON FUNCTION app.admit_attempt FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.admit_attempt TO payments;
