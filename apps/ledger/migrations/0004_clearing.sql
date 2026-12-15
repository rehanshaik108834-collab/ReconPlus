ALTER TABLE app.accounts DROP CONSTRAINT accounts_category_check,
 ADD CHECK(category IN ('ASSET','REVENUE','EXPENSE','CONTRA_REVENUE','LIABILITY'));
INSERT INTO app.accounts(id,code,scope,category) VALUES
 ('BANK','BANK','DEMO_INR','ASSET'),('UNALLOCATED','UNALLOCATED','DEMO_INR','LIABILITY');

DROP INDEX app.original_movement;
CREATE UNIQUE INDEX original_movement ON app.journals(kind,payment_id) WHERE kind IN ('CAPTURE','CHARGES');
ALTER TABLE app.journals DROP CONSTRAINT journals_check, DROP CONSTRAINT journals_consumer_check,
 ALTER COLUMN payment_id DROP NOT NULL, ALTER COLUMN gateway DROP NOT NULL,
 ADD COLUMN bank_id uuid, ADD COLUMN payout_id uuid, ADD COLUMN movement_id uuid,
 ADD CHECK (
 (kind IN ('CAPTURE','CHARGES','REFUND') AND consumer='ledger.payments.v1' AND payment_id IS NOT NULL
 AND gateway IS NOT NULL AND bank_id IS NULL AND payout_id IS NULL AND movement_id IS NULL
 AND ((kind IN ('CAPTURE','CHARGES') AND refund_id IS NULL AND reversal_of IS NULL AND business_key=kind||':'||payment_id::text)
 OR (kind='REFUND' AND refund_id IS NOT NULL AND reversal_of IS NOT NULL AND business_key='REFUND:'||refund_id::text)))
 OR (consumer='ledger.clearing.v1' AND bank_id IS NOT NULL AND refund_id IS NULL AND reversal_of IS NULL AND
 ((kind='RECEIPT' AND payment_id IS NULL AND gateway IS NULL AND movement_id IS NULL AND payout_id IS NULL AND business_key='RECEIPT:'||bank_id::text)
 OR (kind='ALLOCATION' AND payment_id IS NOT NULL AND gateway IS NOT NULL AND movement_id IS NOT NULL AND payout_id IS NOT NULL AND business_key='ALLOCATION:'||movement_id::text)))
 );
CREATE UNIQUE INDEX receipt_reference ON app.journals(provider_id) WHERE kind='RECEIPT';
CREATE INDEX bank_activity ON app.journals(bank_id) WHERE bank_id IS NOT NULL;
CREATE INDEX payout_activity ON app.journals(payout_id) WHERE payout_id IS NOT NULL;
GRANT INSERT(consumer,bank_id,payout_id,movement_id) ON app.journals TO ledger;

DROP TRIGGER balanced_journal ON app.journals;
CREATE CONSTRAINT TRIGGER balanced_journal AFTER INSERT ON app.journals
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.kind IN ('CAPTURE','CHARGES')) EXECUTE FUNCTION app.verify_journal();

CREATE FUNCTION app.verify_clearing() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
 source jsonb;
 data jsonb;
 lines jsonb;
 expected jsonb;
 booked jsonb;
 change numeric;
 gross numeric;
 allocated numeric;
