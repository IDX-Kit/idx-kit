-- Seeding writes fixtures directly and never creates a sync checkpoint.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM idx.feed_sync_positions) OR
     EXISTS (SELECT 1 FROM idx.feed_scan_positions) THEN
    RAISE EXCEPTION 'Create a new database and load the feed again.'
      USING ERRCODE = 'P0018';
  END IF;
END
$$;

ALTER TABLE idx.source_mappings ADD COLUMN restriction_held_at timestamptz;
ALTER TABLE idx.feed_scan_positions
  ADD COLUMN started_at timestamptz NOT NULL DEFAULT statement_timestamp();
