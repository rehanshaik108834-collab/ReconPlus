ALTER TABLE app.dispatch_jobs
  ADD COLUMN pending_since timestamptz,
  ADD COLUMN poll_after timestamptz,
  ADD COLUMN polls integer NOT NULL DEFAULT 0 CHECK (polls >= 0);
UPDATE app.dispatch_jobs j
SET pending_since=h.occurred_at, poll_after=h.occurred_at+interval '60 seconds'
FROM app.state_history h JOIN app.attempts a ON a.id=h.payment_id
WHERE h.payment_id=j.payment_id AND h.to_state='PENDING' AND a.status='PENDING';
CREATE INDEX poll_due ON app.dispatch_jobs(poll_after,payment_id)
 WHERE completed_at IS NOT NULL AND poll_after IS NOT NULL;

CREATE TABLE app.provider_pauses (
  gateway text PRIMARY KEY,
  until_at timestamptz NOT NULL
);
CREATE TABLE app.lookup_history (
  id uuid PRIMARY KEY,
  payment_id uuid NOT NULL REFERENCES app.attempts,
  checked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  outcome text NOT NULL,
  evidence jsonb
);
CREATE INDEX lookup_by_attempt ON app.lookup_history(payment_id,checked_at);
GRANT SELECT,INSERT,UPDATE ON app.provider_pauses TO payments;
GRANT SELECT,INSERT ON app.lookup_history TO payments;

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
GRANT SELECT, INSERT ON app.failed_deliveries, app.replay_requests TO payments;
GRANT UPDATE(code,status,history,next_at,resolved_at) ON app.failed_deliveries TO payments;
