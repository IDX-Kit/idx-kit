import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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
import {
  reportSyncStep,
  syncIncrementally,
} from "@idx-kit/engine/src/sync/incremental.ts";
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
const instances = `${explorer}/workflows/idx-kit-listing-sync/instances`;

async function localResult(response: Response) {
  const data = await response.json();
  assert.ok(
    response.ok && data.success,
    `Local API returned ${response.status}`,
  );
  return data.result;
}

async function localRequest(url: string, body?: object) {
  const response = await fetch(
    url,
    body === undefined
      ? undefined
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
  );
  return localResult(response);
}

async function deliver(time: number) {
  const result = await localRequest(
    `${explorer}/local/scheduled?worker=idx-kit-sync`,
    { cron: "*/30 * * * *", scheduled_time: time },
  );
  assert.equal(result.outcome, "ok");
  return `scheduled-${time}`;
}

async function finished(id: string, attempts = 200) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const response = await fetch(`${instances}/${id}`);
    if (response.status === 404) {
      await response.body?.cancel();
    } else {
      const result = await localResult(response);
      if (["complete", "errored", "terminated"].includes(result.status))
        return result;
    }
    await setTimeout(100);
  }
  assert.fail("Workflow did not finish");
}

async function openSyncWorker(
  t: TestContext,
  vars: Record<string, string>,
  replayAfterCommit = false,
) {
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
  if (replayAfterCommit) {
    const source = JSON.stringify(config.main);
    config.main = `${directory}/interrupt.mjs`;
    await writeFile(
      config.main,
      `import { ListingSync as Sync } from ${source};
export { default } from ${source};
export class ListingSync extends Sync {
  run(event, step) {
    return super.run(event, {
      do(name, options, apply) {
        return step.do(name, options, async () => {
          const page = await apply();
          const firstPoll = page?.kind === "incremental" && name === "apply page 1";
          const lastScan = page?.kind === "scan" && page.code === "complete";
          if (event.payload?.resume && (firstPoll || lastScan) && page.pagesApplied === 1) {
            return apply();
          }
          return page;
        });
      },
    });
  }
}
`,
    );
  }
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
    readyPath: "/cdn-cgi/local/explorer/api/workflows",
    persistTo: `${directory}/state`,
  });
  stop = worker.stop;
  return { worker, directory };
}

test("Worker sync steps log the same counts they return", (t) => {
  const log = t.mock.method(console, "log", () => {});
  const counts = {
    accepted: 2,
    rejected: 1,
    rejectedByCode: { invalid_change: 1 },
  };
  const output = reportSyncStep({ code: "complete", counts });
  assert.deepEqual(output, {
    code: "complete",
    nextStep: { kind: "none" },
    counts,
  });
  assert.equal(log.mock.callCount(), 1);
  assert.deepEqual(JSON.parse(log.mock.calls[0].arguments[0]), {
    operation: "listing.sync",
    ...output,
  });
});

