ALTER TABLE idx.feeds ADD COLUMN property_url text;

REVOKE SELECT ON idx.feeds FROM idx_runtime;
GRANT SELECT (id, refreshed_at, expires_at, display_blocks, rules_version,
  oldest_listing_ingested_at, applied_disclosures, listings_changed,
  freshness_seconds, wait_until) ON idx.feeds TO idx_runtime;
