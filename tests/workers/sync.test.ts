import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import pg from "pg";
import ts from "typescript";
import { FixtureConnector } from "@idx-kit/engine/src/connectors/fixture.ts";
import {
  readFeedState,
  saveFeedWait,
} from "@idx-kit/engine/src/db/feed-sync-outcomes.ts";
import { readFeedCheckpoint } from "@idx-kit/engine/src/db/feed-sync-positions.ts";
import { applyScanDisclosures } from "@idx-kit/engine/src/db/listings.ts";
import { seed } from "@idx-kit/engine/src/db/seed.ts";
import { syncIncrementally } from "@idx-kit/engine/src/sync/incremental.ts";
import { validateResponse } from "../api/contract.ts";
import { fixtureDisclosures } from "../api/listing-page.ts";
import { keyCommand } from "../api/runtime.ts";
import { registerSecret } from "../logs.ts";
import {
  connectWriter,
  feedToken,
  page,
  setTestAddress,
  standIn,
} from "../sync/feed.ts";
import { startWorker } from "./runtime.ts";

const configPath = "packages/engine/wrangler.sync.jsonc";
const port = 8790;
const explorer = `http://127.0.0.1:${port}/cdn-cgi/local/explorer/api`;

async function tick(signal?: AbortSignal) {
  const response = await fetch(
    `${explorer}/local/scheduled?worker=idx-kit-sync`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cron: "*/30 * * * *" }),
      signal,
    },
  );
  const data = await response.json();
  assert.ok(response.ok && data.success, "Scheduled dispatch failed");
  return data.result.outcome;
}

async function openSyncWorker(t: TestContext, vars: Record<string, string>) {
  const directory = await mkdtemp(`${tmpdir()}/idx-worker-sync-`);
  let stop = () => Promise.resolve();
  t.after(async () => {
    await stop();
    await rm(directory, { recursive: true, force: true });
  });
  const { config } = ts.parseConfigFileTextToJson(
    configPath,
    await readFile(configPath, "utf8"),
  );
  config.main = resolve(dirname(configPath), config.main);
  const path = `${directory}/wrangler.json`;
  await writeFile(path, JSON.stringify(config));
  const bindings = Object.entries(vars).map(
    ([name, value]) => `${name}='${value}'`,
  );
  await writeFile(`${directory}/.dev.vars`, bindings.join("\n"), {
    mode: 0o600,
  });
  const worker = await startWorker(path, port, {
    writer: true,
    readyPath: "/cdn-cgi/local/explorer/api/local/workers",
    logLevel: "log",
  });
  stop = worker.stop;
  return { worker, directory };
}

