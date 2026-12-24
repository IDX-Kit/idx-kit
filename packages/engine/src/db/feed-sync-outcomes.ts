import type pg from "pg";
import { feedCheckpoint, feedPositionColumns } from "./feed-sync-positions.ts";
import type { FeedPositionRow } from "./feed-sync-positions.ts";

export type FeedNextStep =
  { kind: "retry"; afterSeconds?: number } | { kind: "stop" };

export type FeedWait = {
  waitUntil: string;
  secondsLeft: number;
  stopped: boolean;
};

export const feedWaitColumn = `CASE WHEN f.wait_until > statement_timestamp() THEN
    jsonb_build_object('waitUntil', f.wait_until,
      'secondsLeft', CEIL(EXTRACT(EPOCH FROM f.wait_until - statement_timestamp())),
      'stopped', EXISTS (
        SELECT 1 FROM idx.feed_sync_outcomes hold
        LEFT JOIN idx.feed_sync_positions p ON p.feed_id = hold.feed_id
        WHERE hold.feed_id = f.id AND hold.next_step = 'stop'
          AND hold.position_version = COALESCE(p.version, 0)
      ))
  END AS wait`;

export async function saveFeedWait(
  client: pg.Client,
  feedId: string,
  retryAfter: number | string,
) {
  const { rows } = await client.query<{
    seconds: number | null;
    wait: FeedWait | null;
  }>(
    `WITH requested AS (
      SELECT CASE
        WHEN $2::int IS NOT NULL THEN statement_timestamp() + $2 * interval '1 second'
        WHEN $3::timestamptz > statement_timestamp() THEN
          LEAST(statement_timestamp() + interval '24 hours',
            GREATEST(statement_timestamp() + interval '1 second', $3))
      END AS deadline
    ), saved AS (
      UPDATE idx.feeds f SET wait_until = GREATEST(f.wait_until, requested.deadline)
      FROM requested WHERE f.id = $1 AND requested.deadline IS NOT NULL
      RETURNING ${feedWaitColumn}
    )
    SELECT CEIL(EXTRACT(EPOCH FROM requested.deadline - statement_timestamp()))::int AS seconds,
      saved.wait FROM requested LEFT JOIN saved ON true`,
    [
      feedId,
      typeof retryAfter === "number" ? retryAfter : null,
      typeof retryAfter === "string" ? retryAfter : null,
    ],
  );
  if (rows[0].seconds !== null && !rows[0].wait)
    throw new Error("Missing saved wait");
  return rows[0];
}

export type RejectionCode =
  "invalid_key" | "invalid_change" | "invalid_revision" | "future_revision";

export type RecordCounts = {
  accepted: number;
  rejected: number;
  rejectedByCode: Partial<Record<RejectionCode, number>>;
};

export const emptyCounts: RecordCounts = {
  accepted: 0,
  rejected: 0,
  rejectedByCode: {},
};

export const allRejectedMessage =
  "Feed freshness stayed unchanged because no feed record could be used. Check the rejection codes.";

export function hasUnplaceableRecords({ rejectedByCode }: RecordCounts) {
  const {
    invalid_key = 0,
    invalid_revision = 0,
    future_revision = 0,
  } = rejectedByCode;
  return invalid_key + invalid_revision + future_revision > 0;
}

export const unplaceableOutcome: {
  code: "unplaceable_records";
  nextStep: FeedNextStep;
} = {
  code: "unplaceable_records",
  nextStep: { kind: "retry" },
};

