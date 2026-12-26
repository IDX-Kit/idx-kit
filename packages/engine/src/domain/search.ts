import type { Display, PinsResponse, SearchResponse } from "@idx-kit/client";
import { pinLimit, type listPins, type searchListings } from "../db/search.ts";
import { listingData, listingDisplay, noExpiry } from "./detail.ts";
import { searchCursor } from "./search-query.ts";
import type { SearchContext } from "./search-query.ts";

type Pins = Awaited<ReturnType<typeof listPins>>;

function pageDisplay(
  feeds: Pins["feeds"],
  page: Pick<
    Pins["rows"][number],
    "page_blocks" | "ingested_at" | "refreshed_at"
  >[],
): Display {
  // Feed notices apply even to empty pages; listing page notices retain their order.
  const blocks = [
    ...feeds.flatMap((feed) => feed.display_blocks),
    ...page.flatMap((row) => row.page_blocks),
  ];
  const seen = new Set<string>();
  const unique = blocks.filter((block) => {
    const key = JSON.stringify(block);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const now = Date.now();
  const timestamps = [...feeds, ...page];
  const earliest = (field: "ingested_at" | "refreshed_at") =>
    new Date(
      timestamps.reduce(
        (time, row) => Math.min(time, row[field]?.getTime() ?? now),
        now,
      ),
    ).toISOString();
  return {
    rulesVersion: "1",
    blocks: unique,
    siteChromeOutsideListingBody: true,
    freshness: {
      sourceUpdatedAt: null,
      ingestedAt: earliest("ingested_at"),
      refreshedAt: earliest("refreshed_at"),
      expiresAt: noExpiry,
    },
  };
}

export function listingPins({ feeds, rows }: Pins): PinsResponse {
  const page = rows.slice(0, pinLimit);
  return {
    data: page.map((row) => ({
      id: row.id,
      longitude: row.longitude,
      latitude: row.latitude,
      price:
        row.price === null
          ? null
          : { amount: row.price, currency: row.currency! },
      display: listingDisplay(
        row,
        row.display_blocks,
        row.source_updated_at?.toISOString() ?? null,
      ),
    })),
    meta: { zoomIn: rows.length > pinLimit },
    display: pageDisplay(feeds, page),
  };
}

export function listingSearch(
  { feeds, rows, total }: Awaited<ReturnType<typeof searchListings>>,
  context: SearchContext,
): SearchResponse {
  const page = rows.slice(0, context.limit);
  const last = page.at(-1);
  const hasMore = rows.length > context.limit;
  return {
    data: page.map(listingData),
    meta: {
      ...(total === undefined ? {} : { total }),
      page: {
        limit: context.limit,
        hasMore,
        nextCursor:
          hasMore && last
            ? searchCursor(
                context,
                context.sort === "newest"
                  ? { date: last.market_date, id: last.id }
                  : { price: last.price, id: last.id },
              )
            : null,
      },
    },
    display: pageDisplay(feeds, page),
  };
}
