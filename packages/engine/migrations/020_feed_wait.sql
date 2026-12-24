ALTER TABLE idx.feeds ADD COLUMN wait_until timestamptz;

UPDATE idx.feeds f SET wait_until = o.saved_at + o.retry_after_seconds * interval '1 second'
FROM idx.feed_sync_outcomes o
WHERE o.feed_id = f.id AND o.next_step = 'retry'
  AND o.saved_at + o.retry_after_seconds * interval '1 second' > statement_timestamp();
