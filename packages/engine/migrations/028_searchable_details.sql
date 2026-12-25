ALTER TABLE idx.listings ADD COLUMN searchable_details jsonb;
ALTER TABLE idx.listings ALTER COLUMN searchable_details SET STATISTICS 0;
ALTER TABLE idx.listings ALTER COLUMN address SET STATISTICS 0;
ALTER TABLE idx.listings ALTER COLUMN images SET STATISTICS 0;
SELECT pg_clear_attribute_stats('idx', 'listings', 'address', false);
SELECT pg_clear_attribute_stats('idx', 'listings', 'images', false);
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
  IF cardinality(allowed) = 0 THEN
    RETURN NULL;
  ELSIF cardinality(allowed) = 1 THEN
    -- A single newly shown field does not need to expand the saved document.
    SELECT json_build_object(name, stored -> name) INTO permitted
    FROM unnest(allowed) AS names(name) WHERE stored -> name IS NOT NULL;
  ELSE
    SELECT json_object_agg(key, value) INTO permitted
    FROM json_each(stored) JOIN unnest(allowed) AS names(name) ON name = key;
  END IF;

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

-- A fresh snapshot sees mappings claimed by the updater earlier in the same statement.
CREATE FUNCTION idx.update_searchable_details() RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
AS $$
BEGIN
  NEW.searchable_details := NULL;
  IF NEW.entire_listing_display AND NEW.property_details IS NOT NULL THEN
    SELECT idx.project_search_details(NEW.property_details, f.public_detail_names)
    INTO NEW.searchable_details
    FROM idx.source_mappings m JOIN idx.feeds f ON f.id = m.feed_id
    WHERE m.listing_id = NEW.id AND m.held_at IS NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION idx.refresh_search_detail_catalog(target_feed text) RETURNS void
LANGUAGE sql SET search_path = pg_catalog
BEGIN ATOMIC
  UPDATE idx.feeds f SET search_detail_catalog = (
    WITH observed AS (
      SELECT DISTINCT detail.key AS name, CASE
        WHEN jsonb_typeof(item.value) <> 'string' THEN jsonb_typeof(item.value)
        WHEN item.value #>> '{}' ~ '^\d{4}-\d{2}-\d{2}$'
          AND pg_input_is_valid(item.value #>> '{}', 'date') THEN 'date'
        WHEN item.value #>> '{}' ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$'
          AND pg_input_is_valid(item.value #>> '{}', 'timestamptz') THEN 'timestamp'
        ELSE 'text' END AS kind
      FROM idx.source_mappings m JOIN idx.listings l ON l.id = m.listing_id
      CROSS JOIN LATERAL jsonb_each(l.searchable_details) AS detail
      CROSS JOIN LATERAL jsonb_path_query(detail.value, 'lax $[*]') AS item(value)
      WHERE m.feed_id = target_feed AND l.entire_listing_display AND m.held_at IS NULL
    ), fields AS (
      SELECT name, CASE WHEN count(*) = 1 THEN min(kind) ELSE 'mixed' END AS kind
      FROM observed GROUP BY name
    )
    SELECT COALESCE(jsonb_object_agg(name, kind), '{}'::jsonb) FROM fields
  ) WHERE f.id = target_feed;
END;

CREATE FUNCTION idx.refresh_search_details(target_feed text, added text[], removed text[] DEFAULT NULL) RETURNS void
LANGUAGE sql SET search_path = pg_catalog
BEGIN ATOMIC
  -- A backfill builds a new copy. A settings change edits only the affected keys.
  UPDATE idx.listings l SET searchable_details = CASE WHEN removed IS NULL
    THEN idx.project_search_details(l.property_details, added)
    ELSE NULLIF(COALESCE(l.searchable_details - removed, '{}'::jsonb) ||
      COALESCE(idx.project_search_details(l.property_details, added), '{}'::jsonb), '{}'::jsonb) END
  FROM idx.source_mappings m
  WHERE l.id = m.listing_id AND m.feed_id = target_feed
    AND l.entire_listing_display AND m.held_at IS NULL
    AND CASE WHEN removed IS NULL THEN l.property_details IS NOT NULL
      ELSE l.searchable_details ?| removed OR idx.project_search_details(l.property_details, added) IS NOT NULL END;
END;

CREATE FUNCTION idx.refresh_search_details_on_settings() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
DECLARE
  added text[] := ARRAY(SELECT unnest(NEW.public_detail_names) EXCEPT SELECT unnest(OLD.public_detail_names));
  removed text[] := ARRAY(SELECT unnest(OLD.public_detail_names) EXCEPT SELECT unnest(NEW.public_detail_names));
BEGIN
  PERFORM idx.refresh_search_details(NEW.id, added, removed);
  UPDATE idx.feeds SET search_detail_catalog = search_detail_catalog - removed
  WHERE id = NEW.id AND search_detail_catalog ?| removed;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION idx.project_search_details(json, text[]),
  idx.refresh_search_detail_catalog(text), idx.refresh_search_details(text, text[], text[]),
  idx.refresh_search_details_on_settings(), idx.update_searchable_details() FROM PUBLIC;

SELECT idx.refresh_search_details(id, public_detail_names) FROM idx.feeds;
SELECT idx.refresh_search_detail_catalog(id) FROM idx.feeds;
CREATE INDEX listings_searchable_details ON idx.listings USING gin (searchable_details);

CREATE TRIGGER update_searchable_details BEFORE INSERT OR UPDATE OF property_details, entire_listing_display ON idx.listings
FOR EACH ROW EXECUTE FUNCTION idx.update_searchable_details();

CREATE TRIGGER refresh_search_details_on_settings AFTER UPDATE OF public_detail_names ON idx.feeds
FOR EACH ROW WHEN (OLD.public_detail_names IS DISTINCT FROM NEW.public_detail_names)
EXECUTE FUNCTION idx.refresh_search_details_on_settings();
