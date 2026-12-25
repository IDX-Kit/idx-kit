import type pg from "pg";
import {
  listingKey,
  mapResoRecord,
  ResoConnector,
} from "../connectors/reso.ts";
import {
  FeedPositionChanged,
  readFeedState,
  saveFeedPosition,
  saveFeedWait,
} from "../db/feed-sync-positions.ts";
import {
  applyDetailSettings,
  applyDisclosures,
  holdListings,
  clockSkewAllowanceMs,
  listingFeedTransaction,
  updateListingFreshness,
  writeListingPage,
} from "../db/listings.ts";
import type { ListingChange, ListingPageDisclosures } from "../db/listings.ts";
import { timestampSchema } from "../domain/normalize.ts";
import type { DetailSettings } from "../domain/property-details.ts";

const pageLimit = 500;
const lookupLimit = 500;
const overlapMs = 10 * 60 * 1000;

interface Feed {
  feedId: string;
  propertyUrl: URL;
  synthetic: boolean;
  disclosures: ListingPageDisclosures;
  details?: DetailSettings;
  changeField: string;
  pageSize?: number;
}

function pageCursor(rows: ListingChange[], since: string | null, now: Date) {
  const latest = timestampSchema.parse(
    new Date(Date.now() + clockSkewAllowanceMs).toISOString(),
  );
  const start = timestampSchema.parse(now.toISOString());
  const requested = since && timestampSchema.parse(since);
  let last: { time: string; key: string; revision: string } | undefined;
  let checkpoint: string | undefined;
  for (const { revision, sourceKey } of rows) {
    const time = timestampSchema.safeParse(revision);
    if (!sourceKey || !time.success || time.data > latest) continue;
    const previous = last?.time ?? requested;
    if (previous && time.data < previous) return null;
    last = { time: time.data, key: sourceKey, revision };
    if (time.data <= start) checkpoint = time.data;
  }
  return { last, checkpoint, requested };
}

