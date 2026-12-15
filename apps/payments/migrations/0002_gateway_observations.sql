CREATE TABLE app.gateway_observations (
  receipt_id uuid PRIMARY KEY,
  request_ref uuid NOT NULL,
  gateway text NOT NULL,
  provider_event_id uuid NOT NULL,
  verdict text NOT NULL,
  observed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX observations_by_request ON app.gateway_observations(request_ref, observed_at);
GRANT SELECT, INSERT ON app.gateway_observations TO payments;
