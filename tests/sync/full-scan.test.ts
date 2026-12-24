import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import pg from "pg";
import { FixtureConnector } from "@idx-kit/engine/src/connectors/fixture.ts";
import { readScanCheckpoint } from "@idx-kit/engine/src/db/feed-scan-positions.ts";
import { readFeedState } from "@idx-kit/engine/src/db/feed-sync-outcomes.ts";
import { readFeedCheckpoint } from "@idx-kit/engine/src/db/feed-sync-positions.ts";
import { repository } from "@idx-kit/engine/src/db/read.ts";
import { seed } from "@idx-kit/engine/src/db/seed.ts";
import {
  inquiryEmailSettings,
  sendInquiryEmail,
} from "@idx-kit/engine/src/domain/inquiry-email.ts";
import { hashSecret } from "@idx-kit/engine/src/domain/keys.ts";
import { createApp } from "@idx-kit/engine/src/http/app.ts";
import { syncFullScan } from "@idx-kit/engine/src/sync/full-scan.ts";
import { syncIncrementally } from "@idx-kit/engine/src/sync/incremental.ts";
import { withFeedHolds } from "@idx-kit/engine/src/sync/pages.ts";
import { syncScheduled } from "@idx-kit/engine/src/sync/scheduled.ts";
import { contract, validateResponse } from "../api/contract.ts";
import { emailSettings } from "../api/email-stub.ts";
import { fixtureDisclosures } from "../api/listing-page.ts";
import {
  connectWriter,
  countWriterStatements,
  page,
  propertyPath,
  readOldestIngest,
  setTestAddress,
  standIn,
  testPropertyUrl,
} from "./feed.ts";

const assertRun = assert.partialDeepStrictEqual;
const none = { kind: "none" };
const complete = { code: "complete", nextStep: none };
const revision = (n: number) => `2026-11-03T00:00:00.00000${n}Z`;
type Feed = Awaited<ReturnType<typeof standIn>>;