test("scheduled listing sync on Workers", { timeout: 240_000 }, async (t) => {
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  t.after(() => db.end());
  const fixtures = await new FixtureConnector().read();
  const [fixture] = fixtures.feeds;
  const suffix = randomUUID();
  const feedId = `feed_worker_${suffix}`;
  const siteId = `site_worker_${suffix}`;
  await seed(db, {
    feeds: [
      {
        ...fixture,
        id: feedId,
        refreshedAt: "2000-01-01T00:00:00Z",
        expiresAt: "2000-01-01T01:00:00Z",
      },
    ],
    listings: [],
    sites: [{ id: siteId, feedIds: [feedId] }],
  });
  const records = [1, 2, 3].map((number) => ({
    ...fixtures.listings[0].source,
    ListingKey: `Synthetic Worker listing ${number}`,
    ModificationTimestamp: "2026-11-03T00:00:00.000001Z",
  }));
  const invalid = { ...records[1], ListPrice: "invalid synthetic price" };
  let reply:
    | typeof records
    | ReturnType<typeof page>
    | { status: number; retryAfter?: string }
    | (() => Promise<ReturnType<typeof page> | { status: number }>);
  const feed = await standIn(t, () => {
    if (typeof reply === "function") return reply();
    if (reply) return reply;
    return [records[0], invalid, records[2]];
  });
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
    IDX_SYNC_PAGES_PER_RUN: "2",
  };
  const checkRedacted = (output: string, ...extra: string[]) => {
    for (const value of [
      feedToken,
      feedId,
      feed.propertyUrl,
      feedJson,
      ...extra,
    ])
      assert.ok(!output.includes(value), "Sync diagnostics must omit settings");
  };
  let time = Date.UTC(2026, 10, 3);
  const tick = () => deliver((time += 30 * 60 * 1000));
  const check = async (id: string, code: string, pagesApplied: number) => {
    const result = await finished(id);
    assert.equal(result.status, "complete");
    assert.equal(result.output.code, code);
    assert.equal(result.output.pagesApplied, pagesApplied);
    return result.output;
  };
  async function savePartialPage(peer: pg.Client, cursor: string) {
    reply = page([], cursor);
    const result = await syncIncrementally(
      peer,
      { ...feedSettings, connector: feed.connector },
      1,
    );
    assert.equal(result.code, "page_limit");
  }

  const setAge = (age: string, id = feedId) =>
    db.query(
      `UPDATE idx.feeds SET refreshed_at = statement_timestamp() - $2::interval,
       expires_at = statement_timestamp() + interval '1 hour' - $2::interval WHERE id=$1`,
      [id, age],
    );

  await t.test(
    "a poll keeps its choice, then a scan resumes and removes an omitted listing",
    async (t) => {
      const { worker, directory } = await openSyncWorker(t, vars);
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
      reply = page([omitted]);
      const loaded = await check(await tick(), "complete", 1);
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
      const polled = await check(await tick(), "complete", 2);
      assert.equal(polled.kind, "incremental");
      assert.equal(polled.status.scanNumber, loaded.status.scanNumber);
      assert.match(
        decodeURIComponent(feed.calls[pollStart].query),
        /\$filter=/,
      );
      assert.equal(feed.calls.at(-1)?.query, "?cursor=poll");

      reply = { status: 401 };
      await syncIncrementally(db, {
        ...feedSettings,
        connector: feed.connector,
      });
      const scanStart = feed.calls.length;
      reply = [records[0], invalid, records[2]];
      const firstId = await tick();
      const first = await finished(firstId);
      checkRedacted(JSON.stringify(first));
      assert.equal(first.status, "complete");
      const firstCounts = { accepted: 1, rejected: 0, rejectedByCode: {} };
      const partialCounts = {
        accepted: 1,
        rejected: 1,
        rejectedByCode: { invalid_change: 1 },
      };
      assert.equal(first.output.code, "page_limit");
      assert.equal(first.output.kind, "scan");
      assert.equal(first.output.pagesApplied, 2);
      assert.equal("pagesRead" in first.output, false);
      assert.equal(first.output.recordsSeen, 2);
      assert.equal(first.output.listingsRemoved, 0);
      assert.equal(first.output.status.recordsSeen, 2);
      assert.equal(first.output.status.scanInProgress, true);
      assert.equal(first.output.status.stopped, true);
      assert.equal(first.output.status.lastScanClean, true);
      assert.ok(first.output.status.scanStartedAt);
      assert.ok(first.output.status.nextScanAt);
      assert.equal(first.steps.length, 2);
      for (const [index, step] of first.steps.entries()) {
        assert.deepEqual(
          step.output.counts,
          index === 0 ? firstCounts : partialCounts,
        );
        assert.equal(step.output.code, "page_limit");
        assert.deepEqual(step.config.retries, {
          limit: 0,
          delay: "10 seconds",
          backoff: "constant",
        });
        assert.equal(step.config.timeout, "1 minute");
      }
      await deliver(time);
      const runs = await localRequest(instances);
      assert.equal(
        runs.filter(({ id }: { id: string }) => id === firstId).length,
        1,
      );
      assert.equal(feed.calls.length, scanStart + 2);
      await readApi(200, omittedId);

      reply = { status: 429, retryAfter: "86400" };
      const failed = await check(await tick(), "http_error", 0);
      assert.equal(
        failed.status.scanStartedAt,
        first.output.status.scanStartedAt,
      );
      assert.equal(feed.calls.at(-1)?.query, "?cursor=2");
      await setAge("61 minutes");
      const waiting = await check(await tick(), "waiting", 0);
      assert.equal(waiting.status.recordsSeen, 2);
      assert.ok(Date.parse(waiting.status.expiresAt) < Date.now());
      assert.equal(feed.calls.length, scanStart + 3);
      assert.equal((await readApi(503)).code, "feed_expired");

      reply = [records[0], invalid, records[2]];
      const { id } = await localRequest(instances, {
        params: { resume: true },
      });
      const last = await check(id, "complete", 1);
      checkRedacted(JSON.stringify(last));
      const counts = { ...partialCounts, accepted: 2 };
      assert.deepEqual(last.counts, counts);
      assert.equal(last.status.refreshedAt, first.output.status.scanStartedAt);
      assert.equal(last.status.waitUntil, null);
      assert.equal(last.status.stopped, false);
      assert.equal(last.listingsRemoved, 1);
      assert.equal(last.recordsSeen, 1);
      assert.deepEqual(
        feed.calls.slice(scanStart).map(({ query }) => query),
        ["", "?cursor=1", "?cursor=2", "?cursor=2"],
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

  await t.test("database wait, saved stop and manual resume", async (t) => {
    await openSyncWorker(t, vars);
    const start = feed.calls.length;
    reply = { status: 429, retryAfter: "86400" };
    await check(await tick(), "http_error", 0);
    await check(await tick(), "waiting", 0);
    assert.equal(feed.calls.length, start + 1);
    await db.query(
      "UPDATE idx.feeds SET wait_until=statement_timestamp() WHERE id=$1",
      [feedId],
    );
    reply = page([]);
    await check(await tick(), "complete", 1);
    assert.equal(feed.calls.length, start + 2);

    const peer = await connectWriter(t);
    await savePartialPage(peer, "?cursor=refused");
    reply = { status: 401 };
    await check(await tick(), "continuation_rejected", 0);
    assert.equal(feed.calls.at(-1)?.query, "?cursor=refused");
    await check(await tick(), "http_error", 0);
    assert.match(decodeURIComponent(feed.calls.at(-1)!.query), /\$filter=/);
    await check(await tick(), "stopped", 0);
    assert.equal(feed.calls.length, start + 5);
    reply = { status: 503, retryAfter: "60" };
    await syncIncrementally(peer, {
      ...feedSettings,
      connector: feed.connector,
    });
    const stopped = await check(await tick(), "waiting", 0);
    assert.equal(stopped.holds.stopped, true);
    assert.ok(Date.parse(stopped.holds.wait.waitUntil) > Date.now());
    assert.ok(stopped.holds.wait.secondsLeft > 0);
    reply = records.map((record) => ({
      ...record,
      ModificationTimestamp: "2026-11-03T00:00:00.000002Z",
    }));
    const { id } = await localRequest(instances, { params: { resume: true } });
    await check(id, "page_limit", 2);
    assert.equal(feed.calls.length, start + 8);
    assert.equal((await readFeedState(db, feedId))!.status.waitUntil, null);
    const { rows } = await db.query(
      "SELECT code, next_step, retry_after_seconds FROM idx.feed_sync_outcomes WHERE feed_id=$1",
      [feedId],
    );
    assert.deepEqual(rows, [
      { code: "resumed", next_step: "retry", retry_after_seconds: null },
    ]);
    await check(await tick(), "complete", 1);
    assert.equal(feed.calls.length, start + 9);
    assert.equal(feed.calls.at(-1)?.query, "?cursor=2");

    const pid = (await peer.query("SELECT pg_backend_pid() AS pid")).rows[0]
      .pid;
    await db.query("BEGIN");
    let later: ReturnType<typeof saveFeedWait> | undefined;
    try {
      await db.query(
        "SELECT id FROM idx.feeds WHERE id = $1 FOR NO KEY UPDATE",
        [feedId],
      );
      reply = page([]);
      const resumed = await localRequest(instances, {
        params: { resume: true },
      });
      const waitFor = async (sql: string, key: string | number) => {
        for (let i = 0; i < 100; i++) {
          if ((await db.query(sql, [key])).rows[0].ready) return;
          await setTimeout(20);
        }
        assert.fail("Expected the competing writer to block");
      };
      await waitFor(
        `SELECT EXISTS (
        SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted
          AND objid = hashtext($1)::oid AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
      ) AS ready`,
        feedId,
      );
      later = saveFeedWait(peer, feedId, 3600);
      await waitFor("SELECT pg_blocking_pids($1) <> '{}' AS ready", pid);
      await db.query("ROLLBACK");
      await later;
      assert.equal((await finished(resumed.id)).status, "complete");
      await check(await tick(), "waiting", 0);
    } finally {
      await db.query("ROLLBACK");
      await later;
      await db.query("UPDATE idx.feeds SET wait_until = NULL WHERE id = $1", [
        feedId,
      ]);
    }
  });

  await t.test("manual resume reports a missing feed", async (t) => {
    await openSyncWorker(t, {
      ...vars,
      IDX_SYNC_PAGES_PER_RUN: "1000",
      IDX_SYNC_FEED_JSON: JSON.stringify({
        ...feedSettings,
        feedId: `missing_${suffix}`,
      }),
    });
    const start = feed.calls.length;
    const { id } = await localRequest(instances, { params: { resume: true } });
    const result = await finished(id);
    assert.equal(result.status, "complete");
    assert.deepEqual(result.output, {
      kind: null,
      status: null,
      holds: { known: true, stopped: false, wait: null },
      code: "missing_feed",
      nextStep: { kind: "stop" },
      pagesApplied: 0,
      counts: { accepted: 0, rejected: 0, rejectedByCode: {} },
    });
    assert.equal(feed.calls.length, start);
  });

  await t.test("the default run saves 1,000 pages and resumes", async (t) => {
    await openSyncWorker(t, {
      IDX_SYNC_FEED_JSON: feedJson,
      IDX_SYNC_FEED_TOKEN: feedToken,
    });
    const start = feed.calls.length;
    reply = async () => {
      const read = feed.calls.length - start;
      return page([], read === 1_001 ? undefined : `?cursor=default-${read}`);
    };
    const began = performance.now();
    const first = await finished(await tick(), 1_800);
    t.diagnostic(
      `1,000 page steps took ${Math.round(performance.now() - began)} ms`,
    );
    assert.equal(first.status, "complete");
    assert.equal(first.output.code, "page_limit");
    assert.equal(first.output.pagesApplied, 1_000);
    assert.equal(first.steps.length, 1_000);
    assert.equal(feed.calls.length, start + 1_000);
    await check(await tick(), "complete", 1);
    assert.equal(feed.calls.at(-1)?.query, "?cursor=default-1000");
  });

  await t.test(
    "a repeated first step can scan and a repeated last step keeps its save",
    async (t) => {
      const retryFeedId = `feed_worker_retry_${suffix}`;
      await seed(db, {
        feeds: [
          {
            ...fixture,
            id: retryFeedId,
            refreshedAt: "2000-01-01T00:00:00Z",
            expiresAt: "2000-01-01T01:00:00Z",
          },
        ],
        listings: [],
        sites: [],
      });
      const retryRecords = records.slice(0, 2);
      let provided: unknown[] = [];
      const retryFeed = await standIn(t, async (url) => {
        if (url.searchParams.has("$filter")) {
          await setAge("40 minutes", retryFeedId);
          return page([retryRecords[0]], "?cursor=poll");
        }
        if (url.searchParams.get("cursor") === "poll")
          return page([retryRecords[1]]);
        return provided;
      });
      await setTestAddress(db, retryFeedId, retryFeed.propertyUrl);
      await openSyncWorker(
        t,
        {
          ...vars,
          IDX_SYNC_FEED_JSON: JSON.stringify({
            ...feedSettings,
            feedId: retryFeedId,
            propertyUrl: retryFeed.propertyUrl,
          }),
        },
        true,
      );
      await check(await tick(), "empty_scan", 1);
      provided = [{ ...records[0], ListingKey: null }];
      await check(await tick(), "unreadable_keys", 1);
      const deferred = await check(await tick(), "not_due", 0);
      assert.equal(deferred.status.lastScanClean, false);
      assert.equal(deferred.status.completedMark, null);
      assert.equal(retryFeed.calls.length, 2);
      await db.query(
        "UPDATE idx.feed_scan_positions SET started_at=started_at - interval '8 minutes' WHERE feed_id=$1",
        [retryFeedId],
      );
      provided = retryRecords;
      const loaded = await check(await tick(), "complete", 2);
      const before = await readFeedCheckpoint(db, retryFeedId);
      const start = retryFeed.calls.length;
      const { id } = await localRequest(instances, {
        params: { resume: true },
      });
      const replayed = await check(id, "position_changed", 1);
      assert.equal(replayed.kind, "scan");
      assert.equal(
        replayed.status.scanNumber,
        String(Number(loaded.status.scanNumber) + 1),
      );
      assert.equal(replayed.status.scanInProgress, false);
      assert.equal(replayed.status.lastScanClean, true);
      assert.equal(replayed.status.recordsSeen, 2);
      const pending = await readFeedCheckpoint(db, retryFeedId);
      assert.equal(pending.version, before.version + 1n);
      assert.equal(new URL(pending.position.nextLink!).search, "?cursor=poll");

      const polled = await check(await tick(), "complete", 1);
      assert.equal(polled.kind, "incremental");
      assert.equal(polled.counts.accepted, 2);
      assert.match(
        decodeURIComponent(retryFeed.calls[start].query),
        /\$filter=/,
      );
      assert.deepEqual(
        retryFeed.calls.slice(start + 1).map(({ query }) => query),
        ["", "?cursor=1", "?cursor=poll"],
      );
      const saved = await readFeedCheckpoint(db, retryFeedId);
      assert.equal(saved.version, pending.version + 1n);
      assert.equal(saved.position.nextLink, null);
    },
  );

  await t.test(
    "a refused wait write fails the run without retrying",
    async (t) => {
      await openSyncWorker(t, vars);
      const start = feed.calls.length;
      reply = { status: 429, retryAfter: "60" };
      await db.query(
        "REVOKE UPDATE (wait_until) ON idx.feeds FROM idx_listing_writer",
      );
      try {
        const result = await finished(await tick());
        assert.equal(result.status, "errored");
        assert.equal(result.output, null);
        assert.equal(result.steps.length, 1);
        const [step] = result.steps;
        assert.equal(step.attempts.length, 1);
        assert.match(
          step.attempts[0].error.message,
          /Could not save the provider's wait/,
        );
        assert.equal(feed.calls.length, start + 1);
        checkRedacted(JSON.stringify(result));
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
      await openSyncWorker(t, vars);
      const peer = await connectWriter(t);
      const before = await readFeedState(db, feedId);
      assert.ok(before);
      const cursor = "?cursor=overlap";
      reply = async () => {
        // Keep the scheduled request open until the peer commits a page.
        await savePartialPage(peer, cursor);
        return { status: 401 };
      };
      await check(await tick(), "http_error", 0);
      const after = await readFeedState(db, feedId);
      assert.ok(after);
      assert.equal(after.checkpoint.version, before.checkpoint.version + 1n);
      assert.deepEqual(after.status.lastOutcome, before.status.lastOutcome);

      reply = page([]);
      await check(await tick(), "complete", 1);
      assert.equal(feed.calls.at(-1)?.query, cursor);
    },
  );

  await t.test(
    "a scheduled run ignores a stop on older progress",
    async (t) => {
      await openSyncWorker(t, { ...vars, IDX_SYNC_PAGES_PER_RUN: "1" });
      const peer = await connectWriter(t);
      reply = page([]);
      const { id } = await localRequest(instances, {
        params: { resume: true },
      });
      await check(id, "complete", 1);
      reply = { status: 401 };
      await check(await tick(), "http_error", 0);
      const cursor = "?cursor=after-stop";
      // Manual incremental sync can run even when the schedule is stopped.
      await savePartialPage(peer, cursor);
      assert.equal((await readFeedState(db, feedId))!.status.stopped, false);

      reply = page([]);
      await check(await tick(), "complete", 1);
      assert.equal(feed.calls.at(-1)?.query, cursor);

      reply = async () => {
        await saveFeedWait(peer, feedId, 120);
        return page([], "?cursor=waiting");
      };
      await check(await tick(), "waiting", 1);
      await db.query("UPDATE idx.feeds SET wait_until=NULL WHERE id=$1", [
        feedId,
      ]);
    },
  );

  await t.test(
    "the later deadline holds across overlapping progress in either order",
    async (t) => {
      await openSyncWorker(t, vars);
      const peer = await connectWriter(t);
      for (const [first, second] of [
        ["60", "86400"],
        ["86400", "60"],
      ]) {
        let firstEnd = "";
        reply = async () => {
          await savePartialPage(peer, `?cursor=delay-${first}`);
          reply = { status: 429, retryAfter: first };
          await syncIncrementally(peer, {
            ...feedSettings,
            connector: feed.connector,
          });
          firstEnd = (await readFeedState(db, feedId))!.status.waitUntil!;
          return { status: 503, retryAfter: second };
        };
        await check(await tick(), "http_error", 0);
        const count = feed.calls.length;
        const waiting = await check(await tick(), "waiting", 0);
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

  await t.test("scheduled and resumed runs refuse a stale URL", async (t) => {
    await openSyncWorker(t, {
      ...vars,
      IDX_SYNC_FEED_JSON: JSON.stringify({
        ...feedSettings,
        propertyUrl: `${feed.propertyUrl}?selection=other`,
      }),
    });
    const count = feed.calls.length;
    await saveFeedWait(db, feedId, 120);
    const before = await readFeedState(db, feedId);
    await check(await tick(), "address_changed", 0);
    const { id } = await localRequest(instances, { params: { resume: true } });
    await check(id, "address_changed", 0);
    assert.equal(feed.calls.length, count);
    const after = await readFeedState(db, feedId);
    assert.deepEqual(after?.status, before?.status);
    assert.deepEqual(after?.checkpoint, before?.checkpoint);
  });

  const invalidJson = "{synthetic-invalid-feed-settings";
  for (const [name, json, token, pages] of [
    ["invalid JSON", invalidJson, feedToken, "2"],
    ["missing token", feedJson, undefined, "2"],
    ["zero pages", feedJson, feedToken, "0"],
    ["too many pages", feedJson, feedToken, "1001"],
  ] as const) {
    await t.test(name, async (t) => {
      const count = feed.calls.length;
      const { worker } = await openSyncWorker(t, {
        IDX_SYNC_FEED_JSON: json,
        ...(token === undefined ? {} : { IDX_SYNC_FEED_TOKEN: token }),
        IDX_SYNC_PAGES_PER_RUN: pages,
      });
      const result = await finished(await tick());
      assert.equal(result.status, "errored");
      assert.equal(result.error.message, "Invalid sync settings");
      assert.equal(result.output, null);
      assert.equal(feed.calls.length, count);
      await worker.stop();
      checkRedacted(JSON.stringify(result) + worker.rawLogs(), invalidJson);
    });
  }
});
