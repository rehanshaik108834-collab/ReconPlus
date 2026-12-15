CREATE TABLE app.merchants (
  id text PRIMARY KEY,
  credential_hash text NOT NULL UNIQUE,
  enabled boolean NOT NULL DEFAULT true
);

CREATE TABLE app.orders (
  id uuid PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES app.merchants,
  order_ref text NOT NULL,
  amount_paise bigint NOT NULL CHECK (amount_paise>0),
  currency text NOT NULL CHECK (currency='INR'),
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','PAID','CANCELLED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(merchant_id, order_ref)
);

CREATE TABLE app.fee_policies (
  id text PRIMARY KEY,
  gateway text NOT NULL CHECK (gateway IN ('MOCK_RAZORPAY','MOCK_STRIPE')),
  effective_from timestamptz NOT NULL DEFAULT now(),
  fee_bps integer NOT NULL CHECK (fee_bps BETWEEN 0 AND 10000),
  tax_bps integer NOT NULL CHECK (tax_bps BETWEEN 0 AND 10000),
  UNIQUE(gateway, effective_from)
);
INSERT INTO app.fee_policies(id,gateway,fee_bps,tax_bps)
VALUES ('upi-demo-v1','MOCK_RAZORPAY',200,1800),('card-demo-v1','MOCK_STRIPE',200,1800);

CREATE TABLE app.attempts (
  id uuid PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES app.orders,
  attempt_no integer NOT NULL CHECK(attempt_no>0),
  gateway text NOT NULL,
  provider_id text,
  status text NOT NULL CHECK(status IN ('CREATED','PENDING','CAPTURED','FAILED')),
  version integer NOT NULL DEFAULT 1 CHECK(version>0),
  fee_policy_id text NOT NULL REFERENCES app.fee_policies,
  expected_fee bigint NOT NULL CHECK(expected_fee>=0),
  expected_tax bigint NOT NULL CHECK(expected_tax>=0),
  correlation_id uuid NOT NULL,
  review_reason text,
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(order_id,attempt_no),
  UNIQUE(gateway,provider_id)
);
CREATE UNIQUE INDEX one_live_attempt ON app.attempts(order_id) WHERE status<>'FAILED';
CREATE INDEX attempt_page ON app.attempts(created_at DESC,id DESC);

CREATE TABLE app.dispatch_jobs (
  payment_id uuid PRIMARY KEY REFERENCES app.attempts,
  runs integer NOT NULL DEFAULT 0,
  next_at timestamptz NOT NULL DEFAULT now(),
  lease_token uuid,
  lease_until timestamptz,
  last_error text,
  evidence jsonb,
  completed_at timestamptz,
  CHECK ((lease_token IS NULL)=(lease_until IS NULL))
);
CREATE INDEX dispatch_due ON app.dispatch_jobs(next_at) WHERE completed_at IS NULL;

CREATE TABLE app.state_history (
  payment_id uuid NOT NULL REFERENCES app.attempts,
  version integer NOT NULL,
  from_state text,
  to_state text NOT NULL,
  event_id uuid NOT NULL UNIQUE,
  occurred_at timestamptz NOT NULL,
  PRIMARY KEY(payment_id,version)
);
CREATE TABLE app.idempotency (
  merchant_id text NOT NULL REFERENCES app.merchants,
  scope text NOT NULL,
  key_hash text NOT NULL,
  request_hash text NOT NULL,
  payment_id uuid NOT NULL REFERENCES app.attempts,
  response jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(merchant_id,scope,key_hash)
);

GRANT SELECT ON app.merchants,app.fee_policies TO payments;
GRANT SELECT,INSERT ON app.orders,app.attempts,app.dispatch_jobs,app.state_history,app.idempotency TO payments;
GRANT UPDATE(status) ON app.orders TO payments;
GRANT UPDATE(status,version,provider_id,updated_at,review_reason) ON app.attempts TO payments;
GRANT UPDATE ON app.dispatch_jobs TO payments;
