import type pg from "pg";
import type { DisplayBlock, Listing } from "@idx-kit/client";
import { HttpProblem } from "../http/problem.ts";
import { inquiryQueries } from "./inquiries.ts";
import { listFilters, listPins, searchListings } from "./search.ts";
import type { PinQuery, SearchQuery } from "../domain/search-query.ts";

export interface Database {
  query<T extends pg.QueryResultRow>(
    sql: string,
    values: unknown[],
  ): Promise<pg.QueryResult<T>>;
}

interface SiteKey {
  site_id: string;
  scopes: string[];
  key_id?: string;
  retry_after?: number | null;
}

const listingKey = `SELECT site_id, scopes,
  CASE WHEN 'listings:read' = ANY(scopes) THEN id END AS key_id,
  CASE WHEN 'listings:read' = ANY(scopes)
    THEN idx.charge_listing_request(id, listing_request_limit)
  END AS retry_after
  FROM idx.site_secret_keys
  WHERE secret_hash = $1 AND revoked_at IS NULL`;

export interface ListingDataRow {
  id: string;
  synthetic: boolean;
  status: string | null;
  price: string | null;
  currency: string | null;
  address: Listing["address"];
  bedrooms: string | null;
  details?: string | null;
  images: Listing["images"];
  withheld_fields: string[];
  display_blocks: DisplayBlock[];
  page_blocks: DisplayBlock[];
  source_updated_at: Date | null;
  ingested_at: Date;
  refreshed_at: Date;
  rules_version: string;
}

export interface ListingRow extends ListingDataRow {
  details: string | null;
  feed_blocks: DisplayBlock[];
}

function unavailable(cause: unknown, operation: string) {
  return new HttpProblem(
    503,
    "service_unavailable",
    "The service is temporarily unavailable.",
    { cause, operation },
  );
}

export async function readQuery<T extends pg.QueryResultRow>(
  pool: Database,
  sql: string,
  values: unknown[],
  operation: string,
) {
  try {
    return (await pool.query<T>(sql, values)).rows;
  } catch (cause) {
    throw unavailable(cause, operation);
  }
}
// Setup and upgrades put the refresh time before 1900 until the first change read finishes.
export const feedHasRefreshed =
  "f.refreshed_at >= timestamptz '1900-01-01 00:00:00+00'";

const listingColumns = (images = "l.images") =>
  `l.id, l.synthetic, l.status, l.price::text, l.currency,
  l.address, l.bedrooms::text, ${images}, l.withheld_fields, l.display_blocks, l.page_blocks,
  l.source_updated_at, l.ingested_at, f.rules_version,
  CASE WHEN ${feedHasRefreshed} THEN f.refreshed_at ELSE l.ingested_at END AS refreshed_at`;
const listingDetails = `(SELECT json_object_agg(name, value)::text
  FROM idx.public_listing_details WHERE listing_id = l.id)`;

// The unique mapping and the site/feed license key give at most one row per listing.
export const licensedRows = `FROM idx.listings l
  JOIN idx.source_mappings m ON m.listing_id = l.id
  JOIN idx.feeds f ON f.id = m.feed_id
  JOIN idx.data_licenses d ON d.feed_id = m.feed_id AND d.site_id = $1`;

export function licensedListing(firstImage = false, newest = false) {
  const images = firstImage
    ? `CASE WHEN l.images->0 IS NULL THEN l.images
        ELSE jsonb_build_array(l.images->0) END AS images`
    : undefined;
  const date = newest
    ? ", to_char(l.market_date, 'YYYY-MM-DD') AS market_date"
    : "";
  return `SELECT ${listingColumns(images)}${date} ${licensedRows}`;
}
export function repository(
  pool: Database,
  connectSearch?: () => Promise<pg.PoolClient>,
) {
  const query = <T extends pg.QueryResultRow>(
    sql: string,
    values: unknown[],
    operation: string,
  ) => readQuery<T>(pool, sql, values, operation);
  async function snapshot<T>(read: (db: Database) => Promise<T>) {
    const client = await connectSearch?.().catch((cause: unknown) => {
      throw unavailable(cause, "search.connect");
    });
    const db = client ?? pool;
    let discard = false;
    try {
      await readQuery(
        db,
        "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
        [],
        "search.begin",
      );
      const result = await read(db);
      await readQuery(db, "COMMIT", [], "search.commit");
      return result;
    } catch (error) {
      try {
        await db.query("ROLLBACK", []);
      } catch {
        discard = true;
      }
      throw error;
    } finally {
      client?.release(discard);
    }
  }
  return {
    ...inquiryQueries(pool),
    filters(site: string, choices: string[] = []) {
      return snapshot((db) => listFilters(db, site, choices));
    },
    pins(query: PinQuery) {
      return snapshot((db) => listPins(db, query));
    },
    search(query: SearchQuery) {
      return snapshot((db) => searchListings(db, query));
    },
    async key(hash: string, scope: string): Promise<SiteKey | undefined> {
      return (
        await query<SiteKey>(
          scope === "listings:read"
            ? listingKey
            : "SELECT site_id, scopes FROM idx.site_secret_keys WHERE secret_hash = $1 AND revoked_at IS NULL",
          [hash],
          "key.lookup",
        )
      )[0];
    },
    async listing(
      this: void,
      site: string,
      id: string,
      includeDetails = false,
    ): Promise<ListingRow | undefined> {
      return (
        await readQuery<ListingRow>(
          pool,
          `SELECT ${listingColumns()}, f.display_blocks AS feed_blocks,
          ${includeDetails ? listingDetails : "NULL::text"} AS details
        FROM idx.listings l
        JOIN LATERAL (
          SELECT f.display_blocks, f.refreshed_at, f.rules_version
          FROM idx.source_mappings m
          JOIN idx.feeds f ON f.id = m.feed_id
          JOIN idx.data_licenses d ON d.feed_id = f.id AND d.site_id = $1
          WHERE m.listing_id = l.id LIMIT 1
        ) f ON true
        WHERE l.id = $2 AND l.entire_listing_display`,
          [site, id],
          "listing.read",
        )
      )[0];
    },
  };
}
export type Repository = ReturnType<typeof repository>;
