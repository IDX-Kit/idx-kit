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

async function finished(id: string) {
  for (let attempt = 0; attempt < 200; attempt++) {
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
  interruptAfterCommit = false,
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
  if (interruptAfterCommit) {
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
          const output = await apply();
          if (output?.code === "waiting" && output.pagesApplied === 1) {
            throw new Error("Synthetic interruption after page commit");
          }
          return output;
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

test("scheduled listing sync on Workers", { timeout: 90_000 }, async (t) => {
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

  await t.test(
    "three pages across two schedules with duplicate delivery",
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
      const readApi = async (status: number) => {
        const response = await fetch(`http://127.0.0.1:8787${path}`, {
          headers: { Authorization: `Bearer ${secret}` },
        });
        const body = await response.json();
        assert.equal(response.status, status);
        validateResponse(path, response, body);
        return body;
      };
      const listingIds = async () => {
        const { rows } = await db.query<{ listing_id: string }>(
          `SELECT m.listing_id FROM idx.source_mappings m
          JOIN idx.listings l ON l.id = m.listing_id
          WHERE m.feed_id=$1 ORDER BY m.listing_id`,
          [feedId],
        );
        return rows.map(({ listing_id }) => listing_id);
      };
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
      assert.deepEqual(first.output, {
        holds: { known: true, stopped: false, wait: null },
        code: "page_limit",
        nextStep: { kind: "retry" },
        pagesApplied: 2,
        counts: partialCounts,
      });
      assert.equal(first.steps.length, 2);
      for (const [index, step] of first.steps.entries()) {
        assert.deepEqual(step.output, {
          code: "page_limit",
          nextStep: { kind: "retry" },
          counts: index === 0 ? firstCounts : partialCounts,
          ...(index === 1 && {
            holds: { known: true, stopped: false, wait: null },
          }),
        });
        assert.deepEqual(step.config.retries, {
          limit: 1,
          delay: "10 seconds",
          backoff: "constant",
        });
        assert.equal(step.config.timeout, "1 minute");
      }
      await deliver(time);
      const runs = await localRequest(instances);
      assert.deepEqual(
        runs.map(({ id }: { id: string }) => id),
        [firstId],
      );
      assert.equal(feed.calls.length, 2);
      assert.equal((await listingIds()).length, 1);
      assert.equal((await readApi(503)).code, "feed_expired");

      const last = await finished(await tick());
      checkRedacted(JSON.stringify(last));
      assert.equal(last.status, "complete");
      const counts = { ...partialCounts, accepted: 2 };
      assert.deepEqual(last.output, {
        holds: { known: true, stopped: false, wait: null },
        code: "complete",
        nextStep: { kind: "none" },
        pagesApplied: 1,
        counts,
      });
      assert.deepEqual(last.steps[0].output.counts, counts);
      assert.deepEqual(
        feed.calls.map(({ query }) => query),
        ["", "?cursor=1", "?cursor=2"],
      );
      assert.ok(feed.calls.every(({ authorized }) => authorized));
      assert.deepEqual(feed.preferences, Array(3).fill("odata.maxpagesize=1"));
      assert.equal((await listingIds()).length, 2);
      assert.equal((await readApi(503)).code, "feed_expired");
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
    const stopped = await check(await tick(), "stopped", 0);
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
      holds: { known: true, stopped: false, wait: null },
      code: "missing_feed",
      nextStep: { kind: "stop" },
      pagesApplied: 0,
      counts: { accepted: 0, rejected: 0, rejectedByCode: {} },
    });
    assert.equal(feed.calls.length, start);
  });

  await t.test("a retry keeps a wait saved after resume", async (t) => {
    const retryFeedId = `feed_worker_retry_${suffix}`;
    await seed(db, {
      feeds: [{ ...fixture, id: retryFeedId }],
      listings: [],
      sites: [],
    });
    const retryRecords = records.slice(0, 2);
    const retryFeed = await standIn(t, async (_url, n) => {
      if (n === 1) {
        await db.query(
          "UPDATE idx.feeds SET wait_until=statement_timestamp() + interval '1 hour' WHERE id=$1",
          [retryFeedId],
        );
      }
      return retryRecords;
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
        IDX_SYNC_PAGES_PER_RUN: "1",
      },
      true,
    );
    const { id } = await localRequest(instances, { params: { resume: true } });
    const result = await finished(id);
    assert.equal(result.status, "complete");
    const { attempts } = result.steps[1];
    assert.equal(attempts.length, 2);
    assert.match(
      attempts[0].error.message,
      /Synthetic interruption after page commit/,
    );
    assert.equal(result.output.code, "waiting");
    assert.equal(retryFeed.calls.length, 1);
    await db.query("UPDATE idx.feeds SET wait_until=NULL WHERE id=$1", [
      retryFeedId,
    ]);
    const recovered = await check(await tick(), "complete", 1);
    assert.deepEqual(recovered.counts, {
      accepted: 2,
      rejected: 0,
      rejectedByCode: {},
    });
    assert.deepEqual(
      retryFeed.calls.map(({ query }) => query),
      ["", "?cursor=1"],
    );
    const saved = await readFeedCheckpoint(db, retryFeedId);
    assert.equal(saved.version, 2n);
    assert.equal(
      saved.position.completedMark,
      retryRecords[1].ModificationTimestamp,
    );
    assert.equal(saved.position.nextLink, null);
    const { rows } = await db.query<{ source_key: string }>(
      `SELECT m.source_key FROM idx.source_mappings m
      JOIN idx.listings l ON l.id = m.listing_id
      WHERE m.feed_id=$1 ORDER BY m.source_key`,
      [retryFeedId],
    );
    assert.deepEqual(
      rows.map(({ source_key }) => source_key),
      retryRecords.map(({ ListingKey }) => ListingKey),
    );
  });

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
    ["too many pages", feedJson, feedToken, "21"],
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
