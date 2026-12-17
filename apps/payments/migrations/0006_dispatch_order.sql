-- Match the queue's deterministic tie-breaker so a claim can stop at its first eligible row.
CREATE INDEX dispatch_order ON app.dispatch_jobs(next_at,payment_id) WHERE completed_at IS NULL;
DROP INDEX app.dispatch_due;
