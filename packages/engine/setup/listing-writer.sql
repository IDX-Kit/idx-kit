-- Run as the schema owner after migrations and creation of the writer login.
GRANT USAGE ON SCHEMA idx TO idx_listing_writer;
GRANT SELECT, INSERT, UPDATE, DELETE ON idx.listings TO idx_listing_writer;
GRANT SELECT, INSERT, UPDATE (source_revision, held_at, checked_at) ON idx.source_mappings TO idx_listing_writer;
GRANT SELECT (id, property_url, applied_disclosures, listings_changed, wait_until, refreshed_at, public_detail_names),
  UPDATE (oldest_listing_ingested_at, display_blocks, applied_disclosures, listings_changed, wait_until, refreshed_at, public_detail_names) ON idx.feeds TO idx_listing_writer;
GRANT SELECT, INSERT, UPDATE (version, change_time, ids_checked_at) ON idx.feed_sync_positions TO idx_listing_writer;
GRANT EXECUTE ON FUNCTION idx.project_search_values(json, text[], boolean, boolean),
  idx.refresh_search_values(text) TO idx_listing_writer;
