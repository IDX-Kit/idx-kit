ALTER TABLE idx.inquiries
  ADD COLUMN email_requested boolean NOT NULL DEFAULT false,
  ADD COLUMN email_sent_at timestamptz;

CREATE INDEX inquiries_unsent_email ON idx.inquiries (received_at, id)
  WHERE email_requested AND email_sent_at IS NULL;

GRANT UPDATE (email_sent_at) ON idx.inquiries TO idx_runtime;
