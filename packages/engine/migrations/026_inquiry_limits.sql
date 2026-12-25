ALTER TABLE idx.sites
  ADD COLUMN inquiry_limit integer NOT NULL DEFAULT 10 CHECK (inquiry_limit >= 1);

CREATE INDEX inquiries_site_received ON idx.inquiries (site_id, received_at);

CREATE FUNCTION idx.can_save_inquiry(target_site text)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog
AS $$
DECLARE
  cutoff timestamptz;
BEGIN
  -- Hold the lock through the insert. Volatility gives the count a fresh
  -- snapshot after waiting for a concurrent insert to commit.
  PERFORM pg_advisory_xact_lock(711005, hashtext(target_site));
  cutoff := clock_timestamp() - interval '60 seconds';

  RETURN (
    SELECT count(*) FROM idx.inquiries
    WHERE site_id = target_site AND received_at > cutoff
  ) < (SELECT inquiry_limit FROM idx.sites WHERE id = target_site);
END;
$$;

REVOKE ALL ON FUNCTION idx.can_save_inquiry(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION idx.can_save_inquiry(text) TO idx_runtime;
