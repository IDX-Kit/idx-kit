import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import { FixtureConnector } from "@idx-kit/engine/src/connectors/fixture.ts";
import { prepareDatabase } from "@idx-kit/engine/src/runtime/sync-prepare.ts";
import { parseFeedSettings } from "@idx-kit/engine/src/runtime/sync-feed-settings.ts";
import { runSync } from "@idx-kit/engine/src/sync/run.ts";
import { fixtureDisclosures } from "../api/listing-page.ts";
import { connectWriter, feedToken, page, standIn } from "./feed.ts";

test(
  "100,000 homes need only their IDs during the subsequent check",
  { timeout: 240_000 },
  async (t) => {
    const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    t.after(() => db.end());
    const fixtures = await new FixtureConnector().read();
    const count = 100_000;
    const key = (index: number) => `Synthetic measured home ${index}`;
    const revision = "2025-01-01T00:00:00Z";
    let fullRecords = 0;
    let idRecords = 0;
    let peakIdRss = 0;
    const upstream = await standIn(t, (url) => {
      if (url.searchParams.has("$filter")) return page([]);
      const ids = url.searchParams.get("$select") === "ListingKey";
      const offset = Number(url.searchParams.get("cursor"));
      const end = Math.min(count, offset + (ids ? 1000 : 200));
      const rows = Array.from({ length: end - offset }, (_, index) => {
        const ListingKey = key(offset + index);
        return ids
          ? { ListingKey }
          : {
              ...fixtures.listings[0].source,
              ListingKey,
              ModificationTimestamp: revision,
            };
      });
      if (ids) {
        idRecords += rows.length;
        peakIdRss = Math.max(peakIdRss, process.memoryUsage.rss());
      } else {
        fullRecords += rows.length;
      }
      const cursor = new URLSearchParams(url.search);
      cursor.set("cursor", String(end));
      return page(rows, end < count ? `?${cursor}` : undefined);
    });
    const feed = {
      feedId: "feed_sync_volume",
      propertyUrl: new URL(upstream.propertyUrl),
      changeField: "ModificationTimestamp",
      synthetic: true,
      disclosures: fixtureDisclosures(fixtures, fixtures.feeds[0].id),
    };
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
    assert.equal(loaded.counts.accepted, count);
    assert.equal(fullRecords, count);
    assert.equal(idRecords, 0);
    t.diagnostic(`Initial load: ${elapsed(loadedAt)} ms for ${count} homes`);

    const calls = upstream.calls.length;
    const started = performance.now();
    const beforeRss = process.memoryUsage.rss();
    const checked = await runSync(writer, feed, feedToken);
    const rss = Math.max(peakIdRss, process.memoryUsage.rss());
    assert.equal(checked.code, "complete");
    assert.equal(checked.idsChecked, true);
    assert.equal(checked.pagesApplied, 1);
    assert.equal(checked.idPages, 100);
    assert.equal(checked.lookups, 0);
    assert.equal(fullRecords, count);
    assert.equal(idRecords, count);
    assert.equal(upstream.calls.length - calls, 101);
    t.diagnostic(
      `ID check: ${elapsed(started)} ms, RSS ${beforeRss} bytes before and ${rss} bytes at the highest sampled point`,
    );
    const { rows } = await db.query(
      "SELECT count(*)::int AS shown FROM idx.source_mappings m JOIN idx.listings l ON l.id = m.listing_id WHERE m.feed_id = $1 AND l.entire_listing_display",
      [feed.feedId],
    );
    assert.equal(rows[0].shown, count);
  },
);
