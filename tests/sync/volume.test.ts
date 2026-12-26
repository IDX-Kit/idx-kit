import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import { FixtureConnector } from "@idx-kit/engine/src/connectors/fixture.ts";
import { migrate } from "@idx-kit/engine/src/db/migrate.ts";
import { repository } from "@idx-kit/engine/src/db/read.ts";
import {
  listFilters,
  listPins,
  searchListings,
} from "@idx-kit/engine/src/db/search.ts";
import {
  searchQuery,
  searchSchema,
} from "@idx-kit/engine/src/domain/search-query.ts";
import { prepareDatabase } from "@idx-kit/engine/src/runtime/sync-prepare.ts";
import { parseFeedSettings } from "@idx-kit/engine/src/runtime/sync-feed-settings.ts";
import { runSync, syncFailure } from "@idx-kit/engine/src/sync/run.ts";
import { fixtureDisclosures } from "../api/listing-page.ts";
import { explainSearch, flatten, summarizeSearch } from "../api/search-plan.ts";
import { connectWriter, feedToken, page, standIn } from "./feed.ts";
import { changeFilter, feedPage, replySize } from "./stand-in-records.ts";

test(
  "a first load over 500 pages resumes at a shared timestamp before the ID-only check",
  { timeout: 240_000 },
  async (t) => {
    const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    t.after(() => db.end());
    const fixtures = await new FixtureConnector().read();
    const count = 100_001;
    const key = (index: number) =>
      `Synthetic measured home ${String(index).padStart(6, "0")}`;
    const revision = "2025-01-01T00:00:00.000000Z";
    const cutoff = "2025-01-02T00:00:00.000000Z";
    const boundary = 99_600;
    let withdrew = false;
    let unavailable = false;
    let fullRecords = 0;
    let idRecords = 0;
    let idCap = 1000;
    let peakIdRss = 0;
    const filter = "StandardStatus ne 'Closed'";
    const respond = (url: URL) => {
      const ids = url.searchParams.get("$select") === "ListingKey";
      const { since = "", afterKey } = changeFilter(url);
      if (!ids && unavailable) return page([]);
      if (since > cutoff) return page([]);
      const start = Math.max(
        since > revision ? boundary : 0,
        afterKey ? Number(afterKey.slice(-6)) + 1 : 0,
      );
      const end = Math.min(count, start + replySize(url, ids ? idCap : 200));
      const rows = Array.from({ length: end - start }, (_, index) => {
        const number = start + index;
        const ListingKey = key(number);
        return ids
          ? { ListingKey }
          : {
              ...fixtures.listings[0].source,
              ListingKey,
              ModificationTimestamp: number < boundary ? revision : cutoff,
              InternetEntireListingDisplayYN: !(
                withdrew && number === boundary
              ),
            };
      });
      if (ids) {
        idRecords += rows.length;
        peakIdRss = Math.max(peakIdRss, process.memoryUsage.rss());
      } else {
        fullRecords += rows.length;
      }
      return page(rows);
    };
    const upstream = await standIn(t, respond, { filter });
    const feed = {
      feedId: "feed_sync_volume",
      propertyUrl: new URL(upstream.propertyUrl),
      changeField: "ModificationTimestamp",
      synthetic: true,
      disclosures: fixtureDisclosures(fixtures, fixtures.feeds[0].id),
    };
    feed.propertyUrl.searchParams.set("$filter", filter);
    await prepareDatabase(
      db,
      parseFeedSettings({ ...feed, propertyUrl: feed.propertyUrl.href }),
    );
    const writer = await connectWriter(t);
    const elapsed = (start: number) => Math.round(performance.now() - start);
    const loadedAt = performance.now();
    const loaded = await runSync(writer, feed, feedToken);
    assert.equal(loaded.code, "page_limit");
    assert.equal(loaded.pagesApplied, 500);
    assert.equal(loaded.counts.accepted, 100_000);
    assert.equal(upstream.calls.length, 500);
    withdrew = true;
    const ageCheck = (instant: Date | null) =>
      db.query(
        "UPDATE idx.feed_sync_positions SET ids_checked_at = $2 WHERE feed_id = $1",
        [feed.feedId, instant],
      );
    await ageCheck(new Date());
    unavailable = true;
    const empty = await runSync(writer, feed, feedToken);
    assert.equal(empty.code, "complete");
    assert.equal(empty.counts.accepted, 0);
    assert.equal(empty.idPages, 0);
    const catalog = await db.query(
      `SELECT search_detail_catalog->'PropertyType' AS property_type
      FROM idx.feeds WHERE id = $1`,
      [feed.feedId],
    );
    assert.deepEqual(catalog.rows, [{ property_type: "text" }]);
    unavailable = false;
    const resumedAt = upstream.calls.length;
    const resumed = await runSync(writer, feed, feedToken);
    assert.equal(resumed.code, "complete");
    assert.equal(resumed.pagesApplied, 3);
    assert.equal(resumed.counts.accepted, count - boundary);
    const resumedQuery = new URLSearchParams(upstream.calls[resumedAt].query);
    assert.equal(
      resumedQuery.get("$filter"),
      `(${filter}) and ModificationTimestamp ge 2025-01-01T23:50:00.000000Z`,
    );
    assert.equal(resumedQuery.get("$top"), "200");
    const shown = (source: string) =>
      db.query(
        `SELECT l.id FROM idx.source_mappings m JOIN idx.listings l ON l.id = m.listing_id
        WHERE m.feed_id = $1 AND m.source_key = $2`,
        [feed.feedId, source],
      );
    assert.equal((await shown(key(boundary))).rowCount, 0);
    assert.equal((await shown(key(count - 1))).rowCount, 1);
    assert.equal(fullRecords, 100_000 + resumed.counts.accepted);
    assert.equal(idRecords, 0);
    t.diagnostic(
      `Initial load across two populated runs: ${elapsed(loadedAt)} ms for ${count} homes`,
    );
    await ageCheck(null);

    const calls = upstream.calls.length;
    const beforeFullRecords = fullRecords;
    const started = performance.now();
    const beforeRss = process.memoryUsage.rss();
    const checked = await runSync(writer, feed, feedToken);
    const rss = Math.max(peakIdRss, process.memoryUsage.rss());
    assert.equal(checked.code, "complete");
    assert.equal(checked.idsChecked, true);
    assert.equal(checked.pagesApplied, resumed.pagesApplied);
    assert.equal(checked.idPages, 102);
    assert.equal(checked.lookups, 0);
    assert.equal(fullRecords - beforeFullRecords, resumed.counts.accepted);
    assert.equal(idRecords, count);
    const changeRequests = checked.pagesApplied + 1;
    assert.equal(
      upstream.calls.length - calls,
      changeRequests + checked.idPages,
    );
    for (const call of upstream.calls.slice(calls + changeRequests))
      assert.equal(
        new URLSearchParams(call.query).get("$select"),
        "ListingKey",
      );
    t.diagnostic(
      `ID check: ${elapsed(started)} ms, RSS ${beforeRss} bytes before and ${rss} bytes at the highest sampled point`,
    );
    const { rows } = await db.query(
      "SELECT count(*)::int AS shown FROM idx.source_mappings m JOIN idx.listings l ON l.id = m.listing_id WHERE m.feed_id = $1 AND l.entire_listing_display",
      [feed.feedId],
    );
    assert.equal(rows[0].shown, count - 1);

    await ageCheck(null);
    idCap = 200;
    const incomplete = await runSync(writer, feed, feedToken);
    assert.equal(incomplete.code, "id_page_limit");
    assert.match(syncFailure(incomplete) ?? "", /id_page_limit/);
    assert.equal(incomplete.idPages + incomplete.pagesApplied + 1, 500);
    assert.equal(incomplete.lookups, 0);
    assert.equal(incomplete.idsChecked, false);

    await t.test(
      "an interrupted first load resumes from the earliest supported timestamp",
      async (t) => {
        const keys = [
          "Synthetic earliest A",
          "Synthetic earliest B",
          "Synthetic later C",
        ];
        const homes = keys.map((ListingKey, index) => ({
          ...fixtures.listings[0].source,
          ListingKey,
          ModificationTimestamp: index < 2 ? "0001-01-01T00:00:00Z" : revision,
        }));
        let available = false;
        const earliestFeed = await standIn(t, (url) => {
          if (!available && url.searchParams.has("$filter"))
            return { status: 503 };
          return feedPage(url, homes, 2);
        });
        const settings = {
          ...feed,
          feedId: "feed_sync_earliest",
          propertyUrl: new URL(earliestFeed.propertyUrl),
        };
        await prepareDatabase(
          db,
          parseFeedSettings({
            ...settings,
            propertyUrl: settings.propertyUrl.href,
          }),
        );
        const interrupted = await runSync(writer, settings, feedToken);
        assert.equal(interrupted.code, "http_error");
        assert.equal(interrupted.pagesApplied, 1);

        available = true;
        const calls = earliestFeed.calls.length;
        assert.equal(
          (await runSync(writer, settings, feedToken)).code,
          "complete",
        );
        const query = new URLSearchParams(earliestFeed.calls[calls].query);
        assert.equal(
          query.get("$filter"),
          "ModificationTimestamp ge 0001-01-01T00:00:00.000000Z",
        );
        const { rows } = await db.query(
          `SELECT m.source_key FROM idx.source_mappings m JOIN idx.listings l ON l.id = m.listing_id
          WHERE m.feed_id = $1 AND l.entire_listing_display ORDER BY m.source_key`,
          [settings.feedId],
        );
        assert.deepEqual(
          rows.map(({ source_key }) => source_key),
          keys,
        );
      },
    );
  },
);

