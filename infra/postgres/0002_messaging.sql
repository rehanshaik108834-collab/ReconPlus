CREATE TABLE app.inbox (
  consumer text NOT NULL CHECK (consumer <> ''),
  event_id uuid NOT NULL,
  payload jsonb NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, event_id)
);

CREATE TABLE app.outbox (
  event_id uuid PRIMARY KEY,
  stream text NOT NULL CHECK (stream <> ''),
  sequence bigint NOT NULL CHECK (sequence > 0),
  topic text NOT NULL CHECK (topic <> ''),
  partition_key text NOT NULL CHECK (partition_key <> ''),
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  available_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  lease_token uuid,
  lease_until timestamptz,
  published_at timestamptz,
  UNIQUE (stream, sequence),
  CHECK ((lease_token IS NULL) = (lease_until IS NULL))
);
CREATE INDEX outbox_due ON app.outbox (available_at, created_at) WHERE published_at IS NULL;
CREATE INDEX outbox_stream_pending ON app.outbox (stream, sequence) WHERE published_at IS NULL;

CREATE TABLE app.worker_leases (
  resource text PRIMARY KEY CHECK (resource <> ''),
  token uuid NOT NULL,
  expires_at timestamptz NOT NULL
);

DO $$
DECLARE
  runtime_role text := regexp_replace(current_database(), '_db$', '');
BEGIN
  EXECUTE format('GRANT SELECT, INSERT ON app.inbox, app.outbox TO %I', runtime_role);
  EXECUTE format('GRANT UPDATE (attempts, available_at, lease_token, lease_until, published_at) ON app.outbox TO %I', runtime_role);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE ON app.worker_leases TO %I', runtime_role);
END $$;
