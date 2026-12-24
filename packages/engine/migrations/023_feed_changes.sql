DROP TABLE idx.feed_scan_positions, idx.listing_scan_stamps, idx.feed_sync_outcomes;
DROP FUNCTION idx.renew_feed_freshness(text, timestamptz);
ALTER TABLE idx.feeds DROP COLUMN freshness_seconds, DROP COLUMN expires_at;
ALTER TABLE idx.source_mappings ADD COLUMN checked_at timestamptz;

-- No updater is in use. Keep listing identities and the API's read columns.
DELETE FROM idx.feed_sync_positions;
ALTER TABLE idx.feed_sync_positions
  DROP COLUMN pending_mark, DROP COLUMN next_link,
  DROP COLUMN record_state, DROP COLUMN record_counts,
  ADD COLUMN ids_checked_at timestamptz;
ALTER TABLE idx.feed_sync_positions RENAME COLUMN completed_mark TO change_time;
