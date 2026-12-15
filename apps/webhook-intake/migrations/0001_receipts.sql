CREATE TABLE app.receipts (
  id uuid PRIMARY KEY,
  gateway text NOT NULL CHECK (gateway IN ('MOCK_RAZORPAY','MOCK_STRIPE')),
  provider_event_id uuid NOT NULL,
  raw_bytes bytea NOT NULL CHECK (octet_length(raw_bytes) BETWEEN 1 AND 16384),
  payload_hash text NOT NULL,
  key_id text NOT NULL,
  signature_time timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  normalized jsonb NOT NULL,
  UNIQUE(gateway,provider_event_id)
);
CREATE TABLE app.delivery_conflicts (
  receipt_id uuid NOT NULL REFERENCES app.receipts,
  observed_hash text NOT NULL,
  observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  reason text NOT NULL,
  PRIMARY KEY(receipt_id,observed_hash)
);
CREATE TABLE app.receipt_replays (
  receipt_id uuid PRIMARY KEY REFERENCES app.receipts,
  duplicates bigint NOT NULL DEFAULT 1,
  last_received_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
GRANT SELECT,INSERT ON app.receipts,app.delivery_conflicts,app.receipt_replays TO intake;
GRANT UPDATE(duplicates,last_received_at) ON app.receipt_replays TO intake;
