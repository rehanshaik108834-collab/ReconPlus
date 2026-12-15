ALTER TABLE app.accounts DROP CONSTRAINT accounts_category_check,
 ADD CHECK (category IN ('ASSET','REVENUE','EXPENSE','CONTRA_REVENUE'));
INSERT INTO app.accounts(id,code,scope,category)
 VALUES ('SALES_RETURNS','SALES_RETURNS','GLOBAL','CONTRA_REVENUE');

ALTER TABLE app.journals DROP CONSTRAINT journals_kind_check,
 DROP CONSTRAINT journals_kind_payment_id_key, DROP CONSTRAINT journals_check,
 ADD COLUMN refund_id uuid UNIQUE, ADD COLUMN reversal_of uuid REFERENCES app.journals(id),
 ADD CHECK ((kind IN ('CAPTURE','CHARGES') AND refund_id IS NULL AND reversal_of IS NULL
             AND business_key=kind||':'||payment_id::text)
         OR (kind='REFUND' AND refund_id IS NOT NULL AND reversal_of IS NOT NULL
             AND business_key='REFUND:'||refund_id::text));
CREATE UNIQUE INDEX original_movement ON app.journals(kind,payment_id) WHERE kind<>'REFUND';
CREATE INDEX returned_against ON app.journals(reversal_of) WHERE kind='REFUND';
GRANT INSERT(refund_id,reversal_of) ON app.journals TO ledger;

CREATE FUNCTION app.verify_refund() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  source jsonb;
  data jsonb;
  original jsonb;
  gross bigint;
  amount_returned bigint;
  total numeric;
  lines jsonb;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('return:'||NEW.payment_id::text,0));
  IF NOT EXISTS (SELECT FROM app.journals WHERE id=NEW.id AND sealed) THEN
    RAISE EXCEPTION 'Unsealed refund' USING ERRCODE='23514';
  END IF;
  SELECT payload INTO STRICT source FROM app.inbox WHERE consumer=NEW.consumer AND event_id=NEW.source_id;
  data := source->'data';
  SELECT i.payload->'data',p.amount INTO original,gross FROM app.journals c
    JOIN app.inbox i ON i.consumer=c.consumer AND i.event_id=c.source_id
    JOIN app.postings p ON p.journal_id=c.id AND p.account_id='SALES'
    WHERE c.id=NEW.reversal_of AND c.kind='CAPTURE' AND c.sealed
      AND c.payment_id=NEW.payment_id AND c.currency=NEW.currency AND c.gateway=NEW.gateway
      AND c.provider_id=data->>'chargeProviderId' AND c.provider_id<>NEW.provider_id
      AND c.effective_at<=NEW.effective_at;
  amount_returned := (data->>'amountPaise')::bigint;
  IF (gross IS NOT NULL AND amount_returned>0 AND source->>'type'='RefundSucceeded'
      AND source->>'producer'='payments' AND source->>'aggregateType'='attempt'
      AND source->>'eventId'=NEW.source_id::text AND source->>'aggregateId'=NEW.payment_id::text
      AND (source->>'occurredAt')::timestamptz=NEW.effective_at
      AND data->>'status'='SUCCEEDED' AND data->>'paymentId'=NEW.payment_id::text
      AND data->>'refundId'=NEW.refund_id::text AND data->>'providerId'=NEW.provider_id
      AND data->>'gateway'=NEW.gateway AND data->>'currency'=NEW.currency
      AND data->>'orderId'=original->>'orderId' AND data->>'merchantId'=original->>'merchantId'
      AND data->>'orderRef'=original->>'orderRef' AND data->>'signedGrossPaise'=(-amount_returned)::text) IS NOT TRUE THEN
    RAISE EXCEPTION 'Unmatched refund source or capture' USING ERRCODE='23514';
  END IF;
  SELECT jsonb_object_agg(account_id,CASE WHEN side='DEBIT' THEN amount ELSE -amount END)
    INTO lines FROM app.postings WHERE journal_id=NEW.id;
  IF lines IS DISTINCT FROM jsonb_build_object('SALES_RETURNS',amount_returned,'RECEIVABLE:'||NEW.gateway,-amount_returned) THEN
    RAISE EXCEPTION 'Incorrect refund lines' USING ERRCODE='23514';
  END IF;
  SELECT sum(p.amount) INTO total FROM app.journals j JOIN app.postings p ON p.journal_id=j.id
    WHERE j.kind='REFUND' AND j.reversal_of=NEW.reversal_of AND p.account_id='SALES_RETURNS';
  IF total>gross THEN
    RAISE EXCEPTION 'Refunds exceed capture' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER balanced_journal ON app.journals;
CREATE CONSTRAINT TRIGGER balanced_journal AFTER INSERT ON app.journals
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.kind<>'REFUND') EXECUTE FUNCTION app.verify_journal();
CREATE CONSTRAINT TRIGGER balanced_refund AFTER INSERT ON app.journals
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.kind='REFUND') EXECUTE FUNCTION app.verify_refund();
