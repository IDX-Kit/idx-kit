import type pg from "pg";

export class FeedPositionChanged extends Error {}

export async function readFeedState(client: pg.Client, feedId: string) {
  const { rows } = await client.query<{
    address: string | null;
    waiting: boolean | null;
    version: string;
    completedMark: string | null;
    nextLink: string | null;
    startedAt: Date | null;
    now: Date;
    idsDue: boolean;
  }>(
    `SELECT f.property_url AS address, f.wait_until > statement_timestamp() AS waiting,
      COALESCE(p.version, 0)::text AS version,
      to_char(p.completed_mark AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "completedMark",
      p.next_link AS "nextLink", p.started_at AS "startedAt", statement_timestamp() AS now,
      p.ids_checked_at IS NULL OR p.ids_checked_at <= statement_timestamp() - interval '12 hours' AS "idsDue"
    FROM idx.feeds f LEFT JOIN idx.feed_sync_positions p ON p.feed_id = f.id
    WHERE f.id = $1`,
    [feedId],
  );
  return rows[0];
}

export type FeedPosition = NonNullable<
  Awaited<ReturnType<typeof readFeedState>>
>;

export async function saveFeedPosition(
  client: pg.Client,
  feedId: string,
  { version, completedMark, nextLink, startedAt }: FeedPosition,
) {
  // Under the feed lock, reject pages and lookup answers read at an older version.
  const write =
    version === "0"
      ? `INSERT INTO idx.feed_sync_positions (feed_id, version, completed_mark, next_link, started_at)
        VALUES ($1, $2::bigint + 1, $3, $4, $5) ON CONFLICT (feed_id) DO NOTHING`
      : `UPDATE idx.feed_sync_positions SET version = version + 1,
          completed_mark = $3, next_link = $4, started_at = $5
        WHERE feed_id = $1 AND version = $2`;
  const { rows } = await client.query<{ waiting: boolean | null }>(
    `WITH saved AS (${write} RETURNING feed_id)
      SELECT f.wait_until > statement_timestamp() AS waiting
      FROM idx.feeds f JOIN saved ON saved.feed_id = f.id`,
    [feedId, version, completedMark, nextLink, startedAt],
  );
  if (!rows.length) throw new FeedPositionChanged();
  return rows[0].waiting;
}

export async function saveFeedWait(
  client: pg.Client,
  feedId: string,
  address: string,
  retryAfter: string | number,
) {
  await client.query(
    `UPDATE idx.feeds SET wait_until = GREATEST(wait_until, LEAST(
      statement_timestamp() + interval '24 hours',
      COALESCE(statement_timestamp() + $2::int * interval '1 second',
        CASE WHEN $3::timestamptz > statement_timestamp()
          THEN GREATEST(statement_timestamp() + interval '1 second', $3) END)))
    WHERE id = $1 AND property_url = $4
      AND ($2 IS NOT NULL OR $3::timestamptz > statement_timestamp())`,
    [
      feedId,
      typeof retryAfter === "number" ? retryAfter : null,
      typeof retryAfter === "string" ? retryAfter : null,
      address,
    ],
  );
}
