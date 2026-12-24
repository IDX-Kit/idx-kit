ALTER TABLE idx.inquiries
  ADD COLUMN form text,
  ADD COLUMN visitor_phone text,
  ALTER COLUMN listing_id DROP NOT NULL,
  ALTER COLUMN visitor_email DROP NOT NULL,
  ALTER COLUMN message DROP NOT NULL,
  ADD CONSTRAINT inquiries_contact_present
    CHECK (visitor_email IS NOT NULL OR visitor_phone IS NOT NULL);
