import { HttpProblem } from "../http/problem.ts";
import { parseResoJson } from "../domain/reso-json.ts";
import type { DisplayBlock, ListFiltersResult } from "@idx-kit/client";
import type { PinQuery, SearchQuery } from "../domain/search-query.ts";
import fields from "../domain/reso-fields.json" with { type: "json" };
import {
  feedHasRefreshed,
  licensedListing,
  licensedRows,
  readQuery,
} from "./read.ts";
import type { Database, ListingDataRow } from "./read.ts";

interface FeedRow {
  id: string;
  display_blocks: DisplayBlock[];
  ingested_at: Date | null;
  refreshed_at: Date | null;
  rules_version: string;
}

async function searchFeeds(pool: Database, site: string) {
  const refreshedAt = `CASE WHEN ${feedHasRefreshed} THEN f.refreshed_at END`;
  const feeds = await readQuery<FeedRow>(
    pool,
    `SELECT f.id, f.display_blocks, f.rules_version,
    ${refreshedAt} AS refreshed_at,
    COALESCE(f.oldest_listing_ingested_at, ${refreshedAt}) AS ingested_at
    FROM idx.feeds f JOIN idx.data_licenses d ON d.feed_id = f.id
    WHERE d.site_id = $1 ORDER BY f.id`,
    [site],
    "search.feeds",
  );
  if (!feeds.length || feeds.some((feed) => feed.rules_version !== "1"))
    throw new HttpProblem(
      503,
      "display_rules_unavailable",
      "Listing display rules are temporarily unavailable.",
    );
  return feeds;
}

async function countHomes(db: Database, filters: string[], values: unknown[]) {
  // Restore the page timeout and recover the snapshot even if counting times out.
  await readQuery(db, "SAVEPOINT matches", [], "search.savepoint");
  try {
    await readQuery(
      db,
      "SET LOCAL statement_timeout = '500ms'",
      [],
      "search.timeout",
    );
    const [row] = await readQuery<{ total: string }>(
      db,
      `SELECT count(*) AS total ${licensedRows} WHERE ${filters.join(" AND ")}`,
      values,
      "search.count",
    );
    return Number(row.total);
  } catch (error) {
    if (
      error instanceof HttpProblem &&
      error.cause instanceof Error &&
      "code" in error.cause &&
      error.cause.code === "57014"
    )
      return null;
    throw error;
  } finally {
    await readQuery(db, "ROLLBACK TO matches", [], "search.restore");
  }
}

async function conditions(pool: Database, c: PinQuery) {
  const feeds = await searchFeeds(pool, c.site);
  const bounded = c.minPrice !== null || c.maxPrice !== null;
  // Give the planner the licensed feed IDs so it can start with a small feed.
  const values: unknown[] = [c.site, feeds.map((feed) => feed.id)];
  const bind = (value: unknown) => {
    values.push(value);
    return `$${values.length}`;
  };
  const filters = ["l.entire_listing_display", "m.feed_id = ANY($2::text[])"];
  if (c.street !== undefined)
    filters.push(
      `starts_with(lower(l.address->>'line1'), lower(${bind(c.street)}::text))`,
    );
  for (const filter of c.filters ?? []) {
    const { field } = filter;
    const doc = "l.searchable_details";
    if ("hasValue" in filter) {
      filters.push(`${doc} ? ${bind(field)}`);
    } else if ("anyOf" in filter) {
      const matches = filter.anyOf.flatMap((value) =>
        [value, [value]].map(
          (item) =>
            `${doc} @> ${bind(JSON.stringify({ [field]: item }))}::jsonb`,
        ),
      );
      filters.push(`(${matches.join(" OR ")})`);
    } else if ("is" in filter) {
      // A document index matches the key and common boolean independently.
      // Check just this value while walking the ordered page instead.
      filters.push(
        `(${doc}->${bind(field)}::text) = ${bind(String(filter.is))}::jsonb`,
      );
    } else {
      const name = bind(field);
      const value = `(${doc}->${name}::text)`;
      const date = (filter.atLeast ?? filter.atMost)!.includes("-", 1);
      const raw = `(${doc}->>${name}::text) COLLATE "C"`;
      const operand = date ? raw : value;
      const kind = date ? "text" : "jsonb";
      const bounds = [];
      if (filter.atLeast !== undefined)
        bounds.push(`${operand} >= ${bind(filter.atLeast)}::${kind}`);
      if (filter.atMost !== undefined)
        bounds.push(`${operand} <= ${bind(filter.atMost)}::${kind}`);
      const range = bounds.join(" AND ");
      filters.push(
        date
          ? `CASE WHEN ${range} THEN jsonb_typeof(${value}) = 'string'
            AND ${raw} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
            AND pg_input_is_valid(${raw}, 'date') END`
          : `(jsonb_typeof(${value}) = 'number' AND ${range})`,
      );
    }
  }
  if (c.city !== null)
    filters.push(`lower(l.address->>'city') = ${bind(c.city)}`);
  if (c.minBedrooms !== null)
    filters.push(`l.bedrooms >= ${bind(c.minBedrooms)}::bigint`);
  if (bounded) filters.push("l.currency = 'USD'");
  if (c.minPrice !== null)
    filters.push(`l.price >= ${bind(c.minPrice)}::numeric`);
  if (c.maxPrice !== null)
    filters.push(`l.price <= ${bind(c.maxPrice)}::numeric`);
  if (c.bounds) {
    filters.push("l.location IS NOT NULL");
    const [west, south, east, north] = c.bounds;
    const bottom = bind(south);
    const top = bind(north);
    const box = (left: number, right: number) => {
      const low = bind(left);
      const high = bind(right);
      // Recheck exact edges because geometric comparisons allow a small tolerance.
      return `(l.location <@ box(point(${low}, ${bottom}), point(${high}, ${top}))
        AND l.location[0] BETWEEN ${low} AND ${high}
        AND l.location[1] BETWEEN ${bottom} AND ${top})`;
    };
    filters.push(
      west <= east
        ? box(west, east)
        : `(${box(west, 180)} OR ${box(-180, east)})`,
    );
  }
  return { feeds, filters, values, bind, bounded };
}