test("approved details can be filtered at 100,000 wide listings", async (t) => {
  const connect = async (connectionString: string | undefined) => {
    assert.ok(connectionString);
    const url = new URL(connectionString);
    url.pathname = "/idx_search_volume";
    const client = new pg.Client({ connectionString: url.href });
    await client.connect();
    t.after(() => client.end());
    return client;
  };
  const db = await connect(process.env.DATABASE_URL);
  const runtime = await connect(process.env.RUNTIME_DATABASE_URL);
  assert.deepEqual((await runtime.query("SELECT current_user")).rows, [
    { current_user: "idx_runtime" },
  ]);
  await migrate(db);
  const {
    rows: [{ definition }],
  } = await db.query<{ definition: string }>(
    "SELECT pg_get_indexdef('idx.listings_searchable_details'::regclass) AS definition",
  );
  await db.query("DROP INDEX idx.listings_searchable_details");
  const time = async (label: string, sql: string) => {
    const start = performance.now();
    await db.query(sql);
    t.diagnostic(`${label}: ${Math.round(performance.now() - start)} ms`);
  };
  await time(
    "Load listings and fill searchable copies",
    `
      BEGIN;
      INSERT INTO idx.feeds (id, refreshed_at, display_blocks, rules_version, public_detail_names)
      VALUES ('feed_search_volume', now(), '[]', '1',
        ARRAY(SELECT 'LocalDetail' || n FROM generate_series(1, 193) n)
        || ARRAY['ListingId', 'PropertyType', 'GarageYN', 'LivingArea', 'OnMarketDate', 'Latitude', 'Longitude']);
      INSERT INTO idx.feeds (id, refreshed_at, display_blocks, rules_version, public_detail_names)
      SELECT 'feed_search_other', refreshed_at, '[]', '1', public_detail_names FROM idx.feeds;
      INSERT INTO idx.sites VALUES ('site_search_volume');
      INSERT INTO idx.data_licenses VALUES ('site_search_volume', 'feed_search_volume');
      INSERT INTO idx.source_mappings (feed_id, source_key, listing_id)
      SELECT CASE WHEN n = 2 THEN 'feed_search_other' ELSE 'feed_search_volume' END,
        'lst_volume_' || n, 'lst_volume_' || n FROM generate_series(1, 100000) n;
      INSERT INTO idx.listings (id, synthetic, price, currency, address, withheld_fields, entire_listing_display,
          display_blocks, page_blocks, ingested_at, property_details)
        SELECT 'lst_volume_' || n, true, 300000 + n % 5000 * 100, 'USD',
          jsonb_build_object('line1', n || ' Synthetic Lane', 'city', 'Synthetic city ' || (n % 1000)), '{}', true, '[]', '[]', now(),
          (extras.details || jsonb_strip_nulls(jsonb_build_object(
            'Longitude', -70 + (n % 500) / 100.0,
            'Latitude', 25 + ((n - 1) / 500) / 100.0,
            'ListingId', 'Synthetic-' || n,
            'PropertyType', CASE WHEN n <= 2 THEN 'Land' ELSE 'Residential' END,
            'GarageYN', n <= 100,
            'LivingArea', CASE WHEN n % 31 = 0 THEN '["Unknown"]'::jsonb ELSE to_jsonb(1000 + n / 10.0) END,
            'OnMarketDate', CASE
              WHEN n <= 2 THEN '"2025-02-28"'::jsonb
              WHEN n = 3 THEN '20250102'::jsonb
              WHEN n = 4 THEN '"2025-02-29"'::jsonb
              WHEN n % 37 = 0 THEN '"Unknown"'::jsonb
              ELSE to_jsonb(date '2025-03-01' + n) END,
            'LocalHiddenFeature', CASE WHEN n % 20 = 0 THEN 'Synthetic extra' END)))::json
        FROM generate_series(1, 100000) n
        CROSS JOIN LATERAL (
          SELECT jsonb_object_agg('LocalDetail' || field, CASE
            WHEN field % 5 = 0 THEN to_jsonb(n % (field + 2) = 0)
            WHEN field = 1 AND n % 2 = 0 THEN to_jsonb(n % 100)
            WHEN field % 5 = 2 THEN to_jsonb((n + field) % 400)
            WHEN field % 5 = 3 THEN jsonb_build_array('Synthetic feature ' || ((n + field) % 13))
            ELSE to_jsonb('Synthetic value ' || ((n * field) % 127)) END) AS details
          FROM generate_series(1, 193) field
        ) extras;
      COMMIT;
    `,
  );
  await db.query("ANALYZE idx.feeds, idx.data_licenses, idx.source_mappings");
  await time(
    "Change shown details",
    `UPDATE idx.feeds SET public_detail_names =
    array_remove(public_detail_names, 'LocalDetail4') || 'LocalHiddenFeature'::text
    WHERE id = 'feed_search_volume'`,
  );
  await time(
    "Rebuild detail catalog",
    "SELECT idx.refresh_search_detail_catalog('feed_search_volume')",
  );
  await db.query("VACUUM (ANALYZE) idx.listings");
  const {
    rows: [proof],
  } = await db.query(`
    SELECT (SELECT sum(pg_column_size(searchable_details)) FROM idx.listings) AS copy_bytes,
      pg_table_size('idx.listings') AS table_bytes,
      search_detail_catalog -> 'LocalDetail1' AS mixed,
      search_detail_catalog -> 'LocalDetail5' AS boolean
    FROM idx.feeds WHERE id = 'feed_search_volume'
  `);
  assert.equal(proof.mixed, "mixed");
  assert.equal(proof.boolean, "boolean");
  t.diagnostic(
    `Storage at 100,000 homes: copy ${proof.copy_bytes} bytes, listing table ${proof.table_bytes} bytes (includes the copy and excludes indexes)`,
  );
  await runtime.query("SET statement_timeout = '2s'");
  await time("Build GIN index", definition);
  const site = "site_search_volume";
  const garage = { field: "GarageYN", is: true };
  const area = { field: "LivingArea", atLeast: "1000.1", atMost: "1000.2" };
  const land = { field: "PropertyType", anyOf: ["Land"] };
  const residential = { field: "PropertyType", anyOf: ["Residential"] };
  const cases = [
    ["Newest", undefined, 51, "newest"],
    ["Newest common", [residential], 51, "newest"],
    ["Newest rare", [land], 1, "newest"],
    ["Price ascending", undefined, 51, "price"],
    ["Price descending", undefined, 51, "-price"],
    ["Common choice", [residential], 51],
    ["Rare choice", [land], 1],
    ["Yes/no", [garage], 51],
    ["Number range", [area], 1],
    [
      "Date range",
      [{ field: "OnMarketDate", atLeast: "2025-01-02", atMost: "2025-03-01" }],
      1,
    ],
    ["Three filters", [garage, area, land], 1],
    ["Street", undefined, 1, "price", "1 synthetic"],
    ["MLS number", [{ field: "ListingId", anyOf: ["Synthetic-1"] }], 1],
  ] as const;
  for (const [label, filters, expected, sort, street] of cases) {
    await t.test(label, async () => {
      const query = searchQuery(
        searchSchema.parse({
          filters: JSON.stringify(filters),
          street,
          sort,
          limit: "50",
        }),
        site,
      );
      const start = performance.now();
      const { rows } = await searchListings(runtime, query);
      t.diagnostic(
        `Ordered ${label}: ${Math.round(performance.now() - start)} ms`,
      );
      if (label === "Newest rare") {
        const { database, queries } = explainSearch(runtime);
        await searchListings(database, query);
        const result = summarizeSearch(queries);
        t.diagnostic(`Newest rare plan: ${result.rows} rows, ${result.plan}`);
      }
      assert.equal(rows.length, expected);
      if (expected === 1) assert.equal(rows[0].id, "lst_volume_1");
    });
  }
  const reader = repository(runtime);
  const city = "-69.2,25.2,-69,25.4";
  for (const [label, bounds, detail] of [
    ["City", city, undefined],
    ["Region", "-69,25.1,-67,26.6", undefined],
    ["City with detail", city, [{ field: "LocalDetail5", is: true }]],
  ] as const) {
    const query = searchQuery(
      searchSchema.parse({ bounds, filters: JSON.stringify(detail) }),
      site,
    );
    for (const mode of ["search", "pins"]) {
      const start = performance.now();
      const result =
        mode === "pins"
          ? await reader.pins(query.context)
          : await reader.search(query);
      const ms = performance.now() - start;
      const { database, queries } = explainSearch(runtime);
      if (mode === "pins") await listPins(database, query.context);
      else await searchListings(database, query);
      const indexed = queries.some(({ plan }) =>
        flatten(plan).some(
          (node) =>
            node["Index Name"] === "listings_location" &&
            node["Actual Loops"] > 0,
        ),
      );
      t.diagnostic(
        `${label} ${mode}: ${ms.toFixed(1)} ms, location index: ${indexed}`,
      );
      assert.ok(ms < 2000);
      assert.ok(indexed);
      assert.ok(result.rows.length > 0);
      if (mode === "pins" && label === "Region")
        assert.equal(result.rows.length, 501);
    }
  }
  for (const [label, filters, expected] of [
    ["Unfiltered", undefined, 99_999],
    ["Common", [residential], 99_998],
    ["Rare", [land], 1],
  ] as const) {
    for (const total of [undefined, "true"]) {
      const query = searchQuery(
        searchSchema.parse({ filters: JSON.stringify(filters), total }),
        site,
      );
      const start = performance.now();
      const result = await reader.search(query);
      const ms = Math.round(performance.now() - start);
      const mode = total ? `total=true (${result.total})` : "without total";
      t.diagnostic(`${label} ${mode}: ${ms} ms`);
      assert.equal(result.rows.length, Math.min(expected, 21));
      if (result.total !== null)
        assert.equal(result.total, total ? expected : undefined);
    }
  }
  const namesStart = performance.now();
  const catalog = await listFilters(runtime, site, []);
  t.diagnostic(
    `Filter names: ${Math.round(performance.now() - namesStart)} ms for ${catalog.data.length} fields`,
  );
  assert.equal(catalog.data.length, 200);
  const names = [
    "PropertyType",
    "GarageYN",
    "LocalDetail3",
    "LocalDetail5",
    "ListingId",
  ];
  const start = performance.now();
  const { data } = await listFilters(runtime, site, names);
  t.diagnostic(
    `Five choice lists: ${Math.round(performance.now() - start)} ms`,
  );
  assert.equal(data.filter((item) => item.choices?.length).length, 5);
  assert.equal(data.find((item) => item.field === "ListingId")?.tooMany, true);
});
