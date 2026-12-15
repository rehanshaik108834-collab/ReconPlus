CREATE TABLE app.commands (
 scope text NOT NULL, key_hash text NOT NULL, digest text NOT NULL, response jsonb NOT NULL,
 PRIMARY KEY(scope,key_hash)
);
CREATE TABLE app.movements (
 id uuid PRIMARY KEY, event_id uuid NOT NULL UNIQUE, payment_id uuid NOT NULL,
 gateway text NOT NULL, business_date date NOT NULL, provider_ref text NOT NULL, kind text NOT NULL,
 occurred_at timestamptz NOT NULL, fact jsonb NOT NULL,
 UNIQUE(gateway,kind,provider_ref)
);
CREATE INDEX movement_scope ON app.movements(gateway,business_date);
CREATE TABLE app.journal_facts (
 business_key text PRIMARY KEY, journal_id uuid NOT NULL UNIQUE, source_id uuid NOT NULL,
 fact jsonb NOT NULL, received_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE app.imports (
 id uuid PRIMARY KEY, gateway text NOT NULL, business_date date NOT NULL, kind text NOT NULL,
 source text NOT NULL, external_ref text NOT NULL, revision int NOT NULL CHECK(revision>0),
 hash text NOT NULL, original bytea NOT NULL CHECK(octet_length(original)<=10485760),
 format text NOT NULL, parser_version int NOT NULL DEFAULT 1,
 supersedes uuid REFERENCES app.imports, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 status text NOT NULL DEFAULT 'RECEIVED' CHECK(status IN ('RECEIVED','VALIDATING','READY','REJECTED')),
 errors jsonb NOT NULL DEFAULT '[]', row_count int, total numeric,
 UNIQUE(gateway,business_date,source,hash), UNIQUE(gateway,business_date,source,external_ref,revision)
);
CREATE INDEX import_due ON app.imports(created_at) WHERE status='RECEIVED';
CREATE TABLE app.payouts(
 id uuid PRIMARY KEY REFERENCES app.imports, manifest jsonb NOT NULL, transfer_ref text NOT NULL
);
CREATE TABLE app.payout_lines(
 payout_id uuid NOT NULL REFERENCES app.payouts, row_no int NOT NULL, detail jsonb NOT NULL,
 PRIMARY KEY(payout_id,row_no)
);
CREATE TABLE app.bank_transactions(
 id uuid PRIMARY KEY, account_ref text NOT NULL, bank_tx_ref text NOT NULL,
 transfer_ref text NOT NULL, booking jsonb NOT NULL, import_id uuid NOT NULL REFERENCES app.imports,
 receipt_event uuid UNIQUE, UNIQUE(account_ref,bank_tx_ref)
);
CREATE INDEX bank_reference ON app.bank_transactions(transfer_ref);
CREATE TABLE app.bank_rows(
 import_id uuid NOT NULL REFERENCES app.imports,row_no int NOT NULL,
 bank_id uuid NOT NULL REFERENCES app.bank_transactions,raw_hash text NOT NULL, PRIMARY KEY(import_id,row_no)
);
CREATE INDEX bank_evidence ON app.bank_rows(bank_id,import_id);
CREATE INDEX transfer_proof ON app.payouts(transfer_ref);
CREATE TABLE app.runs(
 id uuid PRIMARY KEY, gateway text NOT NULL, business_date date NOT NULL,
 cutoff timestamptz NOT NULL, rules_version integer NOT NULL DEFAULT 1, prior_id uuid REFERENCES app.runs,
 selected uuid[] NOT NULL,inputs uuid[],checkpoint jsonb,created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 status text NOT NULL DEFAULT 'QUEUED' CHECK(status IN ('QUEUED','RUNNING','WAITING','COMPLETED','FAILED')),
 next_at timestamptz NOT NULL DEFAULT now(), reason text, summary jsonb, finished_at timestamptz,
 attempts int NOT NULL DEFAULT 0,automatic boolean NOT NULL DEFAULT false
);
CREATE INDEX runs_scope ON app.runs(gateway,business_date,created_at);
CREATE FUNCTION app.guard_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.status IN ('COMPLETED','FAILED') OR
   (OLD.inputs IS NOT NULL AND (NEW.inputs IS DISTINCT FROM OLD.inputs OR NEW.checkpoint IS DISTINCT FROM OLD.checkpoint)) THEN
   RAISE EXCEPTION 'Immutable run snapshot' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER frozen_run BEFORE UPDATE ON app.runs FOR EACH ROW EXECUTE FUNCTION app.guard_snapshot();
CREATE INDEX work_due ON app.runs(next_at) WHERE status IN ('QUEUED','WAITING');
CREATE TABLE app.results (
 run_id uuid NOT NULL REFERENCES app.runs, ordinal integer NOT NULL, result jsonb NOT NULL,
 PRIMARY KEY(run_id,ordinal)
);
CREATE TABLE app.payout_matches (
 payout_id uuid PRIMARY KEY REFERENCES app.payouts,gateway text NOT NULL,payout_ref text NOT NULL,
 bank_id uuid NOT NULL UNIQUE REFERENCES app.bank_transactions,status text NOT NULL DEFAULT 'POSTING',
 digest text NOT NULL, UNIQUE(gateway,payout_ref)
);
CREATE TABLE app.allocations (
 id uuid PRIMARY KEY, movement_id uuid NOT NULL UNIQUE REFERENCES app.movements,
 payout_id uuid NOT NULL REFERENCES app.payout_matches,row_no int NOT NULL, signed_net bigint NOT NULL,
 event_id uuid NOT NULL UNIQUE, status text NOT NULL DEFAULT 'POSTING',
 FOREIGN KEY(payout_id,row_no) REFERENCES app.payout_lines, UNIQUE(payout_id,row_no)
);
CREATE TABLE app.cases (
 id uuid PRIMARY KEY, issue_key text NOT NULL UNIQUE, gateway text NOT NULL,business_date date NOT NULL,
 type text NOT NULL, state text NOT NULL DEFAULT 'OPEN', owner text, version integer NOT NULL DEFAULT 1,
 run_id uuid NOT NULL REFERENCES app.runs, evidence jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX case_scope ON app.cases(gateway,business_date,state);
CREATE TABLE app.case_events (
 case_id uuid NOT NULL REFERENCES app.cases, version integer NOT NULL, run_id uuid NOT NULL REFERENCES app.runs,
 actor text NOT NULL, action text NOT NULL, reason text NOT NULL, evidence jsonb NOT NULL,
 at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(case_id,version)
);
GRANT SELECT,INSERT ON app.commands,app.movements,app.journal_facts,app.imports,app.payouts,
 app.payout_lines,app.bank_transactions,app.bank_rows,app.runs,app.results,app.payout_matches,
 app.allocations,app.cases,app.case_events TO recon;
GRANT UPDATE(status,errors,row_count,total) ON app.imports TO recon;
GRANT UPDATE(receipt_event) ON app.bank_transactions TO recon;
CREATE INDEX pending_receipt ON app.bank_transactions(id) WHERE receipt_event IS NULL;
GRANT UPDATE(inputs,checkpoint,status,next_at,reason,summary,finished_at,attempts) ON app.runs TO recon;
GRANT UPDATE(status) ON app.payout_matches,app.allocations TO recon;
GRANT UPDATE(state,owner,version,run_id,evidence) ON app.cases TO recon;