export const pinLimit = 500;

export async function listPins(pool: Database, query: PinQuery) {
  const { feeds, filters, values, bind } = await conditions(pool, query);
  const rows = await readQuery<
    Pick<
      ListingDataRow,
      | "id"
      | "price"
      | "currency"
      | "display_blocks"
      | "page_blocks"
      | "rules_version"
      | "source_updated_at"
      | "ingested_at"
      | "refreshed_at"
    > & { longitude: number; latitude: number }
  >(
    pool,
    `SELECT l.id, l.location[0] AS longitude, l.location[1] AS latitude,
      l.price::text, l.currency, l.display_blocks, l.page_blocks, f.rules_version,
      l.source_updated_at, l.ingested_at,
      CASE WHEN ${feedHasRefreshed} THEN f.refreshed_at ELSE l.ingested_at END AS refreshed_at
    ${licensedRows} WHERE l.location IS NOT NULL AND ${filters.join(" AND ")}
    ORDER BY l.market_date DESC NULLS LAST, l.id LIMIT ${bind(pinLimit + 1)}`,
    values,
    "search.pins",
  );
  return { feeds, rows };
}

export async function searchListings(
  pool: Database,
  { context: c, last, images, total: requested }: SearchQuery,
) {
  const { feeds, filters, values, bind, bounded } = await conditions(pool, c);
  const newest = c.sort === "newest";
  const column = newest ? "l.market_date" : "l.price";
  const type = newest ? "date" : "numeric";
  const value = last && ("date" in last ? last.date : last.price);
  // Separate ties, strict comparisons and nulls keep each seek indexable.
  const ranges =
    last && value === null ? [] : last ? ["tie", "ranked"] : ["ranked"];
  if (newest || !bounded) ranges.push("missing");

  const total = requested ? await countHomes(pool, filters, values) : undefined;
  if (!ranges.length) return { feeds, rows: [], total };
  const limit = `${bind(c.limit + 1)}::int`;
  const select = licensedListing(images === "first", newest);
  const queries = ranges.map((range, index) => {
    const where = [...filters];
    if (range === "missing") {
      where.push(`${column} IS NULL`);
      if (last && value === null) where.push(`l.id > ${bind(last.id)}`);
    } else {
      where.push(`${column} IS NOT NULL`);
      if (last) {
        const operator = range === "tie" ? "=" : c.sort === "price" ? ">" : "<";
        where.push(`${column} ${operator} ${bind(value)}::${type}`);
        if (range === "tie") where.push(`l.id > ${bind(last.id)}`);
      }
    }
    // A non-null descending bedroom search can scan the price/bedroom index backward.
    let direction = newest ? "DESC NULLS LAST" : "ASC NULLS LAST";
    if (c.sort === "-price") {
      direction =
        c.minBedrooms !== null && range !== "missing"
          ? "DESC"
          : "DESC NULLS LAST";
    }
    const seek = `${select} WHERE ${where.join(" AND ")}
      ORDER BY ${column} ${direction}, l.id ASC LIMIT ${limit}`;
    if (index === 0) return seek;
    // Plan the seek with a fixed page size. The remaining limit can read
    // fewer rows from the CTE, or skip it if earlier ranges filled the page.
    const previous = ranges
      .slice(0, index)
      .map((name) => `(SELECT count(*) FROM ${name})`);
    return `WITH candidates AS MATERIALIZED (${seek})
      SELECT * FROM candidates
      LIMIT (${limit} - ${previous.join(" - ")})`;
  });
  let sql = queries[0];
  if (queries.length > 1) {
    const ctes = ranges.map(
      (range, index) => `${range} AS MATERIALIZED (${queries[index]})`,
    );
    const parts = ranges.map((range) => `SELECT * FROM ${range}`);
    sql = `WITH ${ctes.join(", ")} ${parts.join(" UNION ALL ")}`;
  }
  const direction = c.sort === "price" ? "ASC" : "DESC";
  const key = newest ? "page.market_date::date" : "page.price::numeric";
  const order = `${key} ${direction} NULLS LAST, page.id`;
  const pageSize = bind(c.limit);
  const names = bind(fields.search);
  // Fetch details after the seeks, skipping the extra row used for the cursor.
  const rows = await readQuery<ListingDataRow & { market_date: string | null }>(
    pool,
    `WITH page AS MATERIALIZED (${sql})
    SELECT page.*, CASE WHEN row_number() OVER (ORDER BY ${order}) <= ${pageSize}::int
      THEN (SELECT json_object_agg(name, value)::text FROM idx.public_listing_details
        WHERE listing_id = page.id AND name = ANY(${names}::text[]))
      END AS details
    FROM page ORDER BY ${order}`,
    values,
    "search.listings",
  );
  return { feeds, rows, total };
}

