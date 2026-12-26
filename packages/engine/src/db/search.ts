import { parseResoJson } from "../domain/reso-json.ts";
import type { DisplayBlock, ListFiltersResult } from "@idx-kit/client";
import type { SearchQuery } from "../domain/search-query.ts";
import fields from "../domain/reso-fields.json" with { type: "json" };
import { feedHasRefreshed, licensedListing, readQuery } from "./read.ts";
import type { Database, ListingDataRow } from "./read.ts";

export interface FeedRow {
  id: string;
  display_blocks: DisplayBlock[];
  ingested_at: Date | null;
  refreshed_at: Date | null;
  rules_version: string;
}

export async function searchListings(
  pool: Database,
  { context: c, last, images }: SearchQuery,
) {
  const refreshedAt = `CASE WHEN ${feedHasRefreshed} THEN f.refreshed_at END`;
  const feeds = await readQuery<FeedRow>(
    pool,
    `SELECT f.id, f.display_blocks, f.rules_version,
    ${refreshedAt} AS refreshed_at,
    COALESCE(f.oldest_listing_ingested_at, ${refreshedAt}) AS ingested_at
    FROM idx.feeds f JOIN idx.data_licenses d ON d.feed_id = f.id
    WHERE d.site_id = $1 ORDER BY f.id`,
    [c.site],
    "search.feeds",
  );
  const bounded = c.minPrice !== null || c.maxPrice !== null;
  // Separate equality, strict price and null ranges keep each continuation seekable.
  const ranges =
    last?.price === null ? [] : last ? ["tie", "price"] : ["price"];
  if (!bounded) ranges.push("unpriced");
  if (!feeds.length || !ranges.length) return { feeds, rows: [] };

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
        `(${doc}->${bind(field)}::text) @> ${bind(String(filter.is))}::jsonb`,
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
  const limit = `${bind(c.limit + 1)}::int`;
  const select = licensedListing(images === "first");
  const queries = ranges.map((range, index) => {
    const where = [...filters];
    if (range === "unpriced") {
      where.push("l.price IS NULL");
      if (last?.price === null) where.push(`l.id > ${bind(last.id)}`);
    } else {
      where.push("l.price IS NOT NULL");
      if (last) {
        const price = bind(last.price);
        where.push(
          `l.price ${range === "tie" ? "=" : c.sort === "price" ? ">" : "<"} ${price}::numeric`,
        );
        if (range === "tie") where.push(`l.id > ${bind(last.id)}`);
      }
    }
    // A non-null descending bedroom search can scan the price/bedroom index backward.
    let direction = "ASC NULLS LAST";
    if (c.sort === "-price") {
      direction =
        c.minBedrooms !== null && range !== "unpriced"
          ? "DESC"
          : "DESC NULLS LAST";
    }
    const seek = `${select} WHERE ${where.join(" AND ")}
      ORDER BY l.price ${direction}, l.id ASC LIMIT ${limit}`;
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
  const order = `page.price::numeric ${direction} NULLS LAST, page.id`;
  const pageSize = bind(c.limit);
  const names = bind(fields.search);
  // Fetch details after the seeks, skipping the extra row used for the cursor.
  const rows = await readQuery<ListingDataRow>(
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
  return { feeds, rows };
}

export async function listFilters(
  pool: Database,
  site: string,
  choices: string[],
): Promise<ListFiltersResult> {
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
      WHERE d.site_id = $1 GROUP BY key
    ), requested AS (
      SELECT field FROM catalog WHERE field = ANY($2::text[])
    ), distinct_values AS (
      SELECT DISTINCT field, details -> field AS raw
      FROM idx.data_licenses d JOIN idx.source_mappings m ON m.feed_id = d.feed_id
      JOIN idx.listings l ON l.id = m.listing_id
      -- Expand a compressed document just once for all requested fields.
      CROSS JOIN LATERAL (SELECT l.searchable_details || '{}'::jsonb AS details OFFSET 0) expanded
      CROSS JOIN requested
      WHERE cardinality($2::text[]) > 0 AND d.site_id = $1 AND l.entire_listing_display
    ), scalars AS (
      SELECT DISTINCT field, value FROM distinct_values
      CROSS JOIN LATERAL jsonb_path_query(raw, 'lax $[*]') AS item(value)
      WHERE jsonb_typeof(value) IN ('string', 'number', 'boolean')
    ), ranked AS (
      SELECT field, value, row_number() OVER (PARTITION BY field ORDER BY value) AS position
      FROM scalars
    )
    SELECT catalog.*, jsonb_agg(value ORDER BY position) FILTER (WHERE position <= 51)::text AS items
    FROM catalog LEFT JOIN ranked USING (field)
    GROUP BY catalog.field, catalog.type ORDER BY catalog.field`,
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
