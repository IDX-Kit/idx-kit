import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import pg from "pg";
import { FixtureConnector } from "@idx-kit/engine/src/connectors/fixture.ts";
import { prepareDatabase } from "@idx-kit/engine/src/runtime/sync-prepare.ts";
import { parseFeedSettings } from "@idx-kit/engine/src/runtime/sync-feed-settings.ts";
import { readConfig } from "../../scripts/check-worker-config.mjs";
import { fixtureDisclosures } from "../api/listing-page.ts";
import { registerSecret } from "../logs.ts";
import { feedToken, page, standIn } from "../sync/feed.ts";
import { feedPage } from "../sync/stand-in-records.ts";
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
  const { config } = await readConfig(configPath);
  assert.ok(typeof config.main === "string");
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
  return worker;
}

test(
  "local Cron Triggers and the writer binding run the same sync",
  { timeout: 60_000 },
  async (t) => {
    const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    t.after(() => db.end());
    const fixtures = await new FixtureConnector().read();
    const key = "12345678901234567890123456";
    const keep = "Synthetic scheduled companion";
    const price = "9234567890123456.12345678901234567890";
    const area = "1234.12345678901234567890";
    const row = {
      ...fixtures.listings[0].source,
      ListingKey: key,
      ModificationTimestamp: new Date(Date.now() - 20_000).toISOString(),
      ListPrice: "exact-price",
      LivingArea: "exact-area",
    };
    let reply: Parameters<typeof standIn>[1];
    const upstream = await standIn(t, (url, number) => reply(url, number));
    const feed = {
      feedId: "feed_sync_worker",
      propertyUrl: new URL(upstream.propertyUrl),
      changeField: "ModificationTimestamp",
      synthetic: true,
      disclosures: fixtureDisclosures(fixtures, fixtures.feeds[0].id),
    };
    await prepareDatabase(
      db,
      parseFeedSettings({ ...feed, propertyUrl: feed.propertyUrl.href }),
    );
    registerSecret(feedToken);
    const worker = await openSyncWorker(t, {
      IDX_SYNC_FEED_JSON: JSON.stringify(feed),
      IDX_SYNC_FEED_TOKEN: feedToken,
    });
    const reports = () =>
      worker
        .logs()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter((line) => line.operation === "listing.sync");
    async function check(code: string, outcome: string) {
      const index = reports().length;
      assert.equal(await tick(), outcome);
      for (let attempt = 0; attempt < 100; attempt++) {
        const report = reports()[index];
        if (report) {
          assert.equal(report.code, code);
          return report;
        }
        await setTimeout(20);
      }
      assert.fail("Missing scheduled run report");
    }
    const shown = async () =>
      (
        await db.query(
          `SELECT source_key FROM idx.source_mappings m JOIN idx.listings l ON l.id = m.listing_id
      WHERE m.feed_id = $1 AND l.entire_listing_display ORDER BY source_key`,
          [feed.feedId],
        )
      ).rows.map(({ source_key }) => source_key);

    reply = (url) => {
      const body = feedPage(url, [row, { ...row, ListingKey: keep }]);
      return {
        raw: JSON.stringify(body)
          .replace(JSON.stringify(key), key)
          .replaceAll('"exact-price"', price)
          .replaceAll('"exact-area"', area),
      };
    };
    assert.equal((await check("complete", "ok")).idsChecked, true);
    assert.deepEqual(await shown(), [key, keep]);
    const { rows } = await db.query(
      `SELECT l.price::text, l.property_details->>'LivingArea' AS area
       FROM idx.source_mappings m JOIN idx.listings l ON l.id = m.listing_id
       WHERE m.feed_id = $1 AND m.source_key = $2`,
      [feed.feedId, key],
    );
    assert.deepEqual(rows, [{ price, area }]);

    reply = () => ({ status: 503, retryAfter: "600", body: feedToken });
    assert.equal((await check("http_error", "exception")).httpStatus, 503);
    const calls = upstream.calls.length;
    await check("waiting", "ok");
    assert.equal(upstream.calls.length, calls);
    assert.deepEqual(await shown(), [key, keep]);

    await db.query("UPDATE idx.feeds SET wait_until = NULL WHERE id = $1", [
      feed.feedId,
    ]);
    await db.query(
      "UPDATE idx.feed_sync_positions SET ids_checked_at = now() - interval '13 hours' WHERE feed_id = $1",
      [feed.feedId],
    );
    reply = (url) =>
      url.searchParams.get("$select")
        ? feedPage(url, [{ ListingKey: keep }])
        : page([]);
    assert.equal((await check("complete", "ok")).removed, 1);
    assert.deepEqual(await shown(), [keep]);

    await db.query("UPDATE idx.feeds SET property_url = NULL WHERE id = $1", [
      feed.feedId,
    ]);
    const contacted = upstream.calls.length;
    await check("address_changed", "exception");
    assert.equal(upstream.calls.length, contacted);
    for (const value of [
      feedToken,
      feed.feedId,
      upstream.propertyUrl,
      process.env.LISTING_WRITER_DATABASE_URL!,
    ])
      assert.ok(
        !worker.rawLogs().includes(value),
        "Logs must omit configuration",
      );

    await worker.stop();
    const invalid = await openSyncWorker(t, {
      IDX_SYNC_FEED_JSON: JSON.stringify({
        ...feed,
        details: { hide: ["YearBuiltt"] },
      }),
    });
    assert.equal(await tick(), "exception");
    const message = 'Cannot hide detail "YearBuiltt". Use a default name.';
    for (let attempt = 0; attempt < 100; attempt++) {
      if (invalid.rawLogs().includes(message)) break;
      await setTimeout(20);
    }
    assert.ok(
      invalid.rawLogs().includes(message),
      "Missing detail refusal in logs",
    );
    assert.equal(upstream.calls.length, contacted);
  },
);
