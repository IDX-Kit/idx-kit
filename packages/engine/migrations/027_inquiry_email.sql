ALTER TABLE idx.inquiries
  ADD COLUMN email_requested boolean NOT NULL DEFAULT false,
  ADD COLUMN email_attempted_at timestamptz,
  ADD COLUMN email_sent_at timestamptz;

CREATE INDEX inquiries_unsent_email ON idx.inquiries
  ((COALESCE(email_attempted_at, received_at)), received_at, id)
  WHERE email_requested AND email_sent_at IS NULL;

CREATE FUNCTION idx.take_inquiry_emails()
RETURNS TABLE (id text, site_id text, received_at timestamptz, input jsonb)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
AS $$
  WITH due AS (
    SELECT i.id FROM idx.inquiries i
    WHERE i.email_requested AND i.email_sent_at IS NULL
      -- Leave a margin before the provider forgets the idempotency key.
      AND i.received_at > statement_timestamp() - interval '23 hours'
      AND i.received_at <= statement_timestamp() - interval '1 minute'
      -- Give another run time to finish sending its batch after commit.
      AND (i.email_attempted_at IS NULL OR i.email_attempted_at <= statement_timestamp() - interval '2 minutes')
    ORDER BY COALESCE(i.email_attempted_at, i.received_at), i.received_at, i.id
    LIMIT 10 FOR UPDATE SKIP LOCKED
  )
  UPDATE idx.inquiries i SET email_attempted_at = statement_timestamp()
  FROM due WHERE i.id = due.id
  RETURNING i.id, i.site_id, i.received_at, jsonb_strip_nulls(jsonb_build_object(
    'listingId', i.listing_id, 'form', i.form, 'message', i.message,
    'visitor', jsonb_build_object('name', i.visitor_name, 'email', i.visitor_email, 'phone', i.visitor_phone),
    'context', i.context
  ));
$$;

CREATE FUNCTION idx.mark_inquiry_emailed(inquiry_id text) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
AS $$
  UPDATE idx.inquiries i SET email_sent_at = clock_timestamp()
  WHERE i.id = inquiry_id AND i.email_requested AND i.email_sent_at IS NULL;
$$;

REVOKE ALL ON FUNCTION idx.take_inquiry_emails(), idx.mark_inquiry_emailed(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION idx.take_inquiry_emails(), idx.mark_inquiry_emailed(text) TO idx_runtime;
GRANT SELECT (email_requested, email_sent_at) ON idx.inquiries TO idx_runtime;
