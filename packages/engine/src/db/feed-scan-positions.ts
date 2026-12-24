import type pg from "pg";
import { feedStopColumn, feedWaitColumn } from "./feed-sync-outcomes.ts";
import type { FeedWait, RecordCounts } from "./feed-sync-outcomes.ts";
import { FeedPositionChanged } from "./feed-sync-positions.ts";

export interface ScanCheckpoint {
  version: bigint;
  scanNumber: bigint;
  active: boolean;
  nextLink: string | null;
  recordsSeen: number;
  unreadableRecords: number;
  counts?: RecordCounts;
}

export async function readScanCheckpoint(client: pg.Client, feedId: string) {
  const { rows } = await client.query<{
    version: string;
    scan_number: string;
    active: boolean;
    next_link: string | null;
    records_seen: string;
    unreadable_records: string;
    record_counts: RecordCounts | null;
    wait: FeedWait | null;
    stopped: boolean;
  }>(
    `SELECT s.version, s.scan_number, s.active, s.next_link, s.records_seen, s.unreadable_records, s.record_counts,
      ${feedWaitColumn}, ${feedStopColumn}
    FROM idx.feeds f LEFT JOIN idx.feed_scan_positions s ON s.feed_id = f.id
    LEFT JOIN idx.feed_sync_positions p ON p.feed_id = f.id
    LEFT JOIN idx.feed_sync_outcomes o ON o.feed_id = f.id
    WHERE f.id = $1`,
    [feedId],
  );
  const row = rows[0];
  const active = row?.active === true && row.record_counts !== null;
  const checkpoint: ScanCheckpoint = {
    version: row?.version ? BigInt(row.version) : 0n,
    scanNumber: row?.scan_number ? BigInt(row.scan_number) : 0n,
    active,
    nextLink: active ? row.next_link : null,
    recordsSeen: row ? Number(row.records_seen) : 0,
    unreadableRecords: row ? Number(row.unreadable_records) : 0,
    ...(row?.record_counts && { counts: row.record_counts }),
  };
  return { checkpoint, wait: row?.wait, stopped: row?.stopped };
}

// The caller holds the listing writer's per-feed lock inside its transaction.
export async function saveScanCheckpoint(
  client: pg.Client,
  feedId: string,
  checkpoint: ScanCheckpoint,
) {
  const {
    version,
    scanNumber,
    active,
    nextLink,
    recordsSeen,
    unreadableRecords,
    counts,
  } = checkpoint;
  const sql =
    version === 0n
      ? `INSERT INTO idx.feed_scan_positions
          (feed_id, version, scan_number, active, next_link, records_seen, unreadable_records, record_counts)
        VALUES ($1, $2::bigint + 1, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (feed_id) DO NOTHING`
      : `UPDATE idx.feed_scan_positions SET version = version + 1,
          started_at = CASE WHEN scan_number <> $3 THEN statement_timestamp() ELSE started_at END,
          scan_number = $3, active = $4, next_link = $5,
          records_seen = $6, unreadable_records = $7,
          record_counts = CASE WHEN $4 THEN $8::jsonb END,
          last_report = CASE WHEN NOT $4 AND $8::jsonb IS NOT NULL THEN
            jsonb_build_object('kind', 'scan', 'finishedAt', statement_timestamp(), 'counts', $8::jsonb)
            ELSE last_report END
        WHERE feed_id = $1 AND version = $2`;
  const result = await client.query(sql, [
    feedId,
    version.toString(),
    scanNumber.toString(),
    active,
    nextLink,
    recordsSeen,
    unreadableRecords,
    counts ?? null,
  ]);
  if (!result.rowCount) throw new FeedPositionChanged();
}

export async function stampScanKeys(
  client: pg.Client,
  feedId: string,
  keys: string[],
  scanPage: boolean,
) {
  // The final scan page has already saved its position as inactive.
  // Polls protect visible listings from removal, but cannot vouch for a hold.
  await client.query(
    `INSERT INTO idx.listing_scan_stamps AS stamps (listing_id, scan_number)
    SELECT m.listing_id, s.scan_number FROM idx.feed_scan_positions s
    JOIN idx.source_mappings m ON m.feed_id = s.feed_id
    WHERE s.feed_id = $1 AND m.source_key = ANY($2::text[])
      AND ($3 OR (s.active AND m.held_at IS NULL))
    ON CONFLICT (listing_id) DO UPDATE SET scan_number = EXCLUDED.scan_number
    WHERE stamps.scan_number <> EXCLUDED.scan_number`,
    [feedId, keys, scanPage],
  );
}

export async function liftListingHolds(
  client: pg.Client,
  feedId: string,
  lateArrivalAllowanceMs: number,
) {
  await client.query(
    `WITH released AS (
      UPDATE idx.source_mappings m SET held_at = NULL
      FROM idx.listing_scan_stamps stamp, idx.feed_scan_positions scan
      WHERE scan.feed_id = $1 AND m.feed_id = scan.feed_id
        AND stamp.listing_id = m.listing_id AND stamp.scan_number = scan.scan_number
        AND m.held_at < scan.started_at - $2::double precision * interval '1 millisecond'
      RETURNING m.listing_id
    )
    UPDATE idx.listings l SET entire_listing_display = true
    FROM released WHERE released.listing_id = l.id`,
    [feedId, lateArrivalAllowanceMs],
  );
}
