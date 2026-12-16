CREATE TABLE app.demo_bursts (
  id uuid PRIMARY KEY,
  command_key text UNIQUE NOT NULL,
  scenario_id uuid NOT NULL,
  gateway text NOT NULL CHECK (gateway IN ('MOCK_RAZORPAY','MOCK_STRIPE')),
  size integer NOT NULL CHECK (size BETWEEN 1 AND 100),
  hold_first boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE app.attempts ADD COLUMN burst_id uuid REFERENCES app.demo_bursts;
CREATE INDEX attempts_by_burst ON app.attempts(burst_id) WHERE burst_id IS NOT NULL;
GRANT SELECT,INSERT ON app.demo_bursts TO payments;
