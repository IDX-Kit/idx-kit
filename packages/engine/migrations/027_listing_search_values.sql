ALTER TABLE idx.listings
  ADD COLUMN property_type text,
  ADD COLUMN property_subtype text,
  ADD COLUMN bathrooms integer,
  ADD COLUMN living_area_sqft numeric,
  ADD COLUMN neighborhood text,
  ADD COLUMN market_date date,
  ADD COLUMN mls_number text,
  ADD COLUMN map_position point;

CREATE FUNCTION idx.project_search_values(
  details json, public_names text[], address_withheld boolean, listing_visible boolean
) RETURNS TABLE (
  property_type text, property_subtype text, bathrooms integer, living_area_sqft numeric,
  neighborhood text, market_date date, mls_number text, map_position point
)
LANGUAGE sql STABLE
BEGIN ATOMIC
  WITH permitted AS (
    SELECT json_object_agg(key, value) AS facts
    FROM json_each(CASE WHEN listing_visible AND public_names IS NOT NULL THEN details END)
    WHERE key = ANY(public_names)
      AND key IN ('PropertyType', 'PropertySubType', 'BathroomsTotalInteger', 'LivingArea',
        'LivingAreaUnits', 'SubdivisionName', 'OnMarketDate', 'OriginalEntryTimestamp',
        'ListingId', 'Longitude', 'Latitude')
      AND (NOT address_withheld OR key NOT IN ('SubdivisionName', 'ListingId', 'Longitude', 'Latitude'))
      AND (
        json_typeof(value) = CASE
          WHEN key IN ('BathroomsTotalInteger', 'LivingArea', 'Longitude', 'Latitude') THEN 'number'
          ELSE 'string'
        END
        OR (key = 'ListingId' AND json_typeof(value) = 'number' AND value::text ~ '^[0-9]+$')
      )
  ), fields AS (
    SELECT facts, facts->>'BathroomsTotalInteger' AS baths, facts->>'LivingArea' AS area,
      facts->>'Longitude' AS longitude, facts->>'Latitude' AS latitude,
      facts->>'OnMarketDate' AS market_day,
      -- PostgreSQL rounds to microseconds. Truncate so rounding cannot change the UTC day.
      regexp_replace(facts->>'OriginalEntryTimestamp', '([.][0-9]{6})[0-9]+', '\1') AS entry_time
    FROM permitted
  ), parsed AS (
    SELECT facts, market_day, entry_time,
      CASE WHEN pg_input_is_valid(baths, 'numeric') THEN baths::numeric END AS baths,
      CASE WHEN pg_input_is_valid(area, 'numeric') THEN area::numeric END AS area,
      CASE WHEN pg_input_is_valid(longitude, 'double precision') THEN longitude::double precision END AS longitude,
      CASE WHEN pg_input_is_valid(latitude, 'double precision') THEN latitude::double precision END AS latitude
    FROM fields
  )
  SELECT facts->>'PropertyType', facts->>'PropertySubType',
    CASE WHEN baths BETWEEN 0 AND 2147483647 AND baths = trunc(baths) THEN baths::integer END,
    CASE WHEN area >= 0 THEN
      CASE
        WHEN lower(btrim(facts->>'LivingAreaUnits')) IN ('square feet', 'squarefeet') THEN area
        -- One square foot is exactly 0.09290304 square metres. Keep division within numeric range.
        WHEN lower(btrim(facts->>'LivingAreaUnits')) IN ('square meters', 'squaremeters') AND area < 1e64
          THEN area / 0.09290304
      END
    END,
    lower(btrim(regexp_replace(facts->>'SubdivisionName', '[[:space:]]+', ' ', 'g'))),
    CASE
      WHEN market_day ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND pg_input_is_valid(market_day, 'date')
        THEN market_day::date
      WHEN entry_time ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$'
        AND pg_input_is_valid(entry_time, 'timestamp with time zone')
        THEN (entry_time::timestamptz AT TIME ZONE 'UTC')::date
    END,
    facts->>'ListingId',
    CASE WHEN longitude BETWEEN -180 AND 180 AND latitude BETWEEN -90 AND 90
      THEN point(longitude, latitude) END
  FROM parsed;
END;

CREATE FUNCTION idx.refresh_search_values(target_feed text) RETURNS void
LANGUAGE sql
BEGIN ATOMIC
  UPDATE idx.listings l SET
    property_type = p.property_type, property_subtype = p.property_subtype,
    bathrooms = p.bathrooms, living_area_sqft = p.living_area_sqft, neighborhood = p.neighborhood,
    market_date = p.market_date, mls_number = p.mls_number, map_position = p.map_position
  FROM idx.source_mappings m
  JOIN idx.feeds f ON f.id = m.feed_id
  JOIN idx.listings saved ON saved.id = m.listing_id
  CROSS JOIN LATERAL idx.project_search_values(
    saved.property_details, f.public_detail_names, 'address' = ANY(saved.withheld_fields),
    saved.entire_listing_display
  ) p
  WHERE l.id = saved.id AND (target_feed IS NULL OR m.feed_id = target_feed)
    AND (l.property_type, l.property_subtype, l.bathrooms, l.living_area_sqft, l.neighborhood,
      l.market_date, l.mls_number, l.map_position[0], l.map_position[1]) IS DISTINCT FROM
      (p.property_type, p.property_subtype, p.bathrooms, p.living_area_sqft, p.neighborhood,
      p.market_date, p.mls_number, p.map_position[0], p.map_position[1]);
END;

REVOKE EXECUTE ON FUNCTION idx.project_search_values(json, text[], boolean, boolean),
  idx.refresh_search_values(text) FROM PUBLIC;

SELECT idx.refresh_search_values(NULL);

GRANT SELECT (property_type, property_subtype, bathrooms, living_area_sqft, neighborhood,
  market_date, mls_number, map_position) ON idx.listings TO idx_runtime;
