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
  NEW.market_date := idx.market_date(NEW.searchable_details);
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER update_searchable_details BEFORE INSERT OR UPDATE OF
  property_details, entire_listing_display, status, address, withheld_fields ON idx.listings
FOR EACH ROW EXECUTE FUNCTION idx.update_searchable_details();

-- Reuse the listing trigger for homes saved before these filters were available.
UPDATE idx.listings SET status = status WHERE entire_listing_display;
SELECT idx.refresh_search_detail_catalog(id) FROM idx.feeds;
