ALTER TABLE idx.listings ADD COLUMN location point;
ALTER TABLE idx.listings ALTER COLUMN location SET STATISTICS 0;
GRANT SELECT (location) ON idx.listings TO idx_runtime;

CREATE OR REPLACE FUNCTION idx.update_searchable_details() RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE
  lon jsonb;
  lat jsonb;
BEGIN
  -- Feed settings refresh the searchable copy directly.
  IF TG_NAME = 'update_searchable_details' THEN
    NEW.searchable_details := NULL;
    IF NEW.entire_listing_display THEN
      -- Older homes may have public facts but no property detail document.
      SELECT NULLIF(
        COALESCE(idx.project_search_details(NEW.property_details, f.public_detail_names), '{}'::jsonb)
        || jsonb_strip_nulls(jsonb_build_object(
          'StandardStatus', CASE WHEN NOT ('status' = ANY(NEW.withheld_fields))
            AND NEW.status ~ '\S' THEN NEW.status END,
          'PostalCode', CASE WHEN NOT ('address' = ANY(NEW.withheld_fields))
            AND (NEW.address ->> 'postalCode') ~ '\S'
            THEN NEW.address ->> 'postalCode' END
        )), '{}'::jsonb)
      INTO NEW.searchable_details
      FROM idx.source_mappings m JOIN idx.feeds f ON f.id = m.feed_id
      WHERE m.listing_id = NEW.id AND m.held_at IS NULL;
    END IF;
  END IF;
  NEW.market_date := idx.market_date(NEW.searchable_details);
  NEW.location := NULL;
  IF NEW.entire_listing_display AND NOT ('address' = ANY(NEW.withheld_fields)) THEN
    lon := NEW.searchable_details -> 'Longitude';
    lat := NEW.searchable_details -> 'Latitude';
    IF jsonb_typeof(lon) = 'number' AND lon BETWEEN '-180'::jsonb AND '180'::jsonb
      AND jsonb_typeof(lat) = 'number' AND lat BETWEEN '-90'::jsonb AND '90'::jsonb
      AND pg_input_is_valid(lon::text, 'float8') AND pg_input_is_valid(lat::text, 'float8') THEN
      NEW.location := point(lon::text::float8, lat::text::float8);
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER refresh_market_date BEFORE UPDATE OF
  searchable_details, market_date, location ON idx.listings
FOR EACH ROW EXECUTE FUNCTION idx.update_searchable_details();

UPDATE idx.listings SET location = NULL
WHERE searchable_details ?& ARRAY['Latitude', 'Longitude'];

CREATE INDEX listings_location ON idx.listings USING gist (location)
  WHERE entire_listing_display AND location IS NOT NULL;
