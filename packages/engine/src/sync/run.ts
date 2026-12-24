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
  InvalidLookup,
  listingFeedTransaction,
  updateListingFreshness,
  writeListingPage,
} from "../db/listings.ts";
import type { ListingPageDisclosures } from "../db/listings.ts";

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
    lookups: 0,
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
    if (reply.code === "continuation_rejected" && phase === "changes") {
      await save(async () => {}, {
        ...position,
        nextLink: null,
        startedAt: null,
      });
    }
    if (reply.retryAfter !== undefined)
      await saveFeedWait(client, feedId, propertyUrl.href, reply.retryAfter);
    return report(reply.code, reply.status);
  }

  const mapRecords = (records: unknown[]) =>
    records.map((record) => mapResoRecord(record, synthetic, changeField));

  try {
    const state = await listingFeedTransaction(client, feedId, async () => {
      const state = await readFeedState(client, feedId);
      if (state?.address === propertyUrl.href && !state.waiting)
        await applyDisclosures(client, feedId, disclosures);
      return state;
    });
    if (!state) return report("missing_feed");
    if (state.address !== propertyUrl.href) return report("address_changed");
    if (state.waiting) return report("waiting");
    position = state;
    const started = state.startedAt ?? state.now;
    const mark = new Date(started.getTime() - overlapMs).toISOString();
    for (;;) {
      const page = await connector.readPage(
        position.completedMark,
        position.nextLink,
        { changeField },
      );
      if (page.code !== "page") return await failed(page);
      const next = {
        ...position,
        nextLink: page.nextLink,
        startedAt: page.nextLink === null ? null : started,
        completedMark: page.nextLink === null ? mark : position.completedMark,
      };
      await save(async () => {
        const saved = await writeListingPage(
          client,
          feedId,
          mapRecords(page.records),
        );
        if (page.nextLink === null) {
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
      if (page.nextLink === null) break;
      if (progress.pagesApplied === pageLimit) return report("page_limit");
    }
    if (!state.idsDue) return report("complete");

    phase = "ids";
    const ids = new Set<string>();
    let link: string | null = null;
    do {
      if (progress.pagesApplied + progress.idPages === pageLimit)
        return report("page_limit");
      const page: Reply = await connector.readPage(null, link, { ids: true });
      if (page.code !== "page") return await failed(page);
      progress.idPages += 1;
      for (const record of page.records) {
        const key = listingKey(record);
        if (!key) return report("invalid_ids");
        ids.add(key);
      }
      link = page.nextLink;
    } while (link !== null);
    if (!ids.size) return report("empty_ids");

    const { rows: targets } = await client.query<{
      source_key: string;
      candidate: string;
      held: boolean;
    }>(
      `WITH known AS MATERIALIZED (
        SELECT m.source_key, m.listing_id AS candidate, m.held_at, l.entire_listing_display AS shown
        FROM idx.source_mappings m LEFT JOIN idx.listings l ON l.id = m.listing_id
        WHERE m.feed_id = $1
      ), ids AS (SELECT unnest($2::text[]) AS source_key), targets AS (
        (SELECT source_key FROM known WHERE shown EXCEPT SELECT source_key FROM ids)
        UNION ALL
        (SELECT source_key FROM known WHERE held_at IS NOT NULL INTERSECT SELECT source_key FROM ids)
      )
      SELECT source_key, candidate, held_at IS NOT NULL AS held
      FROM known JOIN targets USING (source_key)
      ORDER BY held_at NULLS FIRST, source_key LIMIT $3`,
      [feedId, [...ids], lookupLimit + 1],
    );
    for (const target of targets.slice(0, lookupLimit)) {
      if (paused) return report("waiting");
      const key = target.source_key;
      if (target.held) {
        // Rotate unsuccessful confirmations through the held homes.
        await save(() =>
          client.query(
            "UPDATE idx.source_mappings SET held_at = statement_timestamp() WHERE feed_id = $1 AND source_key = $2",
            [feedId, key],
          ),
        );
      }
      if (paused) return report("waiting");
      const page = await connector.readPage(null, null, { key });
      progress.lookups += 1;
      if (page.code !== "page") return await failed(page);
      const [record] = page.records;
      if (
        page.nextLink ||
        page.records.length > 1 ||
        (page.records.length && listingKey(record) !== key)
      )
        return report("invalid_lookup");
      if (!page.records.length && target.held) return report("invalid_lookup");
      await save(async () => {
        if (page.records.length) {
          await writeListingPage(
            client,
            feedId,
            mapRecords(page.records),
            target.held ? "held" : "missing",
          );
        } else {
          await holdListings(client, feedId, [target]);
        }
      });
      if (!page.records.length) progress.removed += 1;
    }
    const missing = targets[lookupLimit]?.held === false;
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
    if (error instanceof InvalidLookup) return report("invalid_lookup");
    return report("write_failed");
  }
}

export function syncFailure({
  code,
  counts,
}: Awaited<ReturnType<typeof runSync>>) {
  if (code === "complete") {
    if (!counts.accepted && counts.rejected)
      return "No change record could be used. Check the rejection counts.";
  } else if (
    !["page_limit", "lookup_limit", "waiting", "position_changed"].includes(
      code,
    )
  ) {
    return `Listing sync failed (${code}).`;
  }
}