test("scheduled listing sync on Workers", { timeout: 240_000 }, async (t) => {
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  t.after(() => db.end());
  const fixtures = await new FixtureConnector().read();
  const [fixture] = fixtures.feeds;
  const suffix = randomUUID();
  const feedId = `feed_worker_${suffix}`;
  const siteId = `site_worker_${suffix}`;
  const initialFeed = {
    ...fixture,
    id: feedId,
    refreshedAt: "2000-01-01T00:00:00Z",
    expiresAt: "2000-01-01T01:00:00Z",
  };
  await seed(db, {
    feeds: [initialFeed],
    listings: [],
    sites: [{ id: siteId, feedIds: [feedId] }],
  });
  const records = [1, 2, 3].map((number) => ({
    ...fixtures.listings[0].source,
    ListingKey: `Synthetic Worker listing ${number}`,
    ModificationTimestamp: "2026-11-03T00:00:00.000001Z",
  }));
  const invalid = { ...records[1], ListPrice: "invalid synthetic price" };
  let reply: Parameters<typeof standIn>[1];
  const feed = await standIn(t, (url, number) => reply(url, number));
  const feedSettings = {
    feedId,
    propertyUrl: new URL(feed.propertyUrl),
    synthetic: true,
    pageSize: 1,
    disclosures: fixtureDisclosures(fixtures, fixture.id),
  };
  await setTestAddress(db, feedId, feedSettings.propertyUrl);
  const feedJson = JSON.stringify(feedSettings);
  registerSecret(feedToken);
  const vars = {
    IDX_SYNC_FEED_JSON: feedJson,
    IDX_SYNC_FEED_TOKEN: feedToken,
  };
  const checkRedacted = (output: string, ...extra: string[]) => {
    for (const value of [
      feedToken,
      feedId,
      feed.propertyUrl,
      feedJson,
      process.env.LISTING_WRITER_DATABASE_URL!,
      ...extra,
    ])
      assert.ok(!output.includes(value), "Sync diagnostics must omit settings");
  };
  let worker: Awaited<ReturnType<typeof startWorker>>;
  async function open(t: TestContext, settings: Record<string, string> = vars) {
    const opened = await openSyncWorker(t, settings);
    worker = opened.worker;
    return opened.directory;
  }
  const reports = () =>
    worker
      .logs()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter(({ operation }) => operation === "listing.sync");
  async function report(index: number, code: string, pagesApplied: number) {
    for (let i = 0; i < 100; i++) {
      const result = reports()[index];
      if (result) {
        assert.equal(result.code, code);
        assert.equal(result.pagesApplied, pagesApplied);
        checkRedacted(JSON.stringify(result));
        return result;
      }
      await setTimeout(20);
    }
    assert.fail("Scheduled run did not log its report");
  }
  async function check(
    code: string,
    pagesApplied: number,
    expected = ["complete", "not_due", "page_limit", "waiting"].includes(code)
      ? "ok"
      : "exception",
  ) {
    const index = reports().length;
    assert.equal(await tick(), expected);
    return report(index, code, pagesApplied);
  }
  async function savePartialPage(peer: pg.Client, cursor: string) {
    reply = () => page([], cursor);
    const result = await syncIncrementally(
      peer,
      { ...feedSettings, connector: feed.connector },
      1,
    );
    assert.equal(result.code, "page_limit");
  }

  const setAge = (age: string) =>
    db.query(
      `UPDATE idx.feeds SET refreshed_at = statement_timestamp() - $2::interval,
       expires_at = statement_timestamp() + interval '1 hour' - $2::interval WHERE id=$1`,
      [feedId, age],
    );

  await t.test(
    "the first load resumes, a poll keeps its choice and a scan removes an omitted listing",
    async (t) => {
      const directory = await open(t);
      const engine = await startWorker("packages/engine/wrangler.jsonc", 8787);
      t.after(() => engine.stop());
      const { secret } = await keyCommand(
        directory,
        "create",
        siteId,
        "listings:read",
      );
      const path = "/api/v1/listings";
      const readApi = async (status: number, id?: string) => {
        const response = await fetch(
          `http://127.0.0.1:8787${path}${id ? `/${id}` : ""}`,
          {
            headers: { Authorization: `Bearer ${secret}` },
          },
        );
        const body = await response.json();
        assert.equal(response.status, status);
        validateResponse(id ? `${path}/{listingId}` : path, response, body);
        return body;
      };
      const saved = {
        ...feedSettings.disclosures,
        approvedFeedBlocks: [
          {
            ...feedSettings.disclosures.approvedFeedBlocks[0],
            text: "Approved synthetic notice",
          },
        ],
      };
      await applyScanDisclosures(db, feedId, saved);
      const omitted = { ...records[0], ListingKey: "Synthetic omitted home" };
      reply = (_url, number) =>
        page(number === 1 ? [omitted] : [], `?cursor=load-${number}`);
      const limited = await check("page_limit", 500);
      assert.equal(limited.status.scanInProgress, true);
      assert.equal(feed.calls.length, 500);
      assert.equal(limited.counts.accepted, 1);

      const requests = new EventEmitter();
      const stalled = once(requests, "stalled");
      reply = (url) => {
        if (url.search === "?cursor=load-500")
          return page([], "?cursor=resume");
        requests.emit("stalled");
        return "stall";
      };
      const abort = new AbortController();
      const interrupted = tick(abort.signal).catch((error) => {
        if (!abort.signal.aborted) throw error;
      });
      try {
        await Promise.race([
          stalled,
          interrupted.then(() => assert.fail("Run ended before the cutoff")),
        ]);
      } finally {
        abort.abort();
        await worker.stop();
        await interrupted;
      }
      const resumedAt = feed.calls.length;
      assert.deepEqual(
        feed.calls.slice(500).map(({ query }) => query),
        ["?cursor=load-500", "?cursor=resume"],
      );
      await open(t);
      reply = () => page([]);
      const loaded = await check("complete", 1);
      assert.equal(feed.calls[resumedAt]?.query, "?cursor=resume");
      assert.equal(loaded.status.scanNumber, limited.status.scanNumber);
      assert.equal(loaded.status.lastScanClean, true);
      assert.ok(loaded.status.completedMark);
      const [{ id: omittedId }] = (await readApi(200)).data;
      await readApi(200, omittedId);

      const pollStart = feed.calls.length;
      reply = async () => {
        if (feed.calls.length > pollStart + 1) return page([]);
        await setAge("40 minutes");
        return page([], "?cursor=poll");
      };
      const polled = await check("complete", 2);
      assert.equal(polled.kind, "incremental");
      assert.equal(polled.counts.accepted, 0);
      assert.equal(polled.counts.rejected, 0);
      assert.equal(polled.status.scanNumber, loaded.status.scanNumber);
      assert.match(
        decodeURIComponent(feed.calls[pollStart].query),
        /\$filter=/,
      );
      assert.equal(feed.calls.at(-1)?.query, "?cursor=poll");

      reply = () => ({ status: 401 });
      await syncIncrementally(db, {
        ...feedSettings,
        connector: feed.connector,
      });
      const scanStart = feed.calls.length;
      reply = (url) =>
        url.search ? { status: 503 } : page([records[0], invalid], "?cursor=2");
      const first = await check("http_error", 1);
      assert.equal(first.httpStatus, 503);
      assert.equal(first.status.lastOutcome.httpStatus, 401);
      const partialCounts = {
        accepted: 1,
        rejected: 1,
        rejectedByCode: { invalid_change: 1 },
      };
      assert.deepEqual(first.counts, partialCounts);
      assert.equal(first.kind, "scan");
      assert.equal("pagesRead" in first, false);
      assert.equal(first.recordsSeen, 2);
      assert.equal(first.listingsRemoved, 0);
      assert.equal(first.status.recordsSeen, 2);
      assert.equal(first.status.scanInProgress, true);
      assert.equal(first.status.stopped, true);
      assert.equal(first.status.lastScanClean, true);
      assert.ok(first.status.scanStartedAt);
      assert.ok(first.status.nextScanAt);
      await readApi(200, omittedId);

      reply = () => ({ status: 429, retryAfter: "86400" });
      const failed = await check("http_error", 0);
      assert.equal(failed.status.scanStartedAt, first.status.scanStartedAt);
      assert.equal(feed.calls.at(-1)?.query, "?cursor=2");
      await setAge("61 minutes");
      const waiting = await check("waiting", 0);
      assert.equal(waiting.status.recordsSeen, 2);
      assert.ok(Date.parse(waiting.status.expiresAt) < Date.now());
      assert.equal(feed.calls.length, scanStart + 3);

      await db.query("UPDATE idx.feeds SET wait_until = NULL WHERE id = $1", [
        feedId,
      ]);
      reply = () => page([records[2]]);
      const last = await check("complete", 1);
      const counts = { ...partialCounts, accepted: 2 };
      assert.deepEqual(last.counts, counts);
      assert.equal(last.status.refreshedAt, first.status.scanStartedAt);
      assert.equal(last.status.waitUntil, null);
      assert.equal(last.status.stopped, true);
      assert.equal(last.listingsRemoved, 1);
      assert.equal(last.recordsSeen, 1);
      assert.deepEqual(
        feed.calls.slice(scanStart).map(({ query }) => query),
        ["", "?cursor=2", "?cursor=2", "?cursor=2"],
      );
      assert.ok(feed.calls.every(({ authorized }) => authorized));
      assert.deepEqual(
        feed.preferences.slice(scanStart),
        Array(4).fill("odata.maxpagesize=1"),
      );
      assert.equal((await readApi(200)).data.length, 2);
      await readApi(404, omittedId);
      const { rows } = await db.query(
        "SELECT display_blocks FROM idx.feeds WHERE id=$1",
        [feedId],
      );
      assert.deepEqual(rows[0].display_blocks, saved.approvedFeedBlocks);
      checkRedacted(worker.rawLogs(), invalid.ListingKey, invalid.ListPrice);
    },
  );

  await t.test("a first load that rejects every record fails", async (t) => {
    const rejectedFeedId = `${feedId}_rejected`;
    await seed(db, {
      feeds: [{ ...initialFeed, id: rejectedFeedId }],
      listings: [],
      sites: [],
    });
    await setTestAddress(db, rejectedFeedId, feedSettings.propertyUrl);
    await open(t, {
      ...vars,
      IDX_SYNC_FEED_JSON: JSON.stringify({
        ...feedSettings,
        feedId: rejectedFeedId,
      }),
    });
    reply = () => page([invalid]);
    const rejected = await check("complete", 1, "exception");
    assert.equal(rejected.kind, "scan");
    assert.equal(rejected.counts.accepted, 0);
    assert.equal(rejected.counts.rejected, 1);
    assert.equal(rejected.status.lastScanClean, false);
    await check("not_due", 0);
  });

  await t.test("a refused poll is tried again on the next run", async (t) => {
    const retired = "synthetic-retired-token";
    registerSecret(retired);
    await open(t, { ...vars, IDX_SYNC_FEED_TOKEN: retired });
    reply = (_url, number) =>
      feed.calls[number - 1].authorized
        ? page([invalid])
        : { status: 401, body: retired };
    const start = feed.calls.length;
    const refused = await check("http_error", 0);
    assert.equal(refused.httpStatus, 401);
    assert.equal(refused.status.stopped, true);
    assert.equal(refused.status.lastOutcome.httpStatus, 401);
    assert.equal(feed.calls.length, start + 1);
    checkRedacted(worker.rawLogs(), retired);
    await worker.stop();

    await open(t);
    const rejected = await check("complete", 1, "exception");
    assert.equal(rejected.kind, "incremental");
    assert.equal(rejected.counts.accepted, 0);
    assert.equal(rejected.counts.rejected, 1);
    assert.equal(rejected.status.stopped, false);
    assert.equal(feed.calls.length, start + 2);
    assert.equal(feed.calls.at(-1)?.query, feed.calls[start].query);
  });

  await t.test("overlapping runs save a page only once", async (t) => {
    await open(t);
    const before = await readFeedCheckpoint(db, feedId);
    const start = feed.calls.length;
    const record = { ...records[0], ListingKey: "Synthetic overlapping home" };
    const requests = new EventEmitter();
    const requested = once(requests, "first");
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    reply = async (_url, number) => {
      if (number === start + 1) {
        requests.emit("first");
        await held;
        return page([
          {
            ...record,
            ListPrice: "900.00",
            ModificationTimestamp: "2026-11-03T00:00:00.000002Z",
          },
        ]);
      }
      return page([{ ...record, ListPrice: "700.00" }]);
    };
    const stale = tick();
    try {
      await Promise.race([
        requested,
        stale.then(() => assert.fail("First run ended before the overlap")),
      ]);
      await check("complete", 1);
    } finally {
      release();
    }
    assert.equal(await stale, "ok");
    await report(1, "position_changed", 0);
    const after = await readFeedCheckpoint(db, feedId);
    assert.equal(after.version, before.version + 1n);
    assert.equal(after.position.nextLink, null);
    const { rows } = await db.query(
      `SELECT l.price = 700 AS winner_saved FROM idx.listings l
       JOIN idx.source_mappings m ON m.listing_id = l.id
       WHERE m.feed_id = $1 AND m.source_key = $2`,
      [feedId, record.ListingKey],
    );
    assert.deepEqual(rows, [{ winner_saved: true }]);
    assert.equal(feed.calls.length, start + 2);
    assert.equal(feed.calls.at(-1)?.query, feed.calls[start].query);
  });

  await t.test(
    "a refused wait write fails the run without retrying",
    async (t) => {
      await open(t);
      const start = feed.calls.length;
      reply = () => ({ status: 429, retryAfter: "60" });
      await db.query(
        "REVOKE UPDATE (wait_until) ON idx.feeds FROM idx_listing_writer",
      );
      try {
        assert.equal((await check("wait_save_failed", 0)).httpStatus, 429);
        assert.equal(feed.calls.length, start + 1);
        checkRedacted(worker.rawLogs());
      } finally {
        await db.query(
          "GRANT UPDATE (wait_until) ON idx.feeds TO idx_listing_writer",
        );
      }
    },
  );

  await t.test(
    "an overlapping failure cannot save a stop after another writer saves a page",
    async (t) => {
      await open(t);
      const peer = await connectWriter(t);
      const before = await readFeedState(db, feedId);
      assert.ok(before);
      const cursor = "?cursor=overlap";
      reply = async () => {
        // Keep the scheduled request open until the peer commits a page.
        await savePartialPage(peer, cursor);
        return { status: 401 };
      };
      await check("http_error", 0);
      const after = await readFeedState(db, feedId);
      assert.ok(after);
      assert.equal(after.checkpoint.version, before.checkpoint.version + 1n);
      assert.deepEqual(after.status.lastOutcome, before.status.lastOutcome);

      reply = () => page([]);
      await check("complete", 1);
      assert.equal(feed.calls.at(-1)?.query, cursor);
    },
  );

  await t.test(
    "a wait saved during a page stops the next request",
    async (t) => {
      await open(t);
      reply = async () => {
        await saveFeedWait(db, feedId, 120);
        return page([], "?cursor=waiting");
      };
      const start = feed.calls.length;
      await check("waiting", 1);
      assert.equal(feed.calls.length, start + 1);
      await db.query("UPDATE idx.feeds SET wait_until=NULL WHERE id=$1", [
        feedId,
      ]);
      reply = () => page([]);
      await check("complete", 1);
    },
  );

  await t.test(
    "the later deadline holds across overlapping progress in either order",
    async (t) => {
      await open(t);
      const peer = await connectWriter(t);
      for (const [first, second] of [
        ["60", "86400"],
        ["86400", "60"],
      ]) {
        let firstEnd = "";
        reply = async () => {
          await savePartialPage(peer, `?cursor=delay-${first}`);
          reply = () => ({ status: 429, retryAfter: first });
          await syncIncrementally(peer, {
            ...feedSettings,
            connector: feed.connector,
          });
          firstEnd = (await readFeedState(db, feedId))!.status.waitUntil!;
          return { status: 503, retryAfter: second };
        };
        await check("http_error", 0);
        const count = feed.calls.length;
        const waiting = await check("waiting", 0);
        assert.ok(firstEnd);
        if (second === "60")
          assert.equal(waiting.holds.wait.waitUntil, firstEnd);
        else
          assert.ok(
            Date.parse(waiting.holds.wait.waitUntil) > Date.parse(firstEnd),
          );
        assert.equal(feed.calls.length, count);
        await db.query("UPDATE idx.feeds SET wait_until = NULL WHERE id = $1", [
          feedId,
        ]);
      }
    },
  );

  await t.test("scheduled runs refuse a stale URL", async (t) => {
    await open(t, {
      ...vars,
      IDX_SYNC_FEED_JSON: JSON.stringify({
        ...feedSettings,
        propertyUrl: `${feed.propertyUrl}?selection=other`,
      }),
    });
    const count = feed.calls.length;
    await saveFeedWait(db, feedId, 120);
    const before = await readFeedState(db, feedId);
    await check("address_changed", 0);
    assert.equal(feed.calls.length, count);
    const after = await readFeedState(db, feedId);
    assert.deepEqual(after?.status, before?.status);
    assert.deepEqual(after?.checkpoint, before?.checkpoint);
  });

  await t.test("scheduled runs report a missing feed", async (t) => {
    await open(t, {
      ...vars,
      IDX_SYNC_FEED_JSON: JSON.stringify({
        ...feedSettings,
        feedId: "missing",
      }),
    });
    const start = feed.calls.length;
    assert.equal((await check("missing_feed", 0)).status, null);
    assert.equal(feed.calls.length, start);
  });

  const invalidJson = "{synthetic-invalid-feed-settings";
  for (const [name, json, token] of [
    ["invalid JSON", invalidJson, feedToken],
    ["missing token", feedJson, undefined],
  ] as const) {
    await t.test(name, async (t) => {
      const count = feed.calls.length;
      await open(t, {
        IDX_SYNC_FEED_JSON: json,
        ...(token === undefined ? {} : { IDX_SYNC_FEED_TOKEN: token }),
      });
      assert.equal(await tick(), "exception");
      assert.equal(feed.calls.length, count);
      await worker.stop();
      checkRedacted(worker.rawLogs(), invalidJson);
    });
  }
});
