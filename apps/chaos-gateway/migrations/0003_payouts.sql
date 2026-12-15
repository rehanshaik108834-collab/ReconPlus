CREATE TABLE app.transfer_instructions (
 id uuid PRIMARY KEY, payout_ref text NOT NULL, gateway text NOT NULL, transfer_ref text NOT NULL UNIQUE,
 business_date date NOT NULL, intended_paise bigint NOT NULL, original_lines jsonb NOT NULL,
 UNIQUE(gateway,payout_ref)
);
CREATE TABLE app.payout_manifests (
 id uuid PRIMARY KEY REFERENCES app.transfer_instructions, document jsonb NOT NULL
);
CREATE TABLE app.bank_bookings (
 id uuid PRIMARY KEY, instruction_id uuid NOT NULL UNIQUE REFERENCES app.transfer_instructions,
 document jsonb NOT NULL
);
GRANT SELECT,INSERT ON app.transfer_instructions,app.payout_manifests,app.bank_bookings TO simulator;
CREATE INDEX settlement_day ON app.provider_operations(gateway,observed_at) WHERE status IN ('CAPTURED','SUCCEEDED');