export async function runSync(
  client: pg.Client,
  {
    feedId,
    propertyUrl,
    disclosures,
    details,
    changeField,
    synthetic,
    pageSize,
  }: Feed,
  token: string,
) {
  const connector = new ResoConnector(propertyUrl, token, pageSize);
  const counts = {
    accepted: 0,
    rejected: 0,
    rejectedByCode: {} as Record<string, number>,
  };
  const progress = {
    pagesApplied: 0,
    idPages: 0,
    idsRejected: 0,
    lookups: 0,
    lookupsRejected: 0,
    removed: 0,
    idsChecked: false,
  };
  let phase: "changes" | "ids" = "changes";
  const report = (code: string, httpStatus?: number) => ({
    ...progress,
    phase,
    code,
    counts,
    ...(httpStatus !== undefined && { httpStatus }),
  });

  type Reply = Awaited<ReturnType<ResoConnector["readPage"]>>;
  async function failed(reply: Exclude<Reply, { code: "page" }>) {
    if (reply.retryAfter !== undefined)
      await saveFeedWait(client, feedId, propertyUrl.href, reply.retryAfter);
    return report(reply.code, reply.status);
  }

  const mapRecords = (records: unknown[]) =>
    records.map((record) => mapResoRecord(record, synthetic, changeField));

  try {
    const state = await listingFeedTransaction(client, feedId, async () => {
      const state = await readFeedState(client, feedId);
      if (state?.address === propertyUrl.href) {
        await applyDisclosures(client, feedId, disclosures);
        await applyDetailSettings(client, feedId, details);
      }
      return state;
    });
    if (!state) return report("missing_feed");
    if (state.address !== propertyUrl.href) return report("address_changed");
    if (state.waiting) return report("waiting");
    let { version, changeTime } = state;
    let paused = false;
    const save = (write: () => Promise<unknown>, time = changeTime) =>
      listingFeedTransaction(client, feedId, async () => {
        paused = Boolean(await saveFeedPosition(client, feedId, version, time));
        await write();
        version = String(BigInt(version) + 1n);
        changeTime = time;
      });
    let since = changeTime;
    if (since) {
      since =
        new Date(Date.parse(since) - overlapMs).toISOString().slice(0, -1) +
        since.slice(-4);
      if (since.startsWith("0000")) since = "0001-01-01T00:00:00.000000Z";
    }
    let afterKey: string | undefined;
    let changePages = 0;
    while (true) {
      if (changePages === pageLimit)
        return report(
          changeTime === state.changeTime ? "no_progress" : "page_limit",
        );
      const page = await connector.readPage({ changeField, since, afterKey });
      if (page.code !== "page") return await failed(page);
      changePages += 1;
      const complete = !page.records.length;
      if (complete && !changeTime && changePages === 1)
        return report("empty_feed");
      const changes = mapRecords(page.records);
      const position = pageCursor(changes, since, state.now);
      let time = changeTime;
      if (!position) time = state.changeTime;
      else if (position.checkpoint && (!time || position.checkpoint > time))
        time = position.checkpoint;
      await save(async () => {
        const saved = await writeListingPage(client, feedId, changes);
        if (complete) {
          await client.query(
            "UPDATE idx.feeds SET refreshed_at = $2 WHERE id = $1",
            [feedId, state.now],
          );
          await updateListingFreshness(client, [feedId]);
          await client.query(
            "SELECT idx.refresh_search_detail_catalog($1, $2)",
            [feedId, state.firstLoad],
          );
        }
        counts.accepted += saved.counts.accepted;
        counts.rejected += saved.counts.rejected;
        for (const { code } of saved.rejected)
          counts.rejectedByCode[code] = (counts.rejectedByCode[code] ?? 0) + 1;
      }, time);
      if (!complete) progress.pagesApplied += 1;
      if (!position) return report("unordered_feed");
      if (paused) return report("waiting");
      if (complete) break;
      const { last, requested } = position;
      if (!last || (last.time === requested && last.key === afterKey))
        return report("invalid_change_cursor");
      afterKey = last.key;
      since = last.revision;
    }
    if (!state.idsDue) return report("complete");

    phase = "ids";
    const ids = new Set<string>();
    afterKey = undefined;
    while (true) {
      if (changePages + progress.idPages === pageLimit)
        return report("id_page_limit");
      const page = await connector.readPage({ ids: true, afterKey });
      if (page.code !== "page") return await failed(page);
      progress.idPages += 1;
      if (!page.records.length) break;
      let lastKey: string | undefined;
      for (const record of page.records) {
        const key = listingKey(record);
        if (key) {
          ids.add(key);
          lastKey = key;
        } else progress.idsRejected += 1;
      }
      if (!lastKey || lastKey === afterKey) return report("invalid_id_cursor");
      afterKey = lastKey;
    }
    if (!ids.size) return report("empty_ids");

    const { rows: targets } = await client.query<{
      source_key: string;
      candidate: string;
      held: boolean;
      missing: number;
    }>(
      `WITH known AS MATERIALIZED (
        SELECT m.source_key, m.listing_id AS candidate, m.held_at, m.checked_at, l.entire_listing_display AS shown
        FROM idx.source_mappings m LEFT JOIN idx.listings l ON l.id = m.listing_id
        WHERE m.feed_id = $1 AND (m.checked_at IS NULL OR m.checked_at < statement_timestamp() - interval '6 hours')
      ), ids AS (SELECT unnest($2::text[]) AS source_key), targets AS (
        (SELECT source_key FROM known WHERE shown EXCEPT SELECT source_key FROM ids)
        UNION ALL
        (SELECT source_key FROM known WHERE held_at IS NOT NULL INTERSECT SELECT source_key FROM ids)
      )
      SELECT source_key, candidate, held_at IS NOT NULL AS held,
        (count(*) FILTER (WHERE held_at IS NULL) OVER ())::int AS missing
      FROM known JOIN targets USING (source_key)
      ORDER BY checked_at NULLS FIRST, source_key LIMIT $3`,
      [feedId, [...ids], lookupLimit],
    );
    for (const target of targets) {
      const key = target.source_key;
      await save(async () => {
        if (!paused)
          await client.query(
            "UPDATE idx.source_mappings SET checked_at = statement_timestamp() WHERE feed_id = $1 AND source_key = $2",
            [feedId, key],
          );
      });
      if (paused) return report("waiting");
      const page = await connector.readPage({ key });
      progress.lookups += 1;
      if (page.code !== "page") return await failed(page);
      const absent = !page.records.length && !target.held;
      const matches =
        page.records.length === 1 && listingKey(page.records[0]) === key;
      if (!absent && !matches) return report("invalid_lookup");
      await save(async () => {
        if (absent) await holdListings(client, feedId, [target]);
        else {
          const result = await writeListingPage(
            client,
            feedId,
            mapRecords(page.records),
            true,
          );
          progress.lookupsRejected += result.counts.rejected;
        }
      });
      if (absent) progress.removed += 1;
      if (paused) return report("waiting");
    }
    const missing =
      (targets[0]?.missing ?? 0) >
      targets.filter((target) => !target.held).length;
    await save(async () => {
      await updateListingFreshness(client, [feedId]);
      await client.query("SELECT idx.refresh_search_detail_catalog($1, $2)", [
        feedId,
        !missing,
      ]);
      if (!missing)
        await client.query(
          "UPDATE idx.feed_sync_positions SET ids_checked_at = statement_timestamp() WHERE feed_id = $1",
          [feedId],
        );
    });
    progress.idsChecked = !missing;
    return report(missing ? "lookup_limit" : "complete");
  } catch (error) {
    if (error instanceof FeedPositionChanged) return report("position_changed");
    return report("write_failed");
  }
}

export function syncFailure({
  code,
  counts,
}: Awaited<ReturnType<typeof runSync>>) {
  if (!counts.accepted && counts.rejected)
    return "No change record in this run could be used. Check the rejection counts.";
  if (
    ![
      "complete",
      "page_limit",
      "lookup_limit",
      "waiting",
      "position_changed",
    ].includes(code)
  )
    return `Listing sync failed (${code}).`;
}
