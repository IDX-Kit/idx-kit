import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import { FixtureConnector } from "@idx-kit/engine/src/connectors/fixture.ts";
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
    assert.deepEqual(catalog.rows, [
      { property_type: { type: "text", choices: ["Residential"] } },
    ]);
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
      WITH saved AS (
        INSERT INTO idx.listings (id, synthetic, withheld_fields, entire_listing_display,
          display_blocks, page_blocks, ingested_at, property_details)
        SELECT 'lst_volume_' || n, true, '{}', true, '[]', '[]', now(),
          (extras.details || jsonb_build_object(
            'PropertyType', CASE WHEN n = 1 THEN 'Land' ELSE 'Residential' END,
            'GarageYN', n <= 31, 'LivingArea', 1000 + n / 10.0,
            'OnMarketDate', date '2025-01-01' + n))::json
        FROM generate_series(1, 100000) n
        CROSS JOIN LATERAL (
          SELECT jsonb_object_agg('LocalDetail' || field, 'Synthetic choice ' || ((n + field) % 31)) AS details
          FROM generate_series(1, 196) field
        ) extras RETURNING id
      )
      INSERT INTO idx.source_mappings (feed_id, source_key, listing_id)
      SELECT 'feed_search_volume', id, id FROM saved;
    `);
    const build = performance.now();
    await db.query("SELECT idx.refresh_search_details('feed_search_volume')");
    t.diagnostic(
      `Fill searchable copy: ${Math.round(performance.now() - build)} ms`,
    );
    await db.query("REINDEX INDEX idx.listings_searchable_details");
    await db.query("ANALYZE idx.listings, idx.source_mappings");
    await db.query(
      "SELECT idx.refresh_search_detail_catalog('feed_search_volume', true)",
    );
    const {
      rows: [proof],
    } = await db.query(`
      SELECT (SELECT sum(pg_column_size(searchable_details)) FROM idx.listings) AS copy_bytes,
        pg_table_size('idx.listings') AS table_bytes,
        pg_relation_size('idx.listings_searchable_details') AS index_bytes,
        search_detail_catalog -> 'LocalDetail1' AS common,
        search_detail_catalog -> 'PropertyType' AS choice
      FROM idx.feeds WHERE id = 'feed_search_volume'
    `);
    assert.deepEqual(proof.common, { type: "text" });
    assert.deepEqual(proof.choice, {
      type: "text",
      choices: ["Land", "Residential"],
    });
    t.diagnostic(
      `Storage at 100,000 homes: copy ${proof.copy_bytes} bytes, index ${proof.index_bytes} bytes, listing table ${proof.table_bytes} bytes (includes the copy and excludes indexes)`,
    );
    await db.query("SET LOCAL statement_timeout = '2s'");
    for (const [name, predicate, expected] of [
      ["Choice", 'searchable_details @> \'{"PropertyType":"Land"}\'', 1],
      ["Yes/no", "searchable_details @> '{\"GarageYN\":true}'", 31],
      [
        "Number range",
        "(searchable_details->'LivingArea')::numeric >= 1000.1 AND (searchable_details->'LivingArea')::numeric < 1000.2",
        1,
      ],
      [
        "Date range",
        "searchable_details->>'OnMarketDate' COLLATE \"C\" >= '2025-01-02' AND searchable_details->>'OnMarketDate' COLLATE \"C\" < '2025-01-03'",
        1,
      ],
    ] as const) {
      const times = [];
      for (let attempt = 0; attempt < 3; attempt++) {
        const start = performance.now();
        const result = await db.query(`SELECT l.id FROM idx.listings l
          JOIN idx.source_mappings m ON m.listing_id = l.id
          WHERE m.feed_id = 'feed_search_volume' AND l.entire_listing_display AND ${predicate}`);
        times.push(performance.now() - start);
        assert.equal(result.rowCount, expected);
      }
      t.diagnostic(
        `${name}, slowest of three: ${Math.max(...times).toFixed(1)} ms`,
      );
    }
  } finally {
    await db.query("ROLLBACK");
  }
});
