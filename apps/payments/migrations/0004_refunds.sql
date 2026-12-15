-- Keep capture history immutable while sequencing refunds on the same outbox stream.
ALTER TABLE app.attempts ADD COLUMN refund_sequence bigint NOT NULL DEFAULT 3 CHECK(refund_sequence>=3);
GRANT UPDATE(refund_sequence) ON app.attempts TO payments;

CREATE TABLE app.refunds (
  id uuid PRIMARY KEY,
  payment_id uuid NOT NULL REFERENCES app.attempts,
  merchant_ref text NOT NULL,
  key_hash text NOT NULL,
  correlation_id uuid NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 256),
  amount_paise bigint NOT NULL CHECK (amount_paise>0),
  gateway text NOT NULL,
  provider_id text,
  status text NOT NULL DEFAULT 'REQUESTED',
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  next_at timestamptz NOT NULL DEFAULT now(),
  lease_token uuid,
  lease_until timestamptz,
  runs integer NOT NULL DEFAULT 0,
  evidence jsonb,
  review_reason text,
  UNIQUE(payment_id,merchant_ref),
  UNIQUE(payment_id,key_hash),
  UNIQUE(gateway,provider_id),
  CHECK ((lease_token IS NULL)=(lease_until IS NULL)),
  CHECK ((status='REQUESTED' AND version=1 AND provider_id IS NULL)
      OR (status='PENDING' AND version=2)
      OR (status IN ('FAILED','SUCCEEDED') AND version=3 AND provider_id IS NOT NULL))
);
CREATE INDEX refunds_due ON app.refunds(next_at,id) WHERE status IN ('REQUESTED','PENDING');

CREATE TABLE app.refund_history (
  refund_id uuid NOT NULL REFERENCES app.refunds,
  version integer NOT NULL,
  from_state text,
  to_state text NOT NULL,
  event_id uuid NOT NULL UNIQUE,
  occurred_at timestamptz NOT NULL,
  PRIMARY KEY(refund_id,version)
);

CREATE FUNCTION app.guard_refund() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE gross bigint;
BEGIN
  IF TG_OP='UPDATE' THEN
    IF (OLD.provider_id IS NOT NULL AND NEW.provider_id IS DISTINCT FROM OLD.provider_id)
       OR (NEW.status<>OLD.status AND NEW.version<>OLD.version+1) THEN
      RAISE EXCEPTION 'Invalid refund transition' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
  SELECT o.amount_paise INTO gross FROM app.attempts a JOIN app.orders o ON o.id=a.order_id
    WHERE a.id=NEW.payment_id AND a.status='CAPTURED' AND a.gateway=NEW.gateway
      AND a.provider_id IS NOT NULL AND a.review_reason IS NULL AND o.status='PAID' FOR UPDATE OF a;
  IF gross IS NULL OR NEW.status<>'REQUESTED' OR
     NEW.amount_paise+(SELECT coalesce(sum(amount_paise),0) FROM app.refunds
        WHERE payment_id=NEW.payment_id AND status<>'FAILED')>gross THEN
    RAISE EXCEPTION 'Refund exceeds available capture' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER refund_guard BEFORE INSERT OR UPDATE ON app.refunds
 FOR EACH ROW EXECUTE FUNCTION app.guard_refund();
GRANT SELECT,INSERT ON app.refunds,app.refund_history TO payments;
GRANT UPDATE(provider_id,status,version,next_at,lease_token,lease_until,runs,evidence,review_reason)
 ON app.refunds TO payments;
