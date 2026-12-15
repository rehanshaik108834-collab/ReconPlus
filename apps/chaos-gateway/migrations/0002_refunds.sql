ALTER TABLE app.provider_operations
 ADD COLUMN charge_provider_id text REFERENCES app.provider_operations(provider_id),
 DROP CONSTRAINT provider_operations_status_check,
 ADD CHECK ((charge_provider_id IS NULL AND status IN ('CAPTURED','FAILED'))
         OR (charge_provider_id IS NOT NULL AND status IN ('SUCCEEDED','FAILED')));
CREATE INDEX successful_returns ON app.provider_operations(charge_provider_id) WHERE status='SUCCEEDED';
ALTER TABLE app.deliveries DROP CONSTRAINT deliveries_kind_check,
 ADD CHECK (kind IN ('CAPTURED','FAILED','PENDING','REFUND_SUCCEEDED','REFUND_FAILED','REFUND_PENDING'));
