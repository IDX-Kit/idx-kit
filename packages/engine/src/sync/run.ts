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
import type { FeedPosition } from "../db/feed-sync-positions.ts";
import {
  applyDisclosures,
  holdListings,
  clockSkewAllowanceMs,
  listingFeedTransaction,
  updateListingFreshness,
  writeListingPage,
} from "../db/listings.ts";
import type { ListingChange, ListingPageDisclosures } from "../db/listings.ts";
import { timestampSchema } from "../domain/normalize.ts";

const pageLimit = 500;
const lookupLimit = 500;
const overlapMs = 10 * 60 * 1000;

interface Feed {
  feedId: string;
  propertyUrl: URL;
  synthetic: boolean;
  disclosures: ListingPageDisclosures;
  changeField: string;
  pageSize?: number;
}

function lastOrderedTime(changes: ListingChange[], saved: string | null) {
  const latest = timestampSchema.parse(
    new Date(Date.now() + clockSkewAllowanceMs).toISOString(),
  );
  let previous = saved;
  for (const { revision } of changes) {
    const time = timestampSchema.safeParse(revision);
    if (!time.success || time.data > latest) continue;
    if (previous && time.data < previous) return;
    previous = time.data;
  }
  return previous;
}

export async function runSync(
  client: pg.Client,
  { feedId, propertyUrl, disclosures, changeField, synthetic, pageSize }: Feed,
  token: string,
) {
  const connector = new ResoConnector(
    propertyUrl.href,
    token,
    undefined,
    pageSize,
  );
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

  let position: FeedPosition;
  let paused = false;
  const save = (write: () => Promise<unknown>, next = position) =>
    listingFeedTransaction(client, feedId, async () => {
      paused = Boolean(await saveFeedPosition(client, feedId, next));
      await write();
      position = { ...next, version: String(BigInt(next.version) + 1n) };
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
      if (state?.address === propertyUrl.href)
        await applyDisclosures(client, feedId, disclosures);
      return state;
    });
    if (!state) return report("missing_feed");
    if (state.address !== propertyUrl.href) return report("address_changed");
    if (state.waiting) return report("waiting");
    position = state;
    const started = state.startedAt ?? state.now;
    const mark = new Date(started.getTime() - overlapMs).toISOString();
    let link: string | null = null;
    let complete = false;
    let ordered = true;
    let changePages = 0;
    while (!complete && changePages < pageLimit) {
      const page: Reply = await connector.readPage(
        position.completedMark,
        link,
        {
          changeField,
        },
      );
      if (page.code !== "page") return await failed(page);
      changePages += 1;
      if (!page.records.length && !counts.accepted && !counts.rejected) {
        if (page.nextLink) {
          link = page.nextLink;
          continue;
        }
        if (state.startedAt || state.completedMark === null)
          return report("empty_feed");
      }
      const changes = mapRecords(page.records);
      complete = page.nextLink === null;
      const time: string | null | undefined = ordered
        ? lastOrderedTime(changes, position.completedMark)
        : undefined;
      ordered = time !== undefined;
      link = ordered && time !== position.completedMark ? null : page.nextLink;
      const next = {
        ...position,
        startedAt: complete ? null : started,
        completedMark: complete ? mark : (time ?? state.completedMark),
      };
      await save(async () => {
        const saved = await writeListingPage(client, feedId, changes);
        if (complete) {
          await client.query(
            "UPDATE idx.feeds SET refreshed_at = $2 WHERE id = $1",
            [feedId, started],
          );
          await updateListingFreshness(client, [feedId]);
        }
        counts.accepted += saved.counts.accepted;
        counts.rejected += saved.counts.rejected;
        for (const { code } of saved.rejected)
          counts.rejectedByCode[code] = (counts.rejectedByCode[code] ?? 0) + 1;
      }, next);
      progress.pagesApplied += 1;
      if (paused) return report("waiting");
    }
    if (!complete)
      return report(
        position.completedMark === state.completedMark
          ? "no_progress"
          : "page_limit",
      );
    if (!state.idsDue) return report("complete");

    phase = "ids";
    const ids = new Set<string>();
    do {
      if (changePages + progress.idPages === pageLimit)
        return report("page_limit");
      const page: Reply = await connector.readPage(null, link, { ids: true });
      if (page.code !== "page") return await failed(page);
      progress.idPages += 1;
      for (const record of page.records) {
        const key = listingKey(record);
        if (key) ids.add(key);
        else progress.idsRejected += 1;
      }
      link = page.nextLink;
    } while (link !== null);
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
      const page = await connector.readPage(null, null, { key });
      progress.lookups += 1;
      if (page.code !== "page") return await failed(page);
      const absent = !page.records.length && !target.held;
      const matches =
        page.records.length === 1 && listingKey(page.records[0]) === key;
      if (page.nextLink || (!absent && !matches))
        return report("invalid_lookup");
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
