CREATE TABLE app.failed_deliveries (
  id uuid PRIMARY KEY,
  ordinal bigint GENERATED ALWAYS AS IDENTITY,
  consumer text NOT NULL,
  topic text NOT NULL,
  partition_no integer NOT NULL,
  source_offset bigint NOT NULL,
  source_event_id uuid,
  payment_id uuid,
  message_key bytea,
  raw_value bytea,
  code text NOT NULL,
  status text NOT NULL CHECK (status IN ('RETRY','QUARANTINED','RESOLVED')),
  history jsonb NOT NULL,
  next_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  resolved_at timestamptz,
  UNIQUE(consumer,topic,partition_no,source_offset)
);
CREATE INDEX blocked_payment ON app.failed_deliveries(payment_id,ordinal)
 WHERE status <> 'RESOLVED';
CREATE TABLE app.replay_requests (
  id uuid PRIMARY KEY,
  failure_id uuid NOT NULL REFERENCES app.failed_deliveries,
  actor text NOT NULL,
  reason text NOT NULL,
  key_hash text NOT NULL,
  result text NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(failure_id,actor,key_hash)
);
GRANT SELECT, INSERT ON app.failed_deliveries, app.replay_requests TO ledger;
GRANT UPDATE(code,status,history,next_at,resolved_at) ON app.failed_deliveries TO ledger;
