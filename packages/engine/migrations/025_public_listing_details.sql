-- Old detail documents can contain withheld address fields or invalid text.
UPDATE idx.listings SET property_details = NULL WHERE property_details IS NOT NULL;

ALTER TABLE idx.feeds ADD COLUMN public_detail_names text[];

CREATE VIEW idx.public_listing_details WITH (security_barrier = true) AS
SELECT l.id AS listing_id, detail.key AS name, detail.value
FROM idx.listings l
JOIN idx.source_mappings m ON m.listing_id = l.id
JOIN idx.feeds f ON f.id = m.feed_id
CROSS JOIN LATERAL json_each(l.property_details) AS detail
WHERE l.entire_listing_display AND f.public_detail_names IS NOT NULL
  AND detail.key = ANY(f.public_detail_names);

GRANT SELECT ON idx.public_listing_details TO idx_runtime;
