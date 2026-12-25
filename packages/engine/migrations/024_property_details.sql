-- JSON preserves the supplier's number text, including precision and scale.
ALTER TABLE idx.listings ADD COLUMN property_details json;

DELETE FROM idx.listings l USING idx.source_mappings m
WHERE l.id = m.listing_id AND m.held_at IS NOT NULL;

REVOKE SELECT ON idx.listings FROM idx_runtime;
GRANT SELECT (
  id, synthetic, status, price, currency, address, bedrooms, images,
  withheld_fields, entire_listing_display, display_blocks, page_blocks,
  source_updated_at, ingested_at
) ON idx.listings TO idx_runtime;
