ALTER TABLE idx.feeds ADD COLUMN keep_listing_history boolean NOT NULL DEFAULT false;

CREATE TABLE idx.listing_history (
  listing_id text REFERENCES idx.listings ON DELETE CASCADE,
  source_updated_at timestamptz,
  price numeric,
  currency text,
  status text,
  PRIMARY KEY (listing_id, source_updated_at)
);

ALTER TABLE idx.listing_history
  ALTER COLUMN listing_id SET STATISTICS 0,
  ALTER COLUMN source_updated_at SET STATISTICS 0,
  ALTER COLUMN price SET STATISTICS 0,
  ALTER COLUMN currency SET STATISTICS 0,
  ALTER COLUMN status SET STATISTICS 0;

CREATE FUNCTION idx.record_listing_history() RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE
  latest idx.listing_history%ROWTYPE;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM idx.source_mappings m JOIN idx.feeds f ON f.id = m.feed_id
    WHERE m.listing_id = NEW.id AND m.held_at IS NULL AND f.keep_listing_history
  ) THEN
    -- Stopping collection does not exempt saved rows from corrections.
    IF NEW.withheld_fields && ARRAY['price', 'status'] THEN
      UPDATE idx.listing_history SET
        price = CASE WHEN NOT ('price' = ANY(NEW.withheld_fields)) THEN price END,
        currency = CASE WHEN NOT ('price' = ANY(NEW.withheld_fields)) THEN currency END,
        status = CASE WHEN NOT ('status' = ANY(NEW.withheld_fields)) THEN status END
      WHERE listing_id = NEW.id AND source_updated_at = NEW.source_updated_at;
    END IF;
    RETURN NULL;
  END IF;

  -- In an AFTER trigger these edits affect only the history copy.
  IF 'price' = ANY(NEW.withheld_fields) THEN
    NEW.price := NULL;
    NEW.currency := NULL;
  END IF;
  IF 'status' = ANY(NEW.withheld_fields) THEN
    NEW.status := NULL;
  END IF;

  SELECT * INTO latest FROM idx.listing_history
  WHERE listing_id = NEW.id ORDER BY source_updated_at DESC LIMIT 1;
  IF NOT FOUND OR (latest.price, latest.currency, latest.status)
      IS DISTINCT FROM (NEW.price, NEW.currency, NEW.status) THEN
    INSERT INTO idx.listing_history (listing_id, source_updated_at, price, currency, status)
    VALUES (NEW.id, NEW.source_updated_at, NEW.price, NEW.currency, NEW.status)
    -- A repeat can tighten withholding at the same feed time.
    ON CONFLICT (listing_id, source_updated_at) DO UPDATE
    SET price = EXCLUDED.price, currency = EXCLUDED.currency, status = EXCLUDED.status;
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION idx.record_listing_history() FROM PUBLIC;

CREATE TRIGGER record_listing_history AFTER INSERT OR UPDATE OF price, currency, status, withheld_fields ON idx.listings
FOR EACH ROW WHEN (NEW.entire_listing_display AND NEW.source_updated_at IS NOT NULL)
EXECUTE FUNCTION idx.record_listing_history();
