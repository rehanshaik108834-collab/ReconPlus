ALTER TABLE app.failed_deliveries ADD COLUMN source_event_id uuid;
CREATE INDEX audit_correlation ON app.audit_events(correlation_id,id DESC);
CREATE INDEX failures_page ON app.failed_deliveries(created_at DESC,id DESC);
