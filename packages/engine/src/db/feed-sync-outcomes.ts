import type pg from "pg";
import { feedCheckpoint, feedPositionColumns } from "./feed-sync-positions.ts";
import type { FeedPositionRow } from "./feed-sync-positions.ts";

export type FeedNextStep =
  { kind: "retry"; afterSeconds?: number } | { kind: "stop" };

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
      waitingSeconds: number | null;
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
    CASE WHEN o.retry_after_seconds IS NOT NULL THEN
      GREATEST(0, CEIL(o.retry_after_seconds + EXTRACT(EPOCH FROM (o.saved_at - statement_timestamp()))))::integer
    END AS "waitingSeconds", ${feedPositionColumns}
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
    status: row.status,
    stopped: row.stopped,
    waitingSeconds: row.waitingSeconds,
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
  const failure = "EXCLUDED.last_report IS NULL AND EXCLUDED.code <> 'resumed'";
  const keepStop = `(
    outcomes.position_version = EXCLUDED.position_version
    AND outcomes.next_step IS NOT DISTINCT FROM 'stop'
    AND EXCLUDED.next_step IS NOT DISTINCT FROM 'retry'
    AND ${failure}
  )`;
  const keepWait = `(
    EXCLUDED.retry_after_seconds IS NULL AND ${failure}
    AND outcomes.saved_at + outcomes.retry_after_seconds * interval '1 second' > EXCLUDED.saved_at
  )`;
  await client.query(
    `INSERT INTO idx.feed_sync_outcomes AS outcomes
      (feed_id, position_version, code, http_status, next_step, retry_after_seconds, saved_at, last_report)
    VALUES ($1, $2, $3, $4, $5, $6, statement_timestamp(), CASE WHEN $7::jsonb IS NOT NULL THEN
      jsonb_build_object('kind', 'incremental', 'finishedAt', statement_timestamp(), 'counts', $7::jsonb)
      END)
    ON CONFLICT (feed_id) DO UPDATE SET position_version = EXCLUDED.position_version,
      code = CASE WHEN ${keepStop} THEN outcomes.code ELSE EXCLUDED.code END,
      http_status = CASE WHEN ${keepStop} THEN outcomes.http_status ELSE EXCLUDED.http_status END,
      next_step = CASE WHEN ${keepStop} THEN outcomes.next_step ELSE EXCLUDED.next_step END,
      retry_after_seconds = CASE WHEN ${keepWait} THEN outcomes.retry_after_seconds ELSE EXCLUDED.retry_after_seconds END,
      saved_at = CASE WHEN ${keepWait} THEN outcomes.saved_at ELSE EXCLUDED.saved_at END,
      last_report = COALESCE(EXCLUDED.last_report, outcomes.last_report)
    WHERE outcomes.position_version <= EXCLUDED.position_version
      AND (EXCLUDED.retry_after_seconds IS NOT NULL OR NOT ${keepStop})`,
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
}
