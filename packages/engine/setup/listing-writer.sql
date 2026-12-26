-- Run as the schema owner after migrations and creation of the writer login.
GRANT USAGE ON SCHEMA idx TO idx_listing_writer;
GRANT SELECT, INSERT, UPDATE, DELETE ON idx.listings TO idx_listing_writer;
GRANT SELECT, INSERT, UPDATE (source_revision, held_at, checked_at) ON idx.source_mappings TO idx_listing_writer;
GRANT SELECT (id, property_url, keep_listing_history, applied_disclosures, listings_changed, wait_until, refreshed_at, public_detail_names, search_detail_catalog),
  UPDATE (oldest_listing_ingested_at, display_blocks, applied_disclosures, listings_changed, wait_until, refreshed_at, public_detail_names, search_detail_catalog) ON idx.feeds TO idx_listing_writer;
GRANT SELECT, INSERT, UPDATE (version, change_time, ids_checked_at) ON idx.feed_sync_positions TO idx_listing_writer;
GRANT EXECUTE ON FUNCTION idx.project_search_details(json, text[]),
  idx.refresh_search_detail_catalog(text), idx.refresh_search_details(text, text[], text[]) TO idx_listing_writer;
GRANT SELECT ON idx.listing_history TO idx_listing_writer;
