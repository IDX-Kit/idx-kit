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
