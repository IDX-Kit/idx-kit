-- Older traversals did not distinguish invalid revisions from invalid facts,
-- and scans could accept future revisions. Replay unfinished work on upgrade.
UPDATE idx.feed_sync_positions
SET version = version + 1, next_link = NULL, pending_mark = NULL,
  record_state = 'empty', record_counts = NULL
WHERE next_link IS NOT NULL;

-- These writers could store a future revision on a page before the scan ended.
-- Keep identities and facts, and discard the untrustworthy ordering information.
WITH reset AS (
  UPDATE idx.source_mappings m SET source_revision = NULL
  FROM idx.feed_scan_positions p, idx.listing_scan_stamps s
  WHERE m.feed_id = p.feed_id AND p.active
    AND s.listing_id = m.listing_id AND s.scan_number = p.scan_number
    AND isfinite(m.source_revision) AND m.source_revision > statement_timestamp()
  RETURNING m.listing_id
)
UPDATE idx.listings l SET source_updated_at = NULL
FROM reset WHERE l.id = reset.listing_id AND l.source_updated_at > statement_timestamp();

UPDATE idx.feed_scan_positions
SET version = version + 1, active = false, next_link = NULL, record_counts = NULL
WHERE active;

-- Presence stamps also cover unchanged records. Remember separately which scan
-- recorded a restriction so later pages cannot lift it.
ALTER TABLE idx.source_mappings ADD COLUMN restriction_scan_number bigint;