BEGIN
 SELECT payload INTO STRICT source FROM app.inbox WHERE consumer=NEW.consumer AND event_id=NEW.source_id;
 data:=source->'data';
 IF (source->>'producer'='recon' AND source->>'eventId'=NEW.source_id::text AND source->>'aggregateId'=NEW.bank_id::text
 AND data->>'bankId'=NEW.bank_id::text AND data->>'currency'=NEW.currency AND
 EXISTS(SELECT FROM app.journals WHERE id=NEW.id AND sealed)) IS NOT TRUE THEN
 RAISE EXCEPTION 'Invalid clearing source' USING ERRCODE='23514';
 END IF;
 SELECT jsonb_object_agg(account_id,CASE WHEN side='DEBIT' THEN amount ELSE -amount END)
 INTO lines FROM app.postings WHERE journal_id=NEW.id;
 IF NEW.kind='RECEIPT' THEN
 change:=(data->>'signedAmountPaise')::bigint;
 IF (source->>'type'='BankCreditObserved' AND change>0 AND data->>'accountRef'='DEMO_INR' AND
 data->>'bankTxRef'=NEW.provider_id AND (data->>'bookedAt')::timestamptz=NEW.effective_at) IS NOT TRUE THEN
 RAISE EXCEPTION 'Invalid bank evidence' USING ERRCODE='23514';
 END IF;
 expected:=jsonb_build_object('BANK',change,'UNALLOCATED',-change);
 ELSE
 PERFORM pg_advisory_xact_lock(hashtextextended('allocation:'||NEW.bank_id::text,0));
 PERFORM pg_advisory_xact_lock(hashtextextended('payout:'||NEW.payout_id::text,0));
 SELECT i.payload->'data' INTO booked FROM app.journals j JOIN app.inbox i
 ON i.consumer=j.consumer AND i.event_id=j.source_id WHERE j.kind='RECEIPT' AND j.bank_id=NEW.bank_id AND j.sealed;
 change:=(data->>'signedNetPaise')::bigint;
 SELECT sum(CASE WHEN p.side='DEBIT' THEN p.amount ELSE -p.amount END) INTO gross
 FROM app.journals j JOIN app.postings p ON p.journal_id=j.id
 WHERE j.payment_id=NEW.payment_id AND j.gateway=NEW.gateway AND j.provider_id=NEW.provider_id
 AND j.sealed AND p.account_id='RECEIVABLE:'||NEW.gateway AND
 ((data->>'kind'='CAPTURE' AND j.kind IN ('CAPTURE','CHARGES') AND NEW.movement_id=j.payment_id)
 OR (data->>'kind'='REFUND' AND j.kind='REFUND' AND j.refund_id=NEW.movement_id));
 IF (source->>'type'='AllocationApproved' AND (source->>'occurredAt')::timestamptz=NEW.effective_at
 AND data->>'paymentId'=NEW.payment_id::text AND data->>'gateway'=NEW.gateway AND data->>'providerId'=NEW.provider_id
 AND data->>'movementId'=NEW.movement_id::text AND data->>'payoutId'=NEW.payout_id::text
 AND booked->>'transferRef'=data->>'transferRef' AND booked->>'signedAmountPaise'=data->>'declaredPaise'
 AND change=gross AND change<>0) IS NOT TRUE THEN
 RAISE EXCEPTION 'Unsupported allocation' USING ERRCODE='23514';
 END IF;
 IF EXISTS(SELECT FROM app.journals WHERE kind='ALLOCATION' AND
 ((bank_id=NEW.bank_id AND payout_id<>NEW.payout_id) OR (payout_id=NEW.payout_id AND bank_id<>NEW.bank_id))) THEN
 RAISE EXCEPTION 'Receipt reused' USING ERRCODE='23514';
 END IF;
 SELECT sum(CASE WHEN p.side='DEBIT' THEN p.amount ELSE -p.amount END) INTO allocated
 FROM app.journals j JOIN app.postings p ON p.journal_id=j.id
 WHERE j.bank_id=NEW.bank_id AND j.kind='ALLOCATION' AND p.account_id='UNALLOCATED';
 IF allocated>(booked->>'signedAmountPaise')::bigint THEN
 RAISE EXCEPTION 'Excess allocation' USING ERRCODE='23514';
 END IF;
 expected:=jsonb_build_object('UNALLOCATED',change,'RECEIVABLE:'||NEW.gateway,-change);
 END IF;
 IF lines IS DISTINCT FROM expected THEN RAISE EXCEPTION 'Incorrect clearing lines' USING ERRCODE='23514'; END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER balanced_clearing AFTER INSERT ON app.journals
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.kind IN ('RECEIPT','ALLOCATION')) EXECUTE FUNCTION app.verify_clearing();
