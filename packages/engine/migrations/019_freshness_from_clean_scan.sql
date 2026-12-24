DROP FUNCTION idx.renew_feed_freshness(text);

CREATE FUNCTION idx.renew_feed_freshness(target_feed text, scan_started_at timestamptz) RETURNS void
LANGUAGE sql STRICT SECURITY DEFINER SET search_path = pg_catalog
AS $$
  UPDATE idx.feeds AS f
  SET refreshed_at = renewal.started_at,
      expires_at = timezone('UTC', timezone('UTC', renewal.started_at)
        + COALESCE(f.freshness_seconds * interval '1 second', f.expires_at - f.refreshed_at))
  FROM (SELECT least(scan_started_at, statement_timestamp()) AS started_at) AS renewal
  WHERE f.id = target_feed AND f.refreshed_at < renewal.started_at;
$$;

REVOKE ALL ON FUNCTION idx.renew_feed_freshness(text, timestamptz) FROM PUBLIC, idx_runtime;

-- End inherited windows while preserving the duration used by legacy feeds.
UPDATE idx.feeds AS f
SET refreshed_at = timezone('UTC', timezone('UTC', statement_timestamp())
      - (f.expires_at - f.refreshed_at)),
    expires_at = statement_timestamp()
WHERE f.expires_at > statement_timestamp()
  AND (EXISTS (SELECT 1 FROM idx.feed_sync_positions p WHERE p.feed_id = f.id)
    OR EXISTS (SELECT 1 FROM idx.feed_scan_positions s WHERE s.feed_id = f.id));