export async function listFilters(
  pool: Database,
  site: string,
  choices: string[],
): Promise<ListFiltersResult> {
  await searchFeeds(pool, site);
  const columns = choices.map((_, i) => `details -> ($2::text[])[${i + 1}]`);
  const rows = await readQuery<{
    field: string;
    type: string;
    items: string | null;
  }>(
    pool,
    `WITH catalog AS (
      SELECT key AS field, CASE WHEN min(value) = max(value) THEN min(value) ELSE 'mixed' END AS type
      FROM idx.feeds f JOIN idx.data_licenses d ON d.feed_id = f.id
      CROSS JOIN LATERAL jsonb_each_text(f.search_detail_catalog)
      WHERE d.site_id = $1 AND EXISTS (
        SELECT 1 FROM idx.listings l JOIN idx.source_mappings m ON m.listing_id = l.id
        WHERE m.feed_id = f.id AND l.entire_listing_display AND l.searchable_details ? key
      )
      GROUP BY key
    ), inventory AS MATERIALIZED (
      -- Read each compressed document once. Keep only the requested values.
      SELECT ARRAY[${columns.join(", ")}]::jsonb[] AS facts
      FROM idx.data_licenses d JOIN idx.source_mappings m ON m.feed_id = d.feed_id
      JOIN idx.listings l ON l.id = m.listing_id
      CROSS JOIN LATERAL (SELECT l.searchable_details || '{}'::jsonb AS details OFFSET 0) expanded
      WHERE d.site_id = $1 AND l.entire_listing_display
    )
    SELECT catalog.*, CASE WHEN field = ANY($2::text[]) THEN (
      SELECT jsonb_agg(value ORDER BY value)::text FROM (
        SELECT DISTINCT value FROM (
          SELECT DISTINCT facts[array_position($2::text[], field)] AS raw FROM inventory
        ) observed
        CROSS JOIN LATERAL jsonb_path_query(raw, 'lax $[*]') AS item(value)
        WHERE jsonb_typeof(value) IN ('string', 'number', 'boolean')
        ORDER BY value LIMIT 51
      ) sample
    ) END AS items FROM catalog ORDER BY field`,
    [site, choices],
    "search.filters",
  );
  return {
    data: rows.map(({ field, type, items }) => {
      if (!choices.includes(field)) return { field, type };
      const values = parseResoJson(items ?? "[]") as (
        string | number | boolean
      )[];
      return {
        field,
        type,
        choices: values.slice(0, 50),
        tooMany: values.length > 50,
      };
    }),
    meta: {},
  };
}
