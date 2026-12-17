-- Acknowledge only after the receipt and its event, or the replay evidence, commit.
CREATE FUNCTION app.archive_webhook(
  envelope jsonb, event_stream text, event_topic text, routing_key text,
  body bytea, digest text, signing_key text, signed_at bigint
) RETURNS TABLE(receipt_id uuid, conflict boolean)
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE
  normalized_body jsonb := (envelope->'data') - 'receiptId';
  provider text := normalized_body->>'gateway';
  external_id uuid := (normalized_body->>'eventId')::uuid;
  candidate uuid := (envelope->>'eventId')::uuid;
  original_hash text;
BEGIN
  INSERT INTO app.receipts(gateway,provider_event_id,id,raw_bytes,payload_hash,key_id,signature_time,normalized)
    VALUES(provider,external_id,candidate,body,digest,signing_key,to_timestamp(signed_at),normalized_body)
    ON CONFLICT (gateway,provider_event_id) DO NOTHING;
  IF FOUND THEN
    -- A receipt is immutable and has exactly one outbox event, fenced by its primary key.
    INSERT INTO app.outbox(event_id,stream,sequence,topic,partition_key,payload)
      VALUES(candidate,event_stream,1,event_topic,routing_key,envelope);
    RETURN QUERY SELECT candidate,false;
    RETURN;
  END IF;

  -- A separate read sees the winner after a concurrent insert at READ COMMITTED.
  SELECT r.id,r.payload_hash INTO STRICT receipt_id,original_hash
    FROM app.receipts r WHERE r.gateway=provider AND r.provider_event_id=external_id;
  conflict := original_hash IS DISTINCT FROM digest;
  IF conflict THEN
    INSERT INTO app.delivery_conflicts(receipt_id,observed_hash,reason)
      VALUES(receipt_id,digest,'EVENT_ID_REUSED') ON CONFLICT DO NOTHING;
  ELSE
    INSERT INTO app.receipt_replays(receipt_id) VALUES(receipt_id)
      ON CONFLICT ON CONSTRAINT receipt_replays_pkey DO UPDATE
      SET duplicates=receipt_replays.duplicates+1,last_received_at=clock_timestamp();
  END IF;
  RETURN NEXT;
END;
$$;
REVOKE ALL ON FUNCTION app.archive_webhook FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.archive_webhook TO intake;
