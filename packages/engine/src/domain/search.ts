import type { SearchResponse } from "@idx-kit/client";
import type { searchListings } from "../db/search.ts";
import { listingData, noExpiry } from "./detail.ts";
import { searchCursor } from "./search-query.ts";
import type { SearchContext } from "./search-query.ts";

export function listingSearch(
  { feeds, rows, total }: Awaited<ReturnType<typeof searchListings>>,
  context: SearchContext,
): SearchResponse {
  const page = rows.slice(0, context.limit);
  const last = page.at(-1);
  const hasMore = rows.length > context.limit;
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
    display: {
      rulesVersion: "1",
      blocks: unique,
      siteChromeOutsideListingBody: true,
      freshness: {
        sourceUpdatedAt: null,
        ingestedAt: earliest("ingested_at"),
        refreshedAt: earliest("refreshed_at"),
        expiresAt: noExpiry,
      },
    },
  };
}
