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
    let fullRecords = 0;
    let idRecords = 0;
    let peakIdRss = 0;
    const upstream = await standIn(t, (url) => {
      const filter = url.searchParams.get("$filter");
      const recovery = filter === `ModificationTimestamp ge ${cutoff}`;
      if (
        filter &&
        !recovery &&
        filter !== `ModificationTimestamp ge ${revision}`
      )
        return page([]);
      const ids = url.searchParams.get("$select") === "ListingKey";
      const cursor = url.searchParams.get("cursor");
      const offset = Number(cursor ?? (recovery ? boundary : 0));
      const end = Math.min(count, offset + (ids ? 1000 : 200));
      const rows = Array.from({ length: end - offset }, (_, index) => {
        const number = offset + index;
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
      const next = new URLSearchParams(url.search);
      next.set("cursor", String(end));
      return page(rows, end < count ? `?${next}` : undefined);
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
    assert.equal(loaded.counts.accepted, 100_000);
    assert.equal(upstream.calls.length, 500);
    withdrew = true;
    const ageCheck = (instant: Date | null) =>
      db.query(
        "UPDATE idx.feed_sync_positions SET ids_checked_at = $2 WHERE feed_id = $1",
        [feed.feedId, instant],
      );
    await ageCheck(new Date());
    const resumed = await runSync(writer, feed, feedToken);
    assert.equal(resumed.code, "complete");
    assert.equal(resumed.pagesApplied, 3);
    assert.equal(resumed.counts.accepted, count - boundary);
    const resumedQuery = new URLSearchParams(upstream.calls[500].query);
    assert.equal(
      resumedQuery.get("$filter"),
      `ModificationTimestamp ge ${cutoff}`,
    );
    assert.ok(!resumedQuery.has("cursor"));
    const shown = (source: string) =>
      db.query(
        `SELECT l.id FROM idx.source_mappings m JOIN idx.listings l ON l.id = m.listing_id
        WHERE m.feed_id = $1 AND m.source_key = $2`,
        [feed.feedId, source],
      );
    assert.equal((await shown(key(boundary))).rowCount, 0);
    assert.equal((await shown(key(count - 1))).rowCount, 1);
    assert.equal(fullRecords, 100_000 + count - boundary);
    assert.equal(idRecords, 0);
    t.diagnostic(
      `Initial load across two runs: ${elapsed(loadedAt)} ms for ${count} homes`,
    );
    await ageCheck(null);

    const calls = upstream.calls.length;
    const started = performance.now();
    const beforeRss = process.memoryUsage.rss();
    const checked = await runSync(writer, feed, feedToken);
    const rss = Math.max(peakIdRss, process.memoryUsage.rss());
    assert.equal(checked.code, "complete");
    assert.equal(checked.idsChecked, true);
    assert.equal(checked.pagesApplied, 1);
    assert.equal(checked.idPages, 101);
    assert.equal(checked.lookups, 0);
    assert.equal(fullRecords, 100_000 + count - boundary);
    assert.equal(idRecords, count);
    assert.equal(upstream.calls.length - calls, 102);
    t.diagnostic(
      `ID check: ${elapsed(started)} ms, RSS ${beforeRss} bytes before and ${rss} bytes at the highest sampled point`,
    );
    const { rows } = await db.query(
      "SELECT count(*)::int AS shown FROM idx.source_mappings m JOIN idx.listings l ON l.id = m.listing_id WHERE m.feed_id = $1 AND l.entire_listing_display",
      [feed.feedId],
    );
    assert.equal(rows[0].shown, count - 1);
  },
);
