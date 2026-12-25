import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import { FixtureConnector } from "@idx-kit/engine/src/connectors/fixture.ts";
import { licensedListing } from "@idx-kit/engine/src/db/read.ts";
import { prepareDatabase } from "@idx-kit/engine/src/runtime/sync-prepare.ts";
import { parseFeedSettings } from "@idx-kit/engine/src/runtime/sync-feed-settings.ts";
import { runSync, syncFailure } from "@idx-kit/engine/src/sync/run.ts";
import { fixtureDisclosures } from "../api/listing-page.ts";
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
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  t.after(() => db.end());
  await db.query("BEGIN");
  try {
    await db.query(`
      TRUNCATE idx.feeds, idx.listings CASCADE;
      INSERT INTO idx.feeds (id, refreshed_at, display_blocks, rules_version, public_detail_names)
      VALUES ('feed_search_volume', now(), '[]', '1',
        ARRAY(SELECT 'LocalDetail' || n FROM generate_series(1, 196) n)
        || ARRAY['PropertyType', 'GarageYN', 'LivingArea', 'OnMarketDate']);
      INSERT INTO idx.feeds (id, refreshed_at, display_blocks, rules_version, public_detail_names)
      SELECT 'feed_search_other', refreshed_at, '[]', '1', public_detail_names FROM idx.feeds;
      INSERT INTO idx.sites VALUES ('site_search_volume');
      INSERT INTO idx.data_licenses VALUES ('site_search_volume', 'feed_search_volume');
      WITH saved AS (
        INSERT INTO idx.listings (id, synthetic, price, currency, address, withheld_fields, entire_listing_display,
          display_blocks, page_blocks, ingested_at, property_details)
        SELECT 'lst_volume_' || n, true, 300000 + n % 5000 * 100, 'USD',
          jsonb_build_object('city', 'Synthetic city ' || (n % 1000)), '{}', true, '[]', '[]', now(),
          (extras.details || jsonb_strip_nulls(jsonb_build_object(
            'PropertyType', CASE WHEN n <= 2 THEN 'Land' ELSE 'Residential' END,
            'GarageYN', n <= 100,
            'LivingArea', CASE WHEN n % 31 = 0 THEN '["Unknown"]'::jsonb ELSE to_jsonb(1000 + n / 10.0) END,
            'OnMarketDate', CASE WHEN n % 37 = 0 THEN 'Unknown' ELSE (date '2025-01-01' + GREATEST(1, n - 1))::text END,
            'LocalHiddenFeature', CASE WHEN n % 20 = 0 THEN 'Synthetic extra' END)))::json
        FROM generate_series(1, 100000) n
        CROSS JOIN LATERAL (
          SELECT jsonb_object_agg('LocalDetail' || field, CASE
            WHEN field % 5 = 0 THEN to_jsonb(n % (field + 2) = 0)
            WHEN field = 1 AND n % 2 = 0 THEN to_jsonb(n % 100)
            WHEN field % 5 = 2 THEN to_jsonb((n + field) % 400)
            WHEN field % 5 = 3 THEN jsonb_build_array('Synthetic feature ' || ((n + field) % 13))
            ELSE to_jsonb('Synthetic value ' || ((n * field) % 127)) END) AS details
          FROM generate_series(1, 196) field
        ) extras RETURNING id
      )
      INSERT INTO idx.source_mappings (feed_id, source_key, listing_id)
      SELECT CASE WHEN id = 'lst_volume_2' THEN 'feed_search_other' ELSE 'feed_search_volume' END, id, id FROM saved;
    `);
    const time = async (label: string, sql: string) => {
      const start = performance.now();
      await db.query(sql);
      t.diagnostic(`${label}: ${Math.round(performance.now() - start)} ms`);
    };
    await time(
      "Fill searchable copy",
      "SELECT idx.refresh_search_details(id, public_detail_names) FROM idx.feeds",
    );
    await db.query("REINDEX INDEX idx.listings_searchable_details");
    await db.query("ANALYZE idx.listings, idx.source_mappings");
    await db.query("SET LOCAL statement_timeout = '60s'");
    await time("Change shown details", `UPDATE idx.feeds SET public_detail_names =
      array_remove(public_detail_names, 'LocalDetail4') || 'LocalHiddenFeature'::text
      WHERE id = 'feed_search_volume'`);
    await time(
      "Rebuild detail catalog",
      "SELECT idx.refresh_search_detail_catalog('feed_search_volume')",
    );
    const {
      rows: [proof],
    } = await db.query(`
      SELECT (SELECT sum(pg_column_size(searchable_details)) FROM idx.listings) AS copy_bytes,
        pg_table_size('idx.listings') AS table_bytes,
        pg_relation_size('idx.listings_searchable_details') AS index_bytes,
        search_detail_catalog -> 'LocalDetail1' AS mixed,
        search_detail_catalog -> 'LocalDetail5' AS boolean,
        search_detail_catalog -> 'LocalHiddenFeature' AS added,
        search_detail_catalog -> 'LocalDetail4' AS removed
      FROM idx.feeds WHERE id = 'feed_search_volume'
    `);
    assert.equal(proof.mixed, "mixed");
    assert.equal(proof.boolean, "boolean");
    assert.equal(proof.added, "text");
    assert.equal(proof.removed, null);
    t.diagnostic(
      `Storage at 100,000 homes: copy ${proof.copy_bytes} bytes, index ${proof.index_bytes} bytes, listing table ${proof.table_bytes} bytes (includes the copy and excludes indexes)`,
    );
    const measure = async (predicate: string, expected: number) => {
      const times = [];
      for (let attempt = 0; attempt < 3; attempt++) {
        const start = performance.now();
        const result = await db.query(
          `${licensedListing()}
          WHERE m.feed_id = ANY($2::text[]) AND l.entire_listing_display AND l.price IS NOT NULL AND ${predicate}
          ORDER BY l.price ASC NULLS LAST, l.id LIMIT $3`,
          ["site_search_volume", ["feed_search_volume"], 51],
        );
        times.push(performance.now() - start);
        assert.equal(result.rowCount, expected);
      }
      return times.sort((a, b) => a - b);
    };
    const city = "lower(l.address->>'city') = 'synthetic city 1'";
    await db.query("SAVEPOINT city_samples");
    await db.query(`ALTER TABLE idx.listings ALTER COLUMN address SET STATISTICS -1,
      ALTER COLUMN images SET STATISTICS -1;
      ANALYZE idx.listings`);
    await db.query("SET LOCAL statement_timeout = '2s'");
    const withSamples = await measure(city, 51);
    await db.query("ROLLBACK TO SAVEPOINT city_samples");
    await db.query("SET LOCAL statement_timeout = '2s'");
    const withoutSamples = await measure(city, 51);
    t.diagnostic(
      `City filter median: ${withSamples[1].toFixed(1)} ms with samples, ${withoutSamples[1].toFixed(1)} ms without`,
    );
    for (const [name, predicate, expected] of [
      ["Choice", 'searchable_details @> \'{"PropertyType":"Land"}\'', 1],
      ["Yes/no", "searchable_details @> '{\"GarageYN\":true}'", 51],
      [
        "Number range",
        `jsonb_typeof(searchable_details->'LivingArea') = 'number'
          AND searchable_details->'LivingArea' >= '1000.1'::jsonb
          AND searchable_details->'LivingArea' < '1000.3'::jsonb`,
        1,
      ],
      [
        "Date range",
        `CASE WHEN pg_input_is_valid(searchable_details->>'OnMarketDate', 'date')
          THEN (searchable_details->>'OnMarketDate')::date END BETWEEN date '2025-01-01' AND date '2025-01-02'`,
        1,
      ],
    ] as const) {
      const times = await measure(predicate, expected);
      t.diagnostic(
        `${name}, slowest of three: ${Math.max(...times).toFixed(1)} ms`,
      );
    }
  } finally {
    await db.query("ROLLBACK");
  }
});
