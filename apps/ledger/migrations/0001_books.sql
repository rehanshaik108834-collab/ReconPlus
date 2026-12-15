CREATE TABLE app.accounts (
  id text PRIMARY KEY,
  code text NOT NULL,
  scope text NOT NULL,
  category text NOT NULL CHECK (category IN ('ASSET','REVENUE','EXPENSE')),
  currency text NOT NULL DEFAULT 'INR' CHECK (currency='INR'),
  UNIQUE(code,scope,currency),
  UNIQUE(id,currency)
);
INSERT INTO app.accounts(id,code,scope,category) VALUES
 ('RECEIVABLE:MOCK_RAZORPAY','RECEIVABLE','MOCK_RAZORPAY','ASSET'),
 ('RECEIVABLE:MOCK_STRIPE','RECEIVABLE','MOCK_STRIPE','ASSET'),
 ('SALES','SALES','GLOBAL','REVENUE'),
 ('PROCESSING_FEE','PROCESSING_FEE','GLOBAL','EXPENSE'),
 ('FEE_TAX','FEE_TAX','GLOBAL','EXPENSE');

CREATE TABLE app.journals (
  id uuid PRIMARY KEY,
  business_key text NOT NULL UNIQUE,
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  kind text NOT NULL CHECK (kind IN ('CAPTURE','CHARGES')),
  consumer text NOT NULL DEFAULT 'ledger.payments.v1' CHECK (consumer='ledger.payments.v1'),
  source_id uuid NOT NULL,
  payment_id uuid NOT NULL,
  gateway text NOT NULL CHECK (gateway IN ('MOCK_RAZORPAY','MOCK_STRIPE')),
  provider_id text NOT NULL,
  currency text NOT NULL DEFAULT 'INR' CHECK (currency='INR'),
  effective_at timestamptz NOT NULL,
  recorded_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  sealed boolean NOT NULL DEFAULT false,
  UNIQUE(id,currency),
  UNIQUE(kind,payment_id),
  UNIQUE(kind,gateway,provider_id),
  FOREIGN KEY (consumer,source_id) REFERENCES app.inbox(consumer,event_id),
  CHECK (business_key=kind||':'||payment_id::text)
);
CREATE INDEX journals_page ON app.journals(effective_at DESC,id DESC);
CREATE INDEX journals_by_payment ON app.journals(payment_id,effective_at);
CREATE TABLE app.postings (
  journal_id uuid NOT NULL,
  line_no smallint NOT NULL CHECK (line_no>0),
  account_id text NOT NULL,
  currency text NOT NULL DEFAULT 'INR',
  side text NOT NULL CHECK(side IN ('DEBIT','CREDIT')),
  amount bigint NOT NULL CHECK (amount>0),
  PRIMARY KEY(journal_id,line_no),
  UNIQUE(journal_id,account_id),
  FOREIGN KEY(journal_id,currency) REFERENCES app.journals(id,currency),
  FOREIGN KEY(account_id,currency) REFERENCES app.accounts(id,currency)
);
CREATE INDEX account_activity ON app.postings(account_id,journal_id);

-- Headers must be created, filled and sealed within a single transaction.
CREATE FUNCTION app.guard_journal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' OR OLD.sealed OR NOT NEW.sealed OR
     (to_jsonb(NEW)-'sealed') IS DISTINCT FROM (to_jsonb(OLD)-'sealed') THEN
    RAISE EXCEPTION 'Journal is immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER immutable_header BEFORE UPDATE OR DELETE ON app.journals
  FOR EACH ROW EXECUTE FUNCTION app.guard_journal();

CREATE FUNCTION app.guard_posting() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP<>'INSERT' OR NOT EXISTS (
    SELECT FROM app.journals WHERE id=NEW.journal_id AND NOT sealed
  ) THEN
    RAISE EXCEPTION 'Posting is immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER immutable_line BEFORE INSERT OR UPDATE OR DELETE ON app.postings
  FOR EACH ROW EXECUTE FUNCTION app.guard_posting();

