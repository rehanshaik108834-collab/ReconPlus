-- The idempotency check looks up a provider movement without a journal kind.
CREATE INDEX journals_by_provider ON app.journals(gateway,provider_id)
  WHERE consumer='ledger.payments.v1';
