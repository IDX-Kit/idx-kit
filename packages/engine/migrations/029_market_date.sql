CREATE FUNCTION idx.market_date(details jsonb) RETURNS date
LANGUAGE plpgsql IMMUTABLE STRICT SET search_path = pg_catalog
AS $$
DECLARE
  day_text text := details ->> 'OnMarketDate';
  entry text;
  utc_day date;
BEGIN
  IF day_text ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND pg_input_is_valid(day_text, 'date') THEN
    RETURN day_text::date;
  END IF;

  entry := details ->> 'OriginalEntryTimestamp';
  IF entry ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[Tt]([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]+)?([Zz]|[+-]([01][0-9]|2[0-3]):[0-5][0-9])$'
    AND pg_input_is_valid(left(entry, 10), 'date') THEN
    -- Offsets are whole minutes. Ignore seconds to avoid rounding into tomorrow.
    utc_day := (left(entry, 16)::timestamp -
      CASE WHEN right(entry, 1) IN ('Z', 'z') THEN interval '0'
        ELSE right(entry, 6)::interval END)::date;
    IF utc_day BETWEEN date '0001-01-01' AND date '9999-12-31' THEN
      RETURN utc_day;
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION idx.market_date(jsonb) FROM PUBLIC;

ALTER TABLE idx.listings ADD COLUMN market_date date;
ALTER TABLE idx.listings ALTER COLUMN market_date SET STATISTICS 0;
SELECT pg_clear_attribute_stats('idx', 'listings', 'market_date', false);
GRANT SELECT (market_date) ON idx.listings TO idx_runtime;
UPDATE idx.listings SET market_date = idx.market_date(searchable_details)
WHERE searchable_details ?| ARRAY['OnMarketDate', 'OriginalEntryTimestamp'];

CREATE OR REPLACE FUNCTION idx.update_searchable_details() RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
AS $$
BEGIN
  -- Feed settings refresh the searchable copy directly.
  IF TG_NAME = 'refresh_market_date' THEN
    NEW.market_date := idx.market_date(NEW.searchable_details);
    RETURN NEW;
  END IF;
  NEW.searchable_details := NULL;
  IF NEW.entire_listing_display AND NEW.property_details IS NOT NULL THEN
    SELECT idx.project_search_details(NEW.property_details, f.public_detail_names)
    INTO NEW.searchable_details
    FROM idx.source_mappings m JOIN idx.feeds f ON f.id = m.feed_id
    WHERE m.listing_id = NEW.id AND m.held_at IS NULL;
  END IF;
  NEW.market_date := idx.market_date(NEW.searchable_details);
  RETURN NEW;
END;
$$;

CREATE TRIGGER refresh_market_date BEFORE UPDATE OF searchable_details, market_date ON idx.listings
FOR EACH ROW EXECUTE FUNCTION idx.update_searchable_details();

CREATE INDEX listings_newest ON idx.listings (market_date DESC NULLS LAST, id ASC)
  WHERE entire_listing_display;
