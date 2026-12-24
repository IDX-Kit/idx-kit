DROP FUNCTION idx.renew_feed_freshness(text);

CREATE FUNCTION idx.renew_feed_freshness(target_feed text, poll_started_at timestamptz) RETURNS void
LANGUAGE sql STRICT SECURITY DEFINER SET search_path = pg_catalog
AS $$
  UPDATE idx.feeds AS f
  SET refreshed_at = renewal.started_at,
      expires_at = timezone('UTC', timezone('UTC', renewal.started_at)
        + COALESCE(f.freshness_seconds * interval '1 second', f.expires_at - f.refreshed_at))
  FROM (SELECT least(poll_started_at, statement_timestamp()) AS started_at) AS renewal
  WHERE f.id = target_feed AND f.refreshed_at < renewal.started_at;
$$;

REVOKE ALL ON FUNCTION idx.renew_feed_freshness(text, timestamptz) FROM PUBLIC, idx_runtime;