CREATE FUNCTION app.verify_journal() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  debit numeric;
  credit numeric;
  lines jsonb;
  expected jsonb;
  source jsonb;
  data jsonb;
  fee bigint;
  tax bigint;
  receivable text := 'RECEIVABLE:'||NEW.gateway;
BEGIN
  IF NOT EXISTS (SELECT FROM app.journals WHERE id=NEW.id AND sealed) THEN
    RAISE EXCEPTION 'Unsealed journal' USING ERRCODE='23514';
  END IF;
  SELECT sum(amount) FILTER (WHERE side='DEBIT'),sum(amount) FILTER (WHERE side='CREDIT'),
    jsonb_object_agg(account_id,CASE WHEN side='DEBIT' THEN amount ELSE -amount END)
    INTO debit,credit,lines FROM app.postings WHERE journal_id=NEW.id;
  IF debit IS NULL OR credit IS NULL OR debit<>credit THEN
    RAISE EXCEPTION 'Empty or unbalanced journal' USING ERRCODE='23514';
  END IF;
  SELECT payload INTO STRICT source FROM app.inbox WHERE consumer=NEW.consumer AND event_id=NEW.source_id;
  data := source->'data';
  IF (source->>'type'='Captured' AND source->>'producer'='payments'
      AND source->>'eventId'=NEW.source_id::text AND source->>'aggregateId'=NEW.payment_id::text
      AND (source->>'occurredAt')::timestamptz=NEW.effective_at
      AND data->>'status'='CAPTURED' AND data->>'paymentId'=NEW.payment_id::text
      AND data->>'gateway'=NEW.gateway AND data->>'providerId'=NEW.provider_id
      AND data->>'currency'=NEW.currency) IS NOT TRUE THEN
    RAISE EXCEPTION 'Unmatched source' USING ERRCODE='23514';
  END IF;
  fee := (data->>'expectedFeePaise')::bigint;
  tax := (data->>'expectedTaxPaise')::bigint;
  IF fee IS NULL OR tax IS NULL OR fee<0 OR tax<0 THEN
    RAISE EXCEPTION 'Invalid components' USING ERRCODE='23514';
  END IF;
  IF NEW.kind='CAPTURE' THEN
    expected := jsonb_build_object(receivable,(data->>'amountPaise')::bigint,'SALES',-(data->>'amountPaise')::bigint);
    IF fee+tax>0 AND NOT EXISTS (SELECT FROM app.journals WHERE source_id=NEW.source_id
        AND kind='CHARGES' AND payment_id=NEW.payment_id AND sealed) THEN
      RAISE EXCEPTION 'Missing charge journal' USING ERRCODE='23514';
    END IF;
  ELSE
    expected := jsonb_build_object(receivable,-(fee+tax));
    IF fee>0 THEN expected := expected||jsonb_build_object('PROCESSING_FEE',fee); END IF;
    IF tax>0 THEN expected := expected||jsonb_build_object('FEE_TAX',tax); END IF;
    IF NOT EXISTS (SELECT FROM app.journals WHERE source_id=NEW.source_id
        AND kind='CAPTURE' AND payment_id=NEW.payment_id AND sealed) THEN
      RAISE EXCEPTION 'Missing capture journal' USING ERRCODE='23514';
    END IF;
  END IF;
  IF lines IS DISTINCT FROM expected THEN
    RAISE EXCEPTION 'Posting does not match source' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER balanced_journal AFTER INSERT ON app.journals
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.verify_journal();

GRANT SELECT ON app.accounts, app.journals, app.postings TO ledger;
GRANT INSERT(id,business_key,fingerprint,kind,source_id,payment_id,gateway,provider_id,effective_at),
  UPDATE(sealed) ON app.journals TO ledger;
GRANT INSERT ON app.postings TO ledger;
