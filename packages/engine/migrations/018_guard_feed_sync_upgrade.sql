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

-- Presence stamps cover unchanged records as well as restrictions.
ALTER TABLE idx.source_mappings ADD COLUMN restriction_scan_number bigint;
