CREATE TABLE app.scenarios (
  id uuid PRIMARY KEY,
  rules jsonb NOT NULL,
  offset_ms bigint NOT NULL DEFAULT 0 CHECK (offset_ms BETWEEN 0 AND 604800000)
);

CREATE TABLE app.chaos_commands (
  action text NOT NULL,
  key text NOT NULL,
  input jsonb NOT NULL,
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(action, key)
);

CREATE TABLE app.provider_operations (
  request_ref uuid PRIMARY KEY,
  provider_id text NOT NULL UNIQUE,
  gateway text NOT NULL CHECK (gateway IN ('MOCK_RAZORPAY','MOCK_STRIPE')),
  order_ref text NOT NULL,
  amount_paise bigint NOT NULL CHECK (amount_paise > 0),
  currency text NOT NULL CHECK (currency = 'INR'),
  scenario_id uuid REFERENCES app.scenarios,
  status text NOT NULL CHECK (status IN ('CAPTURED','FAILED')),
  observed_at timestamptz NOT NULL
);

CREATE TABLE app.deliveries (
  event_id uuid NOT NULL,
  copy integer NOT NULL CHECK(copy >= 0),
  request_ref uuid NOT NULL REFERENCES app.provider_operations,
  kind text NOT NULL CHECK (kind IN ('CAPTURED','FAILED','PENDING')),
  due_at timestamptz NOT NULL,
  state text NOT NULL CHECK (state IN ('QUEUED','DROPPED','SENT','EXHAUSTED')),
  attempts integer NOT NULL DEFAULT 0,
  lease_token uuid,
  lease_until timestamptz,
  retry_at timestamptz,
  http_status integer,
  PRIMARY KEY(event_id,copy),
  UNIQUE(request_ref,kind,copy)
);
CREATE INDEX deliveries_due ON app.deliveries(due_at) WHERE state='QUEUED';

GRANT SELECT, INSERT ON app.scenarios, app.chaos_commands, app.provider_operations, app.deliveries TO simulator;
GRANT UPDATE(offset_ms) ON app.scenarios TO simulator;
GRANT UPDATE(state, attempts, lease_token, lease_until, retry_at, http_status) ON app.deliveries TO simulator;
