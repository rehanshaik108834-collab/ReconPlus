-- Keep posting triggers, sealing and deferred checks in the caller's transaction.
CREATE FUNCTION app.post_payment_journal(
  journal uuid, business text, fingerprint_hash text, journal_kind text,
  source uuid, payment uuid, provider text, provider_ref text,
  effective timestamptz, refund uuid, reversal uuid, lines jsonb
) RETURNS timestamptz LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE recorded timestamptz;
BEGIN
  INSERT INTO app.journals(id,business_key,fingerprint,kind,source_id,payment_id,
      gateway,provider_id,effective_at,refund_id,reversal_of)
    VALUES(journal,business,fingerprint_hash,journal_kind,source,payment,
      provider,provider_ref,effective,refund,reversal)
    RETURNING recorded_at INTO recorded;
  INSERT INTO app.postings(journal_id,line_no,account_id,side,amount)
    SELECT journal,ordinality,item->>'accountId',item->>'side',(item->>'amountPaise')::bigint
    FROM jsonb_array_elements(lines) WITH ORDINALITY AS p(item,ordinality);
  UPDATE app.journals SET sealed=true WHERE id=journal;
  RETURN recorded;
END;
$$;
REVOKE ALL ON FUNCTION app.post_payment_journal FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.post_payment_journal TO ledger;