export async function readFeedState(
  client: pg.Client,
  feedId: string,
  includeLastRun = false,
) {
  const lastRun = includeLastRun
    ? `, 'lastRun', CASE
        WHEN s.last_report IS NULL OR
          (o.last_report->>'finishedAt')::timestamptz >= (s.last_report->>'finishedAt')::timestamptz
        THEN o.last_report ELSE s.last_report END`
    : "";
  const { rows } = await client.query<
    FeedPositionRow & {
      status: {
        lastOutcome: { code: string; nextStep: "retry" | "stop" | null } | null;
        lastRun?: { kind: "incremental" | "scan"; counts: RecordCounts } | null;
      };
      stopped: boolean;
      wait: FeedWait | null;
    }
  >(
    `SELECT jsonb_build_object(
      'feedId', f.id, 'refreshedAt', f.refreshed_at, 'expiresAt', f.expires_at,
      'completedMark', to_char(p.completed_mark AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      'incrementalInProgress', p.next_link IS NOT NULL,
      'scanNumber', s.scan_number::text, 'scanInProgress', COALESCE(s.active, false),
      'recordsSeen', s.records_seen, 'unreadableRecords', s.unreadable_records,
      'lastOutcome', CASE WHEN o.feed_id IS NOT NULL THEN jsonb_build_object(
        'code', o.code, 'httpStatus', o.http_status, 'nextStep', o.next_step,
        'retrySeconds', o.retry_after_seconds, 'savedAt', o.saved_at
      ) END${lastRun}
    ) AS status,
    COALESCE(o.next_step = 'stop' AND o.position_version = COALESCE(p.version, 0), false) AS stopped,
    ${feedWaitColumn}, ${feedPositionColumns}
    FROM idx.feeds f
    LEFT JOIN idx.feed_sync_positions p ON p.feed_id = f.id
    LEFT JOIN idx.feed_scan_positions s ON s.feed_id = f.id
    LEFT JOIN idx.feed_sync_outcomes o ON o.feed_id = f.id
    WHERE f.id = $1`,
    [feedId],
  );
  const row = rows[0];
  if (!row) return;
  return {
    status: { ...row.status, waitUntil: row.wait?.waitUntil ?? null },
    stopped: row.stopped,
    wait: row.wait,
    checkpoint: feedCheckpoint(row),
  };
}

export async function saveFeedOutcome(
  client: pg.Client,
  feedId: string,
  version: bigint,
  { code, status }: { code: string; status?: number },
  nextStep: FeedNextStep | null,
  counts?: RecordCounts,
) {
  const step = nextStep?.kind ?? null;
  const seconds =
    nextStep?.kind === "retry" ? (nextStep.afterSeconds ?? null) : null;
  const { rows } = await client.query<{ wait: FeedWait | null }>(
    `WITH resumed AS (
      UPDATE idx.feeds SET wait_until = NULL WHERE id = $1 AND $3 = 'resumed'
    ), saved AS (
    INSERT INTO idx.feed_sync_outcomes AS outcomes
      (feed_id, position_version, code, http_status, next_step, retry_after_seconds, saved_at, last_report)
    VALUES ($1, $2, $3, $4, $5, $6, statement_timestamp(), CASE WHEN $7::jsonb IS NOT NULL THEN
      jsonb_build_object('kind', 'incremental', 'finishedAt', statement_timestamp(), 'counts', $7::jsonb)
      END)
    ON CONFLICT (feed_id) DO UPDATE SET position_version = EXCLUDED.position_version,
      code = EXCLUDED.code, http_status = EXCLUDED.http_status, next_step = EXCLUDED.next_step,
      retry_after_seconds = EXCLUDED.retry_after_seconds, saved_at = EXCLUDED.saved_at,
      last_report = COALESCE(EXCLUDED.last_report, outcomes.last_report)
    WHERE outcomes.position_version <= EXCLUDED.position_version
      AND NOT (
        EXCLUDED.code <> 'resumed'
        AND EXCLUDED.last_report IS NULL
        AND outcomes.position_version = EXCLUDED.position_version
        AND outcomes.next_step IS NOT DISTINCT FROM 'stop'
        AND EXCLUDED.next_step IS NOT DISTINCT FROM 'retry'
      )
    )
    SELECT ${feedWaitColumn} FROM idx.feeds f WHERE f.id = $1`,
    [
      feedId,
      version.toString(),
      code,
      status ?? null,
      step,
      seconds,
      counts ?? null,
    ],
  );
  return rows[0]?.wait ?? null;
}
