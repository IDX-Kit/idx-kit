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

-- Stored generation runs after the listing trigger and on feed settings refreshes.
ALTER TABLE idx.listings ADD COLUMN market_date date
  GENERATED ALWAYS AS (idx.market_date(searchable_details)) STORED;
GRANT SELECT (market_date) ON idx.listings TO idx_runtime;
CREATE INDEX listings_newest ON idx.listings (market_date DESC NULLS LAST, id ASC)
  WHERE entire_listing_display;