test("full listing scans over HTTP", { timeout: 45_000 }, async (t) => {
  assert.ok(process.env.DATABASE_URL);
  assert.ok(process.env.RUNTIME_DATABASE_URL);
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  const runtime = new pg.Client({
    connectionString: process.env.RUNTIME_DATABASE_URL,
  });
  await db.connect();
  await runtime.connect();
  t.after(async () => {
    await runtime.end();
    await db.end();
  });
  const writer = await connectWriter(t);
  const fixtures = await new FixtureConnector().read();
  const [fixtureFeed] = fixtures.feeds;
  const disclosures = fixtureDisclosures(fixtures, fixtureFeed.id);
  const record = (key: string, n = 1, price = "100.00") => ({
    ...fixtures.listings[0].source,
    ListingKey: `Synthetic scan ${key}`,
    ModificationTimestamp: revision(n),
    ListPrice: price,
  });
  const first = record("first");
  const second = record("second");
  const third = record("third");
  const restricted = {
    ...record("first", 2, "175.00"),
    InternetAddressDisplayYN: false,
  };
  const unreadableRestriction = {
    ...restricted,
    ModificationTimestamp: "unreadable",
  };

  async function setup(
    t: TestContext,
    name: string,
    initial = [first, second, third],
  ) {
    const feedId = `feed_scan_${name}`;
    const siteId = `site_scan_${name}`;
    await seed(db, {
      feeds: [{ ...fixtureFeed, id: feedId }],
      sites: [{ id: siteId, feedIds: [feedId] }],
      listings: [],
    });
    await setTestAddress(db, feedId, testPropertyUrl);
    t.after(async () => {
      await db.query("DELETE FROM idx.site_secret_keys WHERE site_id = $1", [
        siteId,
      ]);
      await db.query("DELETE FROM idx.data_licenses WHERE site_id = $1", [
        siteId,
      ]);
      await db.query("DELETE FROM idx.sites WHERE id = $1", [siteId]);
      await db.query(
        `DELETE FROM idx.listings l USING idx.source_mappings m
        WHERE l.id = m.listing_id AND m.feed_id = $1`,
        [feedId],
      );
      await db.query("DELETE FROM idx.source_mappings WHERE feed_id = $1", [
        feedId,
      ]);
      await db.query("DELETE FROM idx.feeds WHERE id = $1", [feedId]);
    });
    const options = (feed: Feed, notices = disclosures) => ({
      feedId,
      propertyUrl: testPropertyUrl,
      disclosures: notices,
      synthetic: true,
      connector: feed.connector,
    });
    const incremental = async (feed: Feed, client = writer) =>
      syncIncrementally(client, options(feed));
    const poll = async (records: unknown[], client = writer) => {
      const feed = await standIn(t, () => page(records));
      assert.equal((await incremental(feed, client)).code, "complete");
    };
    await poll(initial);
    return {
      feedId,
      siteId,
      incremental,
      poll,
      scan: (feed: Feed, client = writer, notices = disclosures) =>
        syncFullScan(client, options(feed, notices)),
      async scheduled(feed: Feed, pageLimit: number) {
        const state = (await readFeedState(writer, feedId))!;
        return syncScheduled(writer, options(feed), state, pageLimit);
      },
      checkpoint: async () => (await readScanCheckpoint(db, feedId)).checkpoint,
      lastRun: async () =>
        (await readFeedState(db, feedId, true))?.status.lastRun,
      ageHold: (age = "6 minutes") =>
        db.query(
          `UPDATE idx.source_mappings
          SET held_at = statement_timestamp() - $2::interval
          WHERE feed_id = $1 AND held_at IS NOT NULL`,
          [feedId, age],
        ),
      oldestIngest: () => readOldestIngest(db, feedId),
      clearOldestIngest: () =>
        db.query(
          "UPDATE idx.feeds SET oldest_listing_ingested_at = NULL WHERE id = $1",
          [feedId],
        ),
      async incrementalState() {
        const { rows: feed } = await db.query(
          `SELECT id, refreshed_at, expires_at, display_blocks, rules_version
          FROM idx.feeds WHERE id = $1`,
          [feedId],
        );
        const { rows: outcomes } = await db.query(
          "SELECT * FROM idx.feed_sync_outcomes WHERE feed_id = $1",
          [feedId],
        );
        return {
          feed,
          outcomes,
          position: await readFeedCheckpoint(db, feedId),
        };
      },
      async listings() {
        const { rows } = await db.query<{
          id: string;
          key: string;
          facts: {
            price: number;
            address: unknown;
            images: unknown;
            withheld_fields: string[];
            source_updated_at: string | null;
            entire_listing_display: boolean;
            display_blocks: unknown[];
            page_blocks: unknown[];
          } | null;
          revision: string | null;
          hold: string | null;
          stamp: string | null;
        }>(
          `SELECT m.listing_id AS id, m.source_key AS key, to_jsonb(l) AS facts,
            to_char(m.source_revision AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS revision,
            m.held_at::text AS hold,
            s.scan_number::text AS stamp
          FROM idx.source_mappings m LEFT JOIN idx.listings l ON l.id = m.listing_id
          LEFT JOIN idx.listing_scan_stamps s ON s.listing_id = m.listing_id
          WHERE m.feed_id = $1 ORDER BY m.source_key`,
          [feedId],
        );
        return rows;
      },
    };
  }

  await t.test("a clean scan replaces an unmarked poll", async (t) => {
    const state = await setup(t, "first_mark", []);
    const poll = await standIn(t, (_url, n) =>
      n === 1
        ? page([first], "?cursor=unfinished")
        : page([], "https://other.example.test/Property"),
    );
    await state.incremental(poll);
    const before = (await readFeedState(db, state.feedId))!;
    assert.equal(before.checkpoint.position.completedMark, null);
    assert.ok(before.checkpoint.position.nextLink);
    assert.equal(before.stopped, true);
    const scan = await standIn(t, () => page([first]));
    assertRun(await state.scan(scan), complete);
    const after = (await readFeedState(db, state.feedId))!;
    assert.ok(after.checkpoint.position.completedMark);
    assert.equal(after.checkpoint.position.nextLink, null);
    assert.equal(after.checkpoint.position.pendingMark, null);
    assert.equal(after.checkpoint.version, before.checkpoint.version + 1n);
    assert.equal(after.stopped, false);
  });

  await t.test("runs with no approved address send no request", async (t) => {
    const state = await setup(t, "no_address");
    await setTestAddress(db, state.feedId, null);
    const before = await state.checkpoint();
    const feed = await standIn(t, () => page([]));
    assertRun(await state.scan(feed), { code: "address_changed" });
    assertRun(await state.incremental(feed), { code: "address_changed" });
    assert.equal(feed.calls.length, 0);
    assert.deepEqual(await state.checkpoint(), before);
  });

  const search = "/api/v1/listings";
  async function licensedApi(siteId: string) {
    const secret = "synthetic-full-scan-read-key";
    await db.query(
      `INSERT INTO idx.site_secret_keys (id, site_id, secret_hash, scopes)
      VALUES ($1, $2, $3, ARRAY['listings:read'])`,
      [`key_${siteId}`, siteId, await hashSecret(secret)],
    );
    const app = createApp(repository(runtime), contract, "test", () => {});
    return async (path: string, status: number) => {
      const response = await app.request(path, {
        headers: { Authorization: `Bearer ${secret}` },
      });
      assert.equal(response.status, status);
      const body = await response.json();
      validateResponse(
        path === search ? search : `${search}/{listingId}`,
        response,
        body,
      );
      return body;
    };
  }

  async function interruptScan(t: TestContext, status: 410 | 503) {
    const withdrawn = {
      ...record("withdrawn", 3),
      StandardStatus: "Withdrawn",
    };
    const state = await setup(t, `interrupted_${status}`, [withdrawn]);
    assert.equal(
      (await state.incrementalState()).position.position.completedMark,
      revision(3),
    );
    assert.equal((await state.oldestIngest()).actual, null);
    const before = await state.incrementalState();
    const feed = await standIn(t, (_url, n) => {
      if (n === 1) return page([first], "?cursor=interrupted");
      if (n === 2) return { status };
      return page([]);
    });
    assertRun(await state.scan(feed), {
      code: status === 410 ? "continuation_rejected" : "http_error",
      recordsSeen: 1,
    });
    const { stored, actual } = await state.oldestIngest();
    assert.equal(stored, null);
    assert.ok(actual);
    assert.deepEqual(await state.incrementalState(), before);
    return { state, feed, actual };
  }

  await t.test(
    "an empty poll publishes ingest time after an interrupted scan",
    async (t) => {
      const { state, actual } = await interruptScan(t, 503);
      await state.poll([]);
      assert.equal((await state.oldestIngest()).stored, actual);
    },
  );

  await t.test(
    "an empty scan restart publishes ingest time after a refused continuation",
    async (t) => {
      const { state, feed, actual } = await interruptScan(t, 410);
      assertRun(await state.scan(feed), { code: "empty_scan", recordsSeen: 0 });
      assert.equal((await state.oldestIngest()).stored, actual);
    },
  );

  await t.test(
    "the shared schedule saves one page at a time and removes an omitted home",
    async (t) => {
      const state = await setup(t, "scheduled_pages", [first, second]);
      await db.query(
        `UPDATE idx.feeds SET refreshed_at = statement_timestamp() - interval '23 minutes',
        expires_at = statement_timestamp() + interval '22 minutes' WHERE id = $1`,
        [state.feedId],
      );
      const [, missing] = await state.listings();
      const request = await licensedApi(state.siteId);
      const detail = `${search}/${missing.id}`;
      const feed = await standIn(t, (_url, n) => {
        if (n === 1) return page([first], "?cursor=scheduled");
        if (n === 2) return { status: 307, location: "?cursor=other" };
        return page([]);
      });
      assertRun(await state.scheduled(feed, 1), {
        code: "page_limit",
        pagesApplied: 1,
        status: { scanInProgress: true, recordsSeen: 1 },
      });
      assert.equal(feed.calls.length, 1);
      await db.query(
        `UPDATE idx.feeds SET refreshed_at = refreshed_at + interval '3 minutes',
          expires_at = expires_at + interval '3 minutes' WHERE id = $1`,
        [state.feedId],
      );
      assertRun(await state.scheduled(feed, 1), {
        code: "http_error",
        nextStep: { kind: "stop" },
        status: { scanInProgress: true, recordsSeen: 1 },
      });
      assertRun(await state.scheduled(feed, 1), {
        ...complete,
        pagesApplied: 1,
        listingsRemoved: 1,
        status: { scanInProgress: false, lastScanClean: true },
      });
      assert.deepEqual(
        feed.calls.slice(1).map(({ query }) => query),
        ["?cursor=scheduled", "?cursor=scheduled"],
      );
      await request(detail, 404);
    },
  );

  await t.test(
    "a scheduled scan checks its due time after a competing scan finishes",
    async (t) => {
      const state = await setup(t, "scheduled_race", []);
      const peer = await connectWriter(t);
      const competing = await standIn(t, (_url, n) => {
        if (n === 1) return page([first], "?cursor=last");
        if (n === 2) return { status: 503 };
        return page([{ ...second, ListingKey: undefined }]);
      });
      assertRun(await state.scan(competing, peer), { code: "http_error" });
      const feed = await standIn(t, () => page([first]));
      const query = writer.query.bind(writer);
      let finished: Awaited<ReturnType<typeof state.checkpoint>> | undefined;
      t.mock.method(
        writer,
        "query",
        async (sql: string, values: unknown[] = []) => {
          if (sql === "BEGIN" && !finished) {
            assertRun(await state.scan(competing, peer), {
              code: "unreadable_keys",
            });
            finished = await state.checkpoint();
          }
          return query(sql, values);
        },
      );
      assertRun(await state.scheduled(feed, 1), {
        code: "position_changed",
        pagesApplied: 0,
      });
      assert.equal(feed.calls.length, 0);
      assert.deepEqual(await state.checkpoint(), finished);
    },
  );

  await t.test(
    "a resumed scan keeps its saved start and expiry follows the database clock",
    async (t) => {
      for (const offset of [60_000, -60_000]) {
        await t.test(`deadline offset ${offset} ms`, async (t) => {
          const { state, feed } = await interruptScan(t, 503);
          const [{ id }] = (await state.listings()).filter(
            ({ facts }) => facts,
          );
          const request = await licensedApi(state.siteId);
          const finish = Date.now();
          const windowMs = 12 * 60 * 60 * 1_000;
          const start = new Date(finish - windowMs + offset);
          await db.query(
            "UPDATE idx.feeds SET freshness_seconds = 43200 WHERE id = $1",
            [state.feedId],
          );
          await db.query(
            "UPDATE idx.feed_scan_positions SET started_at = $2 WHERE feed_id = $1",
            [state.feedId, start],
          );
          t.mock.timers.enable({
            apis: ["Date"],
            now: finish + Math.sign(offset) * 3_600_000,
          });
          assertRun(await state.scan(feed), { ...complete, recordsSeen: 0 });
          const status = offset > 0 ? 200 : 503;
          for (const path of [search, `${search}/${id}`]) {
            const body = await request(path, status);
            if (status === 503) assert.equal(body.code, "feed_expired");
          }
          const listing = await repository(runtime).listing(state.siteId, id);
          assert.ok(listing?.address);
          let emailText = "";
          t.mock.method(
            globalThis,
            "fetch",
            async (_url: string, init?: RequestInit) => {
              emailText = JSON.parse(String(init?.body)).text;
              return Response.json({ id: "synthetic-email" });
            },
          );
          await sendInquiryEmail(
            inquiryEmailSettings(emailSettings),
            {
              listingId: id,
              visitor: {
                name: "Invented Visitor",
                email: "visit@example.invalid",
              },
              message: "Synthetic inquiry",
              context: { pagePath: `/properties/${id}` },
            },
            { id: "inq_synthetic", received_at: new Date() },
            listing,
            "synthetic-request",
            () => {},
          );
          assert.ok(emailText.includes("Listing address:"));
          assert.equal(
            emailText.includes("Listing address: Unavailable"),
            status === 503,
          );
          const [renewed] = (await state.incrementalState()).feed;
          assert.deepEqual(renewed.refreshed_at, start);
          assert.deepEqual(renewed.expires_at, new Date(finish + offset));
        });
      }
    },
  );

  await t.test(
    "repairs a missed edit and removes a missing home ingested four minutes earlier",
    async (t) => {
      const state = await setup(t, "repair", [second]);
      await state.poll([first, third]);
      const request = await licensedApi(state.siteId);
      const [edited, missing, unchanged] = await state.listings();
      const detail = `${search}/${missing.id}`;

      assert.equal((await request(detail, 200)).data.id, missing.id);
      assert.equal((await request(search, 200)).data.length, 3);
      const incrementalState = await state.incrementalState();
      const oldest = await state.oldestIngest();
      const beforeStart = (
        await db.query("SELECT statement_timestamp() AS time")
      ).rows[0].time;
      t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 3_600_000 });
      const statements = countWriterStatements(t, writer);
      const offsets: number[] = [];
      const feed = await standIn(t, async (_url, n) => {
        offsets.push(statements());
        if (n !== 1) return page([third]);
        const {
          rows: [clock],
        } = await db.query(
          "SELECT started_at, statement_timestamp() AS now FROM idx.feed_scan_positions WHERE feed_id = $1",
          [state.feedId],
        );
        assert.ok(
          clock.started_at >= beforeStart && clock.started_at <= clock.now,
        );
        await db.query(
          `UPDATE idx.listings l SET ingested_at = s.started_at - interval '4 minutes'
          FROM idx.feed_scan_positions s WHERE s.feed_id = $1 AND l.id = $2`,
          [state.feedId, missing.id],
        );
        return page(
          [record("first", 2, "225.00")],
          `${propertyPath}/next?cursor=2`,
        );
      });
      assertRun(await state.scan(feed), {
        ...complete,
        pagesRead: 2,
        recordsSeen: 2,
        listingsRemoved: 1,
      });
      assert.deepEqual([...offsets, statements()], [6, 13, 23]);
      assert.deepEqual(feed.calls, [
        { path: propertyPath, query: "", authorized: true },
        { path: `${propertyPath}/next`, query: "?cursor=2", authorized: true },
      ]);
      const latest = await state.incrementalState();
      assert.deepEqual(latest.outcomes, incrementalState.outcomes);
      assert.deepEqual(latest.position, incrementalState.position);
      assert.ok(latest.feed[0].refreshed_at >= beforeStart);
      assert.equal((await request(detail, 404)).code, "not_found");
      const { data, display } = await request(search, 200);
      const { stored, actual } = await state.oldestIngest();
      assert.ok(actual && actual !== oldest.stored);
      assert.equal(stored, actual);
      assert.equal(
        display.freshness.ingestedAt,
        new Date(actual).toISOString(),
      );
      assert.deepEqual(
        data.map(({ id }: { id: string }) => id),
        [unchanged.id, edited.id],
      );
      assert.equal(data[1].price.amount, "225.00");
      const after = await state.listings();
      assert.equal(after[0].id, edited.id);
      assert.equal(after[0].facts?.price, 225);
      assertRun(after[1], {
        id: missing.id,
        facts: null,
        revision: revision(0),
      });
      assert.ok(after[1].hold);
      assert.deepEqual(after[2], { ...unchanged, stamp: "1" });
    },
  );

  for (const mode of ["incremental", "scan"] as const) {
    for (const [label, timestamp, reverse] of [
      ["unreadable before edit", "unreadable", false],
      ["unreadable after edit", "unreadable", true],
      ["far-future before edit", "2099-01-01T00:00:00Z", false],
    ] as const) {
      await t.test(
        `${mode} hides the home for an unplaceable address restriction ${label}`,
        async (t) => {
          const state = await setup(
            t,
            `${mode}_${label.replaceAll(" ", "_")}_address`,
            [first],
          );
          const request = await licensedApi(state.siteId);
          const [before] = await state.listings();
          const detail = `${search}/${before.id}`;
          assert.ok((await request(detail, 200)).data.address);
          assert.ok((await request(search, 200)).data[0].images.length);
          const { feed: beforeFeed, position } = await state.incrementalState();
          const newer = record("first", 3, "133.00");
          const restriction = {
            ...restricted,
            ModificationTimestamp: timestamp,
          };
          const feed = await standIn(t, async (_url, n) => {
            if (n === 1) {
              const edit = record("first", 2, "122.00");
              return page(
                reverse ? [edit, restriction] : [restriction, edit],
                "?cursor=2",
              );
            }
            const [pending] = await state.listings();
            assert.equal(pending.revision, revision(2));
            assertRun(pending.facts, {
              price: 122,
              entire_listing_display: false,
            });
            await request(detail, 404);
            return page([newer]);
          });

          assertRun(await state[mode](feed), { code: "unplaceable_records" });
          const [stored] = await state.listings();
          assert.equal(stored.revision, revision(3));
          assertRun(stored.facts, {
            price: 133,
            entire_listing_display: false,
          });
          await request(detail, 404);
          assert.deepEqual((await request(search, 200)).data, []);
          const after = await state.incrementalState();
          assert.deepEqual(after.feed, beforeFeed);
          assert.deepEqual(after.position.position, position.position);

          await state.poll([newer]);
          assert.deepEqual((await state.listings())[0], stored);
          await state.ageHold();
          const later = await standIn(t, () => page([newer]));
          assertRun(await state.scan(later), complete);
          assert.equal((await state.listings())[0].facts?.price, 133);
          assert.equal((await request(detail, 200)).data.id, before.id);
        },
      );
    }
  }

  for (const [label, timestamp] of [
    ["usual", revision(1)],
    ["earliest", "0001-01-01T00:00:00.000000Z"],
  ]) {
    await t.test(
      `an unplaceable restriction deletes facts and a scan restores the ${label} revision`,
      async (t) => {
        const home = { ...first, ModificationTimestamp: timestamp };
        const state = await setup(t, `restore_restriction_${label}`, [home]);
        const request = await licensedApi(state.siteId);
        const [before] = await state.listings();
        const detail = `${search}/${before.id}`;
        assert.ok(before.facts?.address);
        assert.ok((await request(detail, 200)).data.images.length);
        const bad = await standIn(t, () => page([unreadableRestriction]));
        assertRun(await state.incremental(bad), {
          code: "unplaceable_records",
        });
        const [held] = await state.listings();
        assert.ok(held.hold);
        assertRun(held, { id: before.id, facts: null });
        await request(detail, 404);

        await state.ageHold();
        const clean = await standIn(t, () => page([home]));
        assertRun(await state.scan(clean), complete);
        assertRun((await state.listings())[0], {
          id: before.id,
          revision: timestamp,
          hold: null,
        });
        const { data } = await request(detail, 200);
        assert.deepEqual(data.address, before.facts.address);
        assert.deepEqual(data.images, before.facts.images);
      },
    );
  }

  await t.test(
    "putting a trusted withdrawal on hold preserves its revision",
    async (t) => {
      const state = await setup(t, "held_withdrawal", [first]);
      const request = await licensedApi(state.siteId);
      const [before] = await state.listings();
      const active = record("first", 2);
      await state.poll([{ ...active, StandardStatus: "Withdrawn" }]);
      const bad = await standIn(t, () => page([unreadableRestriction]));
      assertRun(await state.incremental(bad), { code: "unplaceable_records" });
      const [held] = await state.listings();
      assert.ok(held.hold);
      assertRun(held, { facts: null, revision: revision(2) });
      await state.poll([first, active]);
      assert.deepEqual((await state.listings())[0], held);
      const future = await standIn(t, () =>
        page([{ ...first, ModificationTimestamp: "2099-01-01T00:00:00Z" }]),
      );
      assertRun(await state.incremental(future), {
        code: "unplaceable_records",
      });
      assert.deepEqual((await state.listings())[0], held);

      await state.ageHold();
      const clean = await standIn(t, () => page([first]));
      assertRun(await state.scan(clean), complete);
      assertRun((await state.listings())[0], {
        facts: null,
        revision: revision(2),
        hold: null,
      });
      const detail = `${search}/${before.id}`;
      await state.poll([active]);
      await request(detail, 404);
      await state.poll([record("first", 3)]);
      assert.equal((await request(detail, 200)).data.id, before.id);
    },
  );

  await t.test("a withdrawal confirms an unseen home's hold", async (t) => {
    const state = await setup(t, "unseen_held_withdrawal", []);
    const withdrawn = { ...record("first", 2), StandardStatus: "Withdrawn" };
    const unreadable = await standIn(t, () =>
      page([{ ...withdrawn, ModificationTimestamp: "unreadable" }]),
    );
    assertRun(await state.incremental(unreadable), {
      code: "unplaceable_records",
    });
    const [held] = await state.listings();
    assert.ok(held.hold);
    assertRun(held, { facts: null, revision: null });
    const request = await licensedApi(state.siteId);
    const detail = `${search}/${held.id}`;
    async function assertWithdrawn() {
      assertRun((await state.listings())[0], {
        id: held.id,
        facts: null,
        revision: revision(2),
      });
      assert.deepEqual((await request(search, 200)).data, []);
      await request(detail, 404);
    }

    await state.poll([withdrawn]);
    await assertWithdrawn();
    for (const replay of [first, record("first", 2)]) {
      await state.poll([replay]);
      await assertWithdrawn();
    }
    const future = await standIn(t, () =>
      page([{ ...first, ModificationTimestamp: "2099-01-01T00:00:00Z" }]),
    );
    assertRun(await state.incremental(future), { code: "unplaceable_records" });
    await assertWithdrawn();
    assertRun(await state.scan(unreadable), { code: "unplaceable_records" });
    await assertWithdrawn();
    await state.ageHold();
    const clean = await standIn(t, () => page([first]));
    assertRun(await state.scan(clean), complete);
    await assertWithdrawn();
    await state.poll([record("first", 2)]);
    await assertWithdrawn();
    await state.poll([record("first", 3)]);
    assert.equal((await request(detail, 200)).data.id, held.id);
    assert.equal((await request(search, 200)).data[0].id, held.id);
  });

  await t.test(
    "a clean scan keeps a poll's corrected address restriction over an older copy",
    async (t) => {
      const state = await setup(t, "corrected_address", [first]);
      const request = await licensedApi(state.siteId);
      const [before] = await state.listings();
      const detail = `${search}/${before.id}`;
      const unplaceable = await standIn(t, () => page([unreadableRestriction]));
      assertRun(await state.incremental(unplaceable), {
        code: "unplaceable_records",
      });
      await state.poll([record("first", 2, "175.00")]);
      await state.poll([restricted]);
      await state.ageHold();

      const later = await standIn(t, () => page([first]));
      assertRun(await state.scan(later), complete);
      const [restored] = await state.listings();
      assert.equal(restored.revision, restricted.ModificationTimestamp);
      assert.equal(restored.hold, null);
      assertRun((await request(detail, 200)).data, {
        id: before.id,
        address: null,
        images: [],
        withheldFields: ["address"],
      });
      assertRun((await request(search, 200)).data[0], {
        id: before.id,
        address: null,
        images: [],
      });
    },
  );

  await t.test(
    "an older copy in a scan started one minute after a hold stays hidden",
    async (t) => {
      const state = await setup(t, "recent_hold", [first]);
      const request = await licensedApi(state.siteId);
      const [home] = await state.listings();
      const detail = `${search}/${home.id}`;
      const unplaceable = await standIn(t, () => page([unreadableRestriction]));
      assertRun(await state.incremental(unplaceable), {
        code: "unplaceable_records",
      });
      await state.ageHold("1 minute");
      const early = await standIn(t, () => page([first]));
      assertRun(await state.scan(early), complete);
      await request(detail, 404);
      assert.deepEqual((await request(search, 200)).data, []);

      const boundary = await standIn(t, async () => {
        await db.query(
          `UPDATE idx.source_mappings m
          SET held_at = s.started_at - interval '5 minutes'
          FROM idx.feed_scan_positions s WHERE s.feed_id = $1
            AND m.feed_id = s.feed_id AND m.held_at IS NOT NULL`,
          [state.feedId],
        );
        return page([first]);
      });
      assertRun(await state.scan(boundary), complete);
      await request(detail, 404);

      await state.ageHold();
      const later = await standIn(t, () => page([restricted]));
      assertRun(await state.scan(later), complete);
      assertRun((await request(detail, 200)).data, {
        address: null,
        images: [],
      });
    },
  );

  for (const interrupted of [true, false]) {
    await t.test(
      `an ${interrupted ? "interrupted" : "unplaceable"} scan cannot publish an older unrestricted copy`,
      async (t) => {
        const state = await setup(t, `unfinished_${interrupted}`, [first]);
        const request = await licensedApi(state.siteId);
        const [home] = await state.listings();
        const detail = `${search}/${home.id}`;
        const unplaceable = await standIn(t, () =>
          page([unreadableRestriction]),
        );
        assertRun(await state.incremental(unplaceable), {
          code: "unplaceable_records",
        });
        await state.ageHold();
        const feed = await standIn(t, async (_url, n) => {
          if (n === 1) return page([first], "?cursor=correction");
          await request(detail, 404);
          assert.deepEqual((await request(search, 200)).data, []);
          if (n === 2) {
            return interrupted
              ? { status: 503 }
              : page([{ ...second, ModificationTimestamp: "unreadable" }]);
          }
          return page([restricted]);
        });

        assertRun(await state.scan(feed), {
          code: interrupted ? "http_error" : "unplaceable_records",
        });
        assert.equal((await state.checkpoint()).active, interrupted);
        await request(detail, 404);
        assert.deepEqual((await request(search, 200)).data, []);
        assertRun(await state.scan(feed), complete);
        assert.equal(
          feed.calls[2].query,
          interrupted ? "?cursor=correction" : "",
        );
        assertRun((await request(detail, 200)).data, {
          address: null,
          images: [],
          withheldFields: ["address"],
        });
      },
    );
  }

  await t.test(
    "renewal caps a future saved scan start and ignores an older one",
    async (t) => {
      const state = await setup(t, "scan_clock", [first]);
      const feed = await standIn(t, async (_url, n) => {
        await db.query(
          `UPDATE idx.feed_scan_positions
          SET started_at = statement_timestamp() + $2::interval WHERE feed_id = $1`,
          [state.feedId, n === 1 ? "1 day" : "-1 day"],
        );
        return page([first]);
      });
      const databaseTime = async () =>
        (await db.query("SELECT statement_timestamp() AS time")).rows[0].time;
      const before = await databaseTime();
      assertRun(await state.scan(feed), complete);
      const [renewed] = (await state.incrementalState()).feed;
      assert.ok(
        renewed.refreshed_at >= before &&
          renewed.refreshed_at <= (await databaseTime()),
      );
      assertRun(await state.scan(feed), complete);
      assert.deepEqual((await state.incrementalState()).feed, [renewed]);
    },
  );

  await t.test(
    "a second scan starting after commit sees the first scan's report",
    async (t) => {
      const state = await setup(t, "scan_report_overlap");
      const peer = await connectWriter(t);
      const original = await standIn(t, () => page([first]));
      let during;
      const next = await standIn(t, async () => {
        during = await state.lastRun();
        return page([second, third]);
      });
      let commits = 0;
      const query = writer.query.bind(writer);
      t.mock.method(
        writer,
        "query",
        async (sql: string, values?: unknown[]) => {
          const result = await query(sql, values);
          if (sql === "COMMIT" && ++commits === 2) {
            assert.equal((await state.scan(next, peer)).code, "complete");
          }
          return result;
        },
      );
      const firstScan = await state.scan(original);
      assert.equal(firstScan.code, "complete");
      assertRun(during, { kind: "scan", counts: firstScan.counts });
      const after = await state.lastRun();
      assertRun(after, {
        kind: "scan",
        counts: { accepted: 2, rejected: 0, rejectedByCode: {} },
      });
    },
  );

  await t.test(
    "an all-rejected scan reports invalid facts and leaves feed freshness alone",
    async (t) => {
      const state = await setup(t, "invalid_facts");
      const before = await state.incrementalState();
      const listings = await state.listings();
      const bad = { ...record("bad"), ListPrice: 100 };
      const feed = await standIn(t, () => page([bad]));
      const result = await state.scan(feed);
      assert.deepEqual(result.counts, {
        accepted: 0,
        rejected: 1,
        rejectedByCode: { invalid_change: 1 },
      });
      assert.match(result.message ?? "", /no feed record could be used/i);
      assert.deepEqual(
        (await state.listings()).filter(({ facts }) => facts),
        listings,
      );
      assert.deepEqual(await state.incrementalState(), before);
    },
  );

  await t.test(
    "an undated withdrawal omitted by polls still takes the home down on a scan",
    async (t) => {
      const state = await setup(t, "undated_withdrawal", [first, second]);
      const request = await licensedApi(state.siteId);
      const [{ id }] = await state.listings();
      const detail = `${search}/${id}`;
      const before = (await state.incrementalState()).feed;
      const feed = await standIn(t, (url) =>
        url.searchParams.has("$filter")
          ? page([])
          : page([
              {
                ...first,
                StandardStatus: "Withdrawn",
                ModificationTimestamp: undefined,
              },
              second,
            ]),
      );
      assertRun(await state.incremental(feed), { code: "complete" });
      await request(detail, 200);
      assertRun(await state.scan(feed), { code: "unplaceable_records" });
      await request(detail, 404);
      assert.deepEqual((await state.incrementalState()).feed, before);
    },
  );

  await t.test(
    "a future-dated active record in a resumed scan leaves the trusted revision in place",
    async (t) => {
      const state = await setup(t, "future_revision");
      const before = await state.incrementalState();
      const [kept, trusted] = await state.listings();
      const future = {
        ...second,
        ModificationTimestamp: "2099-01-01T00:00:00Z",
        ListPrice: "225.00",
      };
      const feed = await standIn(t, (_url, n) => {
        if (n === 1) return page([future, record("third", 2)], "?cursor=2");
        if (n === 2) return { status: 503 };
        return page([second, record("third", 2)]);
      });
      assertRun(await state.scan(feed), {
        code: "http_error",
        nextStep: { kind: "retry" },
      });
      assertRun(await state.scan(feed), {
        code: "unplaceable_records",
        nextStep: { kind: "retry" },
        listingsRemoved: 0,
        counts: {
          accepted: 3,
          rejected: 1,
          rejectedByCode: { future_revision: 1 },
        },
      });
      const [absent, replayed, repaired] = await state.listings();
      assert.deepEqual(absent, kept);
      assert.deepEqual(replayed.facts, trusted.facts);
      assert.equal(replayed.revision, trusted.revision);
      assert.equal(repaired.revision, revision(2));
      assert.deepEqual(await state.incrementalState(), before);

      await state.poll([
        { ...record("second", 3), StandardStatus: "Withdrawn" },
      ]);
      const [, withdrawn] = await state.listings();
      assert.equal(withdrawn.facts, null);
      assert.equal(withdrawn.revision, revision(3));
    },
  );

  await t.test(
    "older withdrawals and address restrictions lose to newer listing revisions",
    async (t) => {
      const state = await setup(t, "older_restrictions", [first, second]);
      const newerFirst = record("first", 3, "133.00");
      const newerSecond = record("second", 3, "233.00");
      await state.poll([
        { ...record("first", 2), StandardStatus: "Withdrawn" },
        newerFirst,
        newerSecond,
      ]);
      const older = await standIn(t, () =>
        page([
          newerFirst,
          { ...record("second", 2), InternetAddressDisplayYN: false },
        ]),
      );
      assertRun(await state.scan(older), complete);
      const [updatedFirst, updatedSecond] = await state.listings();
      assertRun(updatedFirst, { revision: revision(3), facts: { price: 133 } });
      assertRun(updatedSecond, {
        revision: revision(3),
        facts: { price: 233 },
      });
      assert.ok(updatedSecond.facts?.address);
    },
  );

  await t.test(
    "a resumed scan can withdraw after a nonempty first page and an empty final page",
    async (t) => {
      const state = await setup(t, "resume", [first]);
      await state.poll([second, third]);
      const before = await state.listings();
      const oldest = await state.oldestIngest();
      const feed = await standIn(t, (_url, n) => {
        if (n === 1)
          return page([record("first", 2, "225.00"), second], "?cursor=2");
        if (n === 2) return { status: 503, retryAfter: "120" };
        return page([]);
      });
      assertRun(await state.scan(feed), {
        code: "http_error",
        nextStep: { kind: "retry", afterSeconds: 120 },
        pagesRead: 1,
        recordsSeen: 2,
        listingsRemoved: 0,
      });
      const pending = await state.checkpoint();
      const startSql =
        "SELECT started_at::text FROM idx.feed_scan_positions WHERE feed_id = $1";
      const start = (await db.query(startSql, [state.feedId])).rows;
      assert.equal(pending.active, true);
      assert.equal(pending.recordsSeen, 2);
      assert.equal(new URL(pending.nextLink!).search, "?cursor=2");
      assertRun(await state.scan(feed), { code: "waiting", pagesRead: 0 });
      assert.equal(feed.calls.length, 2);
      assert.deepEqual(await state.checkpoint(), pending);
      await db.query("UPDATE idx.feeds SET wait_until = NULL WHERE id = $1", [
        state.feedId,
      ]);
      const [edited, ...others] = await state.listings();
      assert.equal(edited.id, before[0].id);
      assert.equal(edited.facts?.price, 225);
      assert.deepEqual(others, [
        { ...before[1], stamp: pending.scanNumber.toString() },
        before[2],
      ]);
      const partial = await state.oldestIngest();
      assert.equal(partial.stored, oldest.stored);
      assert.ok(partial.actual && partial.actual !== partial.stored);
      assert.equal(partial.conservative, true);
      const query = writer.query.bind(writer);
      const denied = t.mock.method(
        writer,
        "query",
        (sql: string, values?: unknown[]) => {
          if (sql.includes("idx.renew_feed_freshness"))
            throw new Error("Synthetic renewal failure");
          return query(sql, values);
        },
      );
      try {
        assertRun(await state.scan(feed), { code: "write_failed" });
      } finally {
        denied.mock.restore();
      }
      assert.deepEqual(await state.checkpoint(), pending);
      assert.deepEqual((await state.listings())[2], before[2]);
      assert.deepEqual(await state.scan(feed), {
        ...complete,
        pagesRead: 1,
        recordsSeen: 0,
        listingsRemoved: 1,
        counts: { accepted: 2, rejected: 0, rejectedByCode: {} },
      });
      assert.deepEqual(
        feed.calls.map(({ query }) => query),
        ["", "?cursor=2", "?cursor=2", "?cursor=2"],
      );
      assert.deepEqual(await state.checkpoint(), {
        version: pending.version + 1n,
        scanNumber: pending.scanNumber,
        active: false,
        nextLink: null,
        recordsSeen: 2,
        unreadableRecords: 0,
      });
      assert.equal((await state.listings())[2].facts, null);
      assert.equal((await state.oldestIngest()).stored, partial.actual);
      assert.deepEqual((await db.query(startSql, [state.feedId])).rows, start);
    },
  );

  await t.test(
    "a page already requested can commit during a wait",
    async (t) => {
      const peer = await connectWriter(t);
      const delay = { status: 503, retryAfter: "120" };
      const delayed = await standIn(t, () => delay);
      const denied = await standIn(t, () => ({ status: 401 }));
      const newer = record("first", 2, "225.00");
      let failFinal = false;
      const query = writer.query.bind(writer);
      const read = (sql: string, values?: unknown[]) => {
        if (failFinal && sql.includes("AS status"))
          throw new Error("Final read failed");
        return query(sql, values);
      };
      t.mock.method(writer, "query", read);
      for (const mode of ["incremental", "scan"] as const) {
        for (const nextLink of ["?cursor=next", undefined]) {
          failFinal = false;
          const state = await setup(t, `wait_${mode}_${Boolean(nextLink)}`);
          if (mode === "scan") await state.incremental(denied);
          const feed = await standIn(t, async () => {
            await state.incremental(delayed, peer);
            failFinal = Boolean(nextLink);
            return page([newer], nextLink);
          });
          const work = state[mode](feed);
          const result = await withFeedHolds(writer, state.feedId, work);
          const { waitUntil, stopped } = (await readFeedState(
            db,
            state.feedId,
          ))!.status;
          assert.ok(waitUntil);
          assert.equal(stopped, mode === "scan");
          assertRun(result, {
            code: nextLink ? "waiting" : "complete",
            counts: { accepted: 1, rejected: 0 },
            ...(nextLink && { nextStep: { kind: "retry" } }),
            holds: nextLink
              ? { known: false, stopped: null, wait: null, check: "status" }
              : { known: true, stopped, wait: { waitUntil } },
          });
          assert.equal((await state.listings())[0].facts?.price, 225);
          assert.equal(feed.calls.length, 1);
        }
      }
    },
  );

  await t.test(
    "a 404 continuation closes the scan and the next scan ignores its stamps",
    async (t) => {
      const state = await setup(t, "rejected");
      const finished = await state.lastRun();
      assert.ok(finished);
      const feed = await standIn(t, (_url, n) => {
        if (n === 1) return page([first], "?cursor=expired");
        if (n === 2) return { status: 404 };
        return page([second, third]);
      });
      assertRun(await state.scan(feed), {
        code: "continuation_rejected",
        nextStep: { kind: "retry" },
        pagesRead: 1,
        recordsSeen: 1,
        listingsRemoved: 0,
        counts: { accepted: 1, rejected: 0, rejectedByCode: {} },
      });
      assert.deepEqual(await state.lastRun(), finished);
      const ended = await state.checkpoint();
      assert.equal(ended.active, false);
      assert.equal(ended.nextLink, null);
      await db.query(
        "UPDATE idx.feed_scan_positions SET started_at = '2000-01-01' WHERE feed_id = $1",
        [state.feedId],
      );
      const [previous] = (await state.incrementalState()).feed;
      assert.ok((await state.listings()).every(({ facts }) => facts !== null));
      assertRun(await state.scan(feed), {
        ...complete,
        pagesRead: 1,
        recordsSeen: 2,
        listingsRemoved: 1,
      });
      assert.equal(
        (await state.checkpoint()).scanNumber,
        ended.scanNumber + 1n,
      );
      assert.deepEqual(
        feed.calls.map(({ query }) => query),
        ["", "?cursor=expired", ""],
      );
      assert.equal((await state.listings())[0].facts, null);
      const [renewed] = (await state.incrementalState()).feed;
      assert.ok(renewed.refreshed_at > previous.refreshed_at);
    },
  );

  await t.test(
    "incremental additions, edits, replays and withdrawals survive a running scan",
    async (t) => {
      const withdrawn = record("withdrawn");
      const replay = record("replay", 2);
      const state = await setup(t, "interleaved", [
        first,
        second,
        third,
        withdrawn,
        replay,
      ]);
      const peer = await connectWriter(t);
      let afterPoll: Awaited<ReturnType<typeof state.listings>> | undefined;
      let pollState:
        Awaited<ReturnType<typeof state.incrementalState>> | undefined;
      const feed = await standIn(t, async (_url, n) => {
        if (n === 1) return page([third], "?cursor=2");
        await state.poll(
          [
            record("added", 3, "33.00"),
            record("first", 3, "333.00"),
            record("replay"),
            { ...record("withdrawn", 3), StandardStatus: "Withdrawn" },
          ],
          peer,
        );
        afterPoll = await state.listings();
        pollState = await state.incrementalState();
        return page([withdrawn]);
      });
      assertRun(await state.scan(feed), {
        ...complete,
        pagesRead: 2,
        recordsSeen: 2,
        listingsRemoved: 1,
      });
      const { outcomes, position } = await state.incrementalState();
      assert.deepEqual(outcomes, pollState!.outcomes);
      assert.deepEqual(position, pollState!.position);
      const after = await state.listings();
      const missing = after.find(({ key }) => key === second.ListingKey)!;
      assert.ok(missing.hold);
      assert.deepEqual(
        after,
        afterPoll!.map((listing) =>
          listing.key === second.ListingKey
            ? {
                ...listing,
                facts: null,
                revision: revision(0),
                hold: missing.hold,
              }
            : listing,
        ),
      );
      assert.deepEqual(
        after.map(({ facts }) => facts?.price ?? null),
        [33, 333, 100, null, 100, null],
      );
      const next = await standIn(t, () => page([third]));
      assertRun(await state.scan(next), { ...complete, listingsRemoved: 3 });
    },
  );

  await t.test(
    "an empty scan leaves listings and their deadline alone",
    async (t) => {
      const state = await setup(t, "empty", [first]);
      const before = await state.listings();
      const feed = await standIn(t, () => page([]));
      const freshness = (await state.incrementalState()).feed;
      await state.clearOldestIngest();
      assertRun(await state.scan(feed), {
        code: "empty_scan",
        nextStep: { kind: "stop" },
        pagesRead: 1,
        recordsSeen: 0,
        listingsRemoved: 0,
      });
      assert.equal((await state.checkpoint()).active, false);
      const { stored, actual } = await state.oldestIngest();
      assert.ok(actual);
      assert.equal(stored, actual);
      assert.deepEqual(await state.listings(), before);
      assert.deepEqual((await state.incrementalState()).feed, freshness);
    },
  );

  await t.test(
    "an unreadable key on the final page blocks absence withdrawals but permits repairs",
    async (t) => {
      const state = await setup(t, "unreadable_final", [first, second]);
      const [before] = await state.listings();
      const feed = await standIn(t, () =>
        page([
          { ...first, ListingKey: undefined },
          record("second", 2, "225.00"),
        ]),
      );
      await state.clearOldestIngest();
      assertRun(await state.scan(feed), {
        code: "unreadable_keys",
        nextStep: { kind: "stop" },
        pagesRead: 1,
        recordsSeen: 2,
        listingsRemoved: 0,
        unreadableRecords: 1,
      });
      assert.equal((await state.checkpoint()).active, false);
      const { stored, actual } = await state.oldestIngest();
      assert.ok(actual);
      assert.equal(stored, actual);
      const [kept, repaired] = await state.listings();
      assert.deepEqual(kept, before);
      assert.equal(repaired.facts?.price, 225);
    },
  );

  await t.test(
    "unreadable keys from an earlier page still block absence withdrawals after a resume",
    async (t) => {
      const state = await setup(t, "unreadable_resume");
      const before = await state.listings();
      const feed = await standIn(t, (_url, n) => {
        if (n === 1) {
          const oversized = { ...first, ListingKey: "a".repeat(1025) };
          return page([oversized, oversized, second], "?cursor=2");
        }
        if (n === 2) return { status: 503 };
        return page([record("third", 2, "225.00"), second]);
      });
      assertRun(await state.scan(feed), {
        code: "http_error",
        nextStep: { kind: "retry" },
        pagesRead: 1,
        recordsSeen: 3,
        listingsRemoved: 0,
      });
      assert.equal((await state.checkpoint()).unreadableRecords, 2);
      assertRun(await state.scan(feed), {
        code: "unreadable_keys",
        nextStep: { kind: "stop" },
        pagesRead: 1,
        recordsSeen: 2,
        listingsRemoved: 0,
        unreadableRecords: 2,
      });
      const [kept, , repaired] = await state.listings();
      assert.deepEqual(kept, before[0]);
      assert.equal(repaired.facts?.price, 225);
      assert.equal((await state.checkpoint()).active, false);
      assertRun(await state.scan(feed), {
        ...complete,
        pagesRead: 1,
        recordsSeen: 2,
        listingsRemoved: 1,
      });
      assert.equal((await state.listings())[0].facts, null);
    },
  );

  for (const [label, interrupted, timestamp, active] of [
    ["uninterrupted", false, "unreadable", first],
    ["resumed", true, "unreadable", first],
    ["ordered", false, revision(2), first],
  ] as const) {
    await t.test(
      `a withdrawal stays in force across pages of an ${label} scan`,
      async (t) => {
        const state = await setup(t, `withdrawal_${label}`, [first]);
        const [before] = await state.listings();
        const withdrawal = {
          ...first,
          StandardStatus: "Withdrawn",
          ModificationTimestamp: timestamp,
        };
        const feed = await standIn(t, (_url, n) => {
          if (n === 1) return page([withdrawal], "?cursor=2");
          if (n === 2 && interrupted) return { status: 503 };
          return page([active]);
        });
        if (interrupted) {
          assertRun(await state.scan(feed), { code: "http_error" });
          assert.ok((await state.checkpoint()).active);
        }
        assertRun(await state.scan(feed), {
          code: label === "ordered" ? "complete" : "unplaceable_records",
        });
        const [after] = await state.listings();
        if (label === "ordered") assert.equal(after.facts, null);
        else {
          assert.equal(after.facts?.entire_listing_display, false);
          assert.equal(after.revision, before.revision);
          await state.ageHold();
        }
        assert.equal((await state.checkpoint()).active, false);
        const fresh = record("first", 3);
        const retry = await standIn(t, () => page([fresh]));
        assertRun(await state.scan(retry), complete);
        const [restored] = await state.listings();
        assert.equal(restored.id, before.id);
        assert.equal(restored.facts?.price, 100);
        assert.equal(restored.revision, fresh.ModificationTimestamp);
      },
    );
  }

  await t.test(
    "a competing runner cannot write a page after another runner finishes",
    async (t) => {
      const state = await setup(t, "competing");
      const peer = await connectWriter(t);
      const winner = await standIn(t, () => page([first, second]));
      let winningState:
        Awaited<ReturnType<typeof state.checkpoint>> | undefined;
      let winningListings:
        Awaited<ReturnType<typeof state.listings>> | undefined;
      const loser = await standIn(t, async () => {
        assertRun(await state.scan(winner, peer), {
          ...complete,
          pagesRead: 1,
          recordsSeen: 2,
          listingsRemoved: 1,
        });
        winningState = await state.checkpoint();
        winningListings = await state.listings();
        return page([record("loser", 2), record("first", 2)]);
      });
      assertRun(await state.scan(loser), {
        code: "position_changed",
        nextStep: none,
        pagesRead: 1,
        recordsSeen: 2,
        listingsRemoved: 0,
      });
      assert.deepEqual(await state.checkpoint(), winningState);
      assert.deepEqual(await state.listings(), winningListings);
      assert.equal((await state.checkpoint()).scanNumber, 1n);
    },
  );

  await t.test(
    "a failed competing scan can apply notices while the healthy scan finishes",
    async (t) => {
      const state = await setup(t, "competing_notices");
      const peer = await connectWriter(t);
      const notices = {
        approvedFeedBlocks: [
          { ...disclosures.approvedFeedBlocks[0], text: "New feed notice" },
        ],
        approvedListingBlocks: [
          {
            ...disclosures.approvedListingBlocks[0],
            text: "New listing notice",
          },
        ],
        approvedPageBlocks: [
          { ...disclosures.approvedFeedBlocks[0], id: "new_page_notice" },
        ],
      };
      let failed: Awaited<ReturnType<typeof state.scan>> | undefined;
      const feed = await standIn(t, async (_url, n) => {
        if (n === 1) return page([first], "?cursor=2");
        if (n === 3) return { status: 503 };
        failed = await state.scan(feed, peer, notices);
        return page([record("third", 2, "225.00")]);
      });
      const counts = { accepted: 2, rejected: 0, rejectedByCode: {} };
      assertRun(await state.scan(feed), {
        ...complete,
        pagesRead: 2,
        listingsRemoved: 1,
        counts,
      });
      assertRun(failed, { code: "http_error", pagesRead: 0 });
      assertRun(await state.lastRun(), { kind: "scan", counts });
      const {
        feed: [stored],
      } = await state.incrementalState();
      assert.deepEqual(stored.display_blocks, notices.approvedFeedBlocks);
      const listings = await state.listings();
      assert.deepEqual(
        listings.map(({ facts }) => facts?.price ?? null),
        [100, null, 225],
      );
      for (const { facts } of listings) {
        if (!facts) continue;
        assert.deepEqual(facts.display_blocks, notices.approvedListingBlocks);
        assert.deepEqual(facts.page_blocks, notices.approvedPageBlocks);
      }
    },
  );

  await t.test(
    "retrying a scan after a lost startup commit acknowledgment changes no rows",
    async (t) => {
      const state = await setup(t, "lost_startup_commit");
      const notices = {
        ...disclosures,
        approvedListingBlocks: [
          { ...disclosures.approvedListingBlocks[0], text: "Updated notice" },
        ],
      };
      const feed = await standIn(t, () => ({ status: 503 }));
      const query = writer.query.bind(writer);
      const fault = t.mock.method(
        writer,
        "query",
        async (sql: string, values: unknown[] = []) => {
          const result = await query(sql, values);
          if (sql === "COMMIT")
            throw new Error("Synthetic lost acknowledgment");
          return result;
        },
      );
      async function noticeVersions() {
        const { rows } = await db.query(
          `SELECT id, xmin::text AS version FROM idx.feeds WHERE id = $1
          UNION ALL
          SELECT l.id, l.xmin::text FROM idx.listings l
          JOIN idx.source_mappings m ON m.listing_id = l.id
          WHERE m.feed_id = $1 ORDER BY id`,
          [state.feedId],
        );
        return rows;
      }

      const before = await noticeVersions();
      try {
        assertRun(await state.scan(feed, writer, notices), {
          code: "write_failed",
          pagesRead: 0,
        });
      } finally {
        fault.mock.restore();
      }
      assert.equal(feed.calls.length, 0);
      const checkpoint = await state.checkpoint();
      assert.equal(checkpoint.active, true);
      const applied = await noticeVersions();
      assert.equal(applied.length, 4);
      assert.notDeepEqual(applied, before);

      assertRun(await state.scan(feed, writer, notices), {
        code: "http_error",
        pagesRead: 0,
      });
      assert.equal(feed.calls.length, 1);
      assert.deepEqual(await state.checkpoint(), checkpoint);
      assert.deepEqual(await noticeVersions(), applied);
    },
  );

  await t.test(
    "a clean scan restores an absent home's original ID and revision",
    async (t) => {
      const state = await setup(t, "restore", [first, second]);
      const request = await licensedApi(state.siteId);
      const [before] = await state.listings();
      const detail = `${search}/${before.id}`;
      const feed = await standIn(t, () => page([second]));
      assertRun(await state.scan(feed), { ...complete, listingsRemoved: 1 });
      const [removed] = await state.listings();
      assertRun(removed, { id: before.id, facts: null, revision: revision(0) });
      assert.ok(removed.hold);
      await request(detail, 404);

      await state.ageHold();
      const returned = await standIn(t, () => page([first, second]));
      assertRun(await state.scan(returned), complete);
      const [restored] = await state.listings();
      assertRun(restored, {
        id: before.id,
        revision: before.revision,
        hold: null,
      });
      assert.equal((await request(detail, 200)).data.id, before.id);
    },
  );

  await t.test(
    "a newer late poll copy stays hidden until a scan sees the home again",
    async (t) => {
      const state = await setup(t, "late_after_absence", [first, second]);
      const request = await licensedApi(state.siteId);
      const [before] = await state.listings();
      const detail = `${search}/${before.id}`;
      const missing = await standIn(t, () => page([second]));
      assertRun(await state.scan(missing), {
        ...complete,
        listingsRemoved: 1,
      });
      const [removed] = await state.listings();
      const newer = record("first", 2, "225.00");
      await state.poll([newer]);
      const [held] = await state.listings();
      assert.equal(held.hold, removed.hold);
      assert.equal(held.revision, newer.ModificationTimestamp);
      assertRun(held.facts, { price: 225, entire_listing_display: false });
      await request(detail, 404);

      await state.ageHold();
      const [beforeRemoval] = await state.listings();
      assertRun(await state.scan(missing), {
        ...complete,
        listingsRemoved: 1,
      });
      const [removedAgain] = await state.listings();
      assertRun(removedAgain, { facts: null, revision: revision(1) });
      assert.ok(removedAgain.hold);
      assert.notEqual(removedAgain.hold, beforeRemoval.hold);
      await state.ageHold();
      const returned = await standIn(t, () => page([newer, second]));
      assertRun(await state.scan(returned), complete);
      assert.equal((await request(detail, 200)).data.price.amount, "225.00");
    },
  );

  await t.test(
    "a valid restriction replayed by polls during every scan does not renew a hold",
    async (t) => {
      const state = await setup(t, "replayed_confirmation", [first]);
      const peer = await connectWriter(t);
      const unplaceable = await standIn(t, () => page([unreadableRestriction]));
      assertRun(await state.incremental(unplaceable), {
        code: "unplaceable_records",
      });
      const scan = await standIn(t, async () => {
        await state.poll([restricted], peer);
        return page([restricted]);
      });
      assertRun(await state.scan(scan), complete);
      const [held] = await state.listings();
      assert.ok(held.hold);
      assert.equal(held.facts?.entire_listing_display, false);

      await state.ageHold();
      assertRun(await state.scan(scan), complete);
      const [visible] = await state.listings();
      assert.equal(visible.hold, null);
      assertRun(visible.facts, {
        entire_listing_display: true,
        address: null,
        images: [],
      });
    },
  );

  await t.test(
    "a poll that renews a hold during a scan blocks release until a later clean scan",
    async (t) => {
      const state = await setup(t, "renewed_during_scan", [first]);
      const peer = await connectWriter(t);
      const unplaceable = await standIn(t, () => page([unreadableRestriction]));
      assertRun(await state.incremental(unplaceable), {
        code: "unplaceable_records",
      });
      await state.ageHold();
      const [before] = await state.listings();

      const scan = await standIn(t, async () => {
        assert.ok((await state.checkpoint()).active);
        assertRun(await state.incremental(unplaceable, peer), {
          code: "unplaceable_records",
        });
        return page([first]);
      });
      assertRun(await state.scan(scan), complete);
      const [held] = await state.listings();
      assert.ok(held.hold);
      assert.notEqual(held.hold, before.hold);
      assert.equal(held.facts?.entire_listing_display, false);

      await state.ageHold();
      const later = await standIn(t, () => page([restricted]));
      assertRun(await state.scan(later), complete);
      const [visible] = await state.listings();
      assert.equal(visible.hold, null);
      assertRun(visible.facts, {
        entire_listing_display: true,
        address: null,
        images: [],
      });
    },
  );

  await t.test(
    "a poll replay does not protect a held home missing from the scan",
    async (t) => {
      const state = await setup(t, "held_missing", [first, second]);
      const peer = await connectWriter(t);
      const unplaceable = await standIn(t, () => page([unreadableRestriction]));
      assertRun(await state.incremental(unplaceable), {
        code: "unplaceable_records",
      });
      await state.poll([restricted]);
      await state.ageHold();
      const [held] = await state.listings();
      const scan = await standIn(t, async () => {
        await state.poll([restricted], peer);
        return page([second]);
      });

      assertRun(await state.scan(scan), { ...complete, listingsRemoved: 1 });
      const [removed] = await state.listings();
      assert.equal(removed.facts, null);
      assert.equal(removed.revision, revision(1));
      assert.ok(removed.hold);
      assert.notEqual(removed.hold, held.hold);
    },
  );

  await t.test(
    "a copy older than a held home's restriction cannot store its address or photos",
    async (t) => {
      const state = await setup(t, "held_correction_missing", [second]);
      const request = await licensedApi(state.siteId);
      const unplaceable = await standIn(t, () => page([unreadableRestriction]));
      assertRun(await state.incremental(unplaceable), {
        code: "unplaceable_records",
      });
      await state.poll([restricted]);
      const [held] = await state.listings();
      const detail = `${search}/${held.id}`;
      const stale = await standIn(t, () => page([second]));
      const missed = await state.scan(stale);
      assertRun(missed, { ...complete, listingsRemoved: 1 });
      const [removed] = await state.listings();
      assertRun(removed, { facts: null, revision: revision(1) });
      await state.poll([first]);
      assert.deepEqual((await state.listings())[0], removed);
      await request(detail, 404);

      await state.ageHold();
      const later = await standIn(t, () => page([restricted, second]));
      assertRun(await state.scan(later), complete);
      const { data } = await request(detail, 200);
      assertRun(data, { id: held.id, address: null });
      assert.deepEqual(data.images, []);
    },
  );

  await t.test(
    "a clean scan holds both missing visible homes and corrected held homes",
    async (t) => {
      const state = await setup(t, "held_update_during_scan");
      const peer = await connectWriter(t);
      const request = await licensedApi(state.siteId);
      const [, visible] = await state.listings();
      const detail = `${search}/${visible.id}`;
      await request(detail, 200);
      const unplaceable = await standIn(t, () => page([unreadableRestriction]));
      assertRun(await state.incremental(unplaceable), {
        code: "unplaceable_records",
      });
      await state.ageHold();
      const [before] = await state.listings();
      const scan = await standIn(t, async () => {
        await state.poll([restricted], peer);
        return page([third]);
      });
      assertRun(await state.scan(scan), { ...complete, listingsRemoved: 2 });
      const [held, missing] = await state.listings();
      assert.ok(held.hold);
      assert.notEqual(held.hold, before.hold);
      assertRun(held, { facts: null, revision: revision(1) });
      assert.ok(missing.hold);
      assertRun(missing, { facts: null, revision: revision(0) });
      await request(detail, 404);
    },
  );
});
