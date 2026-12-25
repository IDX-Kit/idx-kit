ALTER TABLE idx.listings ADD COLUMN searchable_details jsonb;
ALTER TABLE idx.listings ALTER COLUMN searchable_details SET STATISTICS 0;
GRANT SELECT (searchable_details) ON idx.listings TO idx_runtime;

ALTER TABLE idx.feeds ADD COLUMN search_detail_catalog jsonb;
ALTER TABLE idx.feeds ALTER COLUMN search_detail_catalog SET STATISTICS 0;
GRANT SELECT (search_detail_catalog) ON idx.feeds TO idx_runtime;

-- The saved document has already been stripped of listing-level withheld facts.
CREATE FUNCTION idx.project_search_details(stored json, allowed text[]) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE STRICT SET search_path = pg_catalog
AS $$
DECLARE
  permitted json;
BEGIN
  SELECT json_object_agg(key, value) INTO permitted
  FROM json_each(stored) JOIN unnest(allowed) AS names(name) ON name = key;

  IF permitted IS NULL OR pg_input_is_valid(permitted::text, 'jsonb') THEN
    RETURN permitted::jsonb;
  END IF;

  -- JSON allows numbers beyond PostgreSQL numeric. Keep those values as text
  -- in search without changing the original numbers sent to listing readers.
  RETURN (SELECT jsonb_object_agg(key, CASE
    WHEN pg_input_is_valid(value::text, 'jsonb') THEN value::jsonb
    ELSE to_jsonb(value::text) END) FROM json_each(permitted));
END;
$$;

CREATE FUNCTION idx.refresh_search_detail_catalog(target_feed text, force boolean) RETURNS void
LANGUAGE sql SET search_path = pg_catalog
BEGIN ATOMIC
  UPDATE idx.feeds f SET search_detail_catalog = (
    WITH documents AS (
      SELECT DISTINCT detail.key AS name, detail.value
      FROM idx.source_mappings m JOIN idx.listings l ON l.id = m.listing_id
      CROSS JOIN LATERAL jsonb_each(l.searchable_details) AS detail
      WHERE m.feed_id = target_feed AND l.entire_listing_display AND m.held_at IS NULL
    ), observed AS (
      SELECT DISTINCT name, item.value FROM documents
      CROSS JOIN LATERAL jsonb_array_elements(CASE jsonb_typeof(documents.value)
        WHEN 'array' THEN documents.value ELSE jsonb_build_array(documents.value) END) AS item
    ), typed AS (
      SELECT name, value, CASE
        WHEN jsonb_typeof(value) <> 'string' THEN jsonb_typeof(value)
        WHEN value #>> '{}' ~ '^\d{4}-\d{2}-\d{2}$'
          AND pg_input_is_valid(value #>> '{}', 'date') THEN 'date'
        WHEN value #>> '{}' ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$'
          AND pg_input_is_valid(value #>> '{}', 'timestamptz') THEN 'timestamp'
        ELSE 'text' END AS kind,
        row_number() OVER (PARTITION BY name ORDER BY value) AS choice_number
      FROM observed
    ), fields AS (
      -- Twenty distinct text values fit a short list. Larger sets stay free text.
      SELECT name, CASE WHEN min(kind) = max(kind) THEN min(kind) ELSE 'mixed' END AS kind,
        CASE WHEN count(*) <= 20 AND min(kind) = 'text' AND max(kind) = 'text'
          THEN jsonb_agg(value ORDER BY value) FILTER (WHERE choice_number <= 20) END AS choices
      FROM typed GROUP BY name
    )
    SELECT COALESCE(jsonb_object_agg(name, jsonb_strip_nulls(
      jsonb_build_object('type', kind, 'choices', choices))), '{}'::jsonb) FROM fields
  ) WHERE f.id = target_feed AND (force OR f.search_detail_catalog IS NULL);
END;

CREATE FUNCTION idx.refresh_search_details(target_feed text) RETURNS void
LANGUAGE sql SET search_path = pg_catalog
BEGIN ATOMIC
  UPDATE idx.listings l SET searchable_details = CASE
    WHEN l.entire_listing_display AND m.held_at IS NULL
    THEN idx.project_search_details(l.property_details, f.public_detail_names) END
  FROM idx.source_mappings m JOIN idx.feeds f ON f.id = m.feed_id
  WHERE l.id = m.listing_id AND m.feed_id = target_feed;
END;

CREATE FUNCTION idx.refresh_search_details_on_settings() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
BEGIN
  PERFORM idx.refresh_search_details(NEW.id);
  PERFORM idx.refresh_search_detail_catalog(NEW.id, true);
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION idx.project_search_details(json, text[]),
  idx.refresh_search_detail_catalog(text, boolean), idx.refresh_search_details(text),
  idx.refresh_search_details_on_settings() FROM PUBLIC;

SELECT idx.refresh_search_details(id) FROM idx.feeds;
SELECT idx.refresh_search_detail_catalog(id, true) FROM idx.feeds;
CREATE INDEX listings_searchable_details ON idx.listings USING gin (searchable_details);

CREATE TRIGGER refresh_search_details_on_settings AFTER UPDATE OF public_detail_names ON idx.feeds
FOR EACH ROW WHEN (OLD.public_detail_names IS DISTINCT FROM NEW.public_detail_names)
EXECUTE FUNCTION idx.refresh_search_details_on_settings();
