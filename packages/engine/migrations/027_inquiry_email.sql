ALTER TABLE idx.inquiries
  ADD COLUMN email_requested boolean NOT NULL DEFAULT false,
  ADD COLUMN email_sent_at timestamptz;

CREATE INDEX inquiries_unsent_email ON idx.inquiries (received_at, id)
  WHERE email_requested AND email_sent_at IS NULL;

-- Keep direct reads of visitor details restricted to the database owner.
CREATE FUNCTION idx.pending_inquiry_emails()
RETURNS TABLE (id text, site_id text, received_at timestamptz, input jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $$
  SELECT i.id, i.site_id, i.received_at, jsonb_strip_nulls(jsonb_build_object(
    'listingId', i.listing_id, 'form', i.form, 'message', i.message,
    'visitor', jsonb_build_object('name', i.visitor_name, 'email', i.visitor_email, 'phone', i.visitor_phone),
    'context', i.context
  ))
  FROM idx.inquiries i
  WHERE i.email_requested AND i.email_sent_at IS NULL
    -- Leave a margin before the provider forgets the idempotency key.
    AND i.received_at > now() - interval '23 hours'
    AND i.received_at <= now() - interval '1 minute'
  ORDER BY i.received_at, i.id LIMIT 10;
$$;

REVOKE ALL ON FUNCTION idx.pending_inquiry_emails() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION idx.pending_inquiry_emails() TO idx_runtime;
GRANT SELECT (email_requested, email_sent_at) ON idx.inquiries TO idx_runtime;
GRANT UPDATE (email_sent_at) ON idx.inquiries TO idx_runtime;
