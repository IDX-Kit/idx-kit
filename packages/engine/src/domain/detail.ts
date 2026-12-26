import type { Display, DisplayBlock, ListingResponse } from "@idx-kit/client";
import type { ListingDataRow, ListingRow } from "../db/read.ts";
import { HttpProblem } from "../http/problem.ts";
import { parseResoJson } from "./reso-json.ts";

export const noExpiry = "9999-12-31T23:59:59Z";

export function listingDisplay(
  row: Pick<ListingDataRow, "rules_version" | "ingested_at" | "refreshed_at">,
  blocks: DisplayBlock[],
  sourceUpdatedAt: string | null,
): Display {
  const rulesVersion = row.rules_version;
  if (rulesVersion !== "1")
    throw new HttpProblem(
      503,
      "display_rules_unavailable",
      "Listing display rules are temporarily unavailable.",
    );
  return {
    blocks,
    rulesVersion,
    siteChromeOutsideListingBody: true,
    freshness: {
      sourceUpdatedAt,
      ingestedAt: row.ingested_at.toISOString(),
      refreshedAt: row.refreshed_at.toISOString(),
      expiresAt: noExpiry,
    },
  };
}

export function listingData(row: ListingDataRow): ListingResponse["data"] {
  const withheldFields = row.withheld_fields;
  let images = row.images;
  if (withheldFields.includes("address")) {
    images = withheldFields.includes("images") ? null : [];
  }
  return {
    id: row.id,
    synthetic: row.synthetic,
    status: row.status,
    price:
      row.price === null
        ? null
        : { amount: row.price, currency: row.currency! },
    address: row.address,
    bedrooms: row.bedrooms === null ? null : Number(row.bedrooms),
    ...(row.details && {
      details: parseResoJson(row.details) as ListingResponse["data"]["details"],
    }),
    images,
    withheldFields,
    display: listingDisplay(
      row,
      row.display_blocks,
      row.source_updated_at?.toISOString() ?? null,
    ),
  };
}

export function listingDetail(row: ListingRow): ListingResponse {
  return {
    data: listingData(row),
    meta: {},
    display: listingDisplay(
      row,
      [...row.feed_blocks, ...row.page_blocks],
      null,
    ),
  };
}
