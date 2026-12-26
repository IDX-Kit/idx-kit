import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import pg from "pg";
import { stringify } from "yaml";
import { FixtureConnector } from "@idx-kit/engine/src/connectors/fixture.ts";
import type { DetailSettings } from "@idx-kit/engine/src/domain/property-details.ts";
import { parseFeedSettings } from "@idx-kit/engine/src/runtime/sync-feed-settings.ts";
import { prepareDatabase } from "@idx-kit/engine/src/runtime/sync-prepare.ts";
import { runSync, syncFailure } from "@idx-kit/engine/src/sync/run.ts";
import { applyListingPage, fixtureDisclosures } from "../api/listing-page.ts";
import { captureLog, registerSecret } from "../logs.ts";
import { connectWriter, feedToken, page, standIn } from "./feed.ts";
import type { Reply } from "./feed.ts";
import { changeFilter, feedPage } from "./stand-in-records.ts";

test(
  "server sync resumes changes and verifies individual homes",
  { timeout: 60_000 },
  async (t) => {
    const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    t.after(() => db.end());
    let reply: Parameters<typeof standIn>[1];
    const filter = "StandardStatus ne 'Closed'";
    const changeField = "ChangeTime";
    const upstream = await standIn(t, (url, number) => reply(url, number), {
      changeField,
      filter,
    });
    const fixtures = await new FixtureConnector().read();
    const feed = {
      feedId: "feed_sync_example",
      propertyUrl: new URL(upstream.propertyUrl),
      changeField,
      pageSize: 37,
      synthetic: true,
      disclosures: fixtureDisclosures(fixtures, fixtures.feeds[0].id),
    };
    feed.propertyUrl.searchParams.set("$filter", filter);
    const directory = await mkdtemp(join(tmpdir(), "idx-sync-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const file = join(directory, "feed.yaml");
    const writeSettings = async (
      settings: typeof feed & { details?: DetailSettings } = feed,
    ) => {
      await writeFile(
        file,
        stringify({ ...settings, propertyUrl: settings.propertyUrl.href }),
      );
    };
    await writeSettings();
    const env = {
      ...process.env,
      IDX_SYNC_FEED_FILE: file,
      IDX_SYNC_FEED_TOKEN: feedToken,
      MIGRATION_DATABASE_URL: process.env.DATABASE_URL,
      IDX_SYNC_FEED_JSON: JSON.stringify(feed),
    };
    registerSecret(feedToken);

    const privateValues = new Set<string>();

    async function command(name: string, code: number, ...args: string[]) {
      const output = await promisify(execFile)(
        "npm",
        ["run", "--silent", name, ...args],
        {
          env,
        },
      ).then(
        ({ stdout, stderr }) => ({ stdout, stderr, code: 0 }),
        (error) => error,
      );
      const log = output.stdout + output.stderr;
      captureLog("sync-command", log);
      for (const value of [
        feedToken,
        upstream.propertyUrl,
        file,
        process.env.LISTING_WRITER_DATABASE_URL,
        ...privateValues,
      ])
        assert.ok(
          value && !log.includes(value),
          "Sync output must omit configuration",
        );
      assert.equal(output.code, code, log);
      return output.stdout;
    }

    await command("setup", 0);
    const writer = await connectWriter(t);
    const run = () => runSync(writer, feed, feedToken);
    const upstreamState = async () =>
      (
        await db.query(
          `SELECT f.refreshed_at, p.*, to_char(p.change_time AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS mark
    FROM idx.feeds f LEFT JOIN idx.feed_sync_positions p ON p.feed_id = f.id
    WHERE f.id = $1`,
          [feed.feedId],
        )
      ).rows[0];
    const read = async (key: string) =>
      (
        await db.query(
          `SELECT m.listing_id, m.source_revision, m.held_at, m.checked_at,
      l.id, l.address, l.price::text, l.display_blocks, l.page_blocks
    FROM idx.source_mappings m LEFT JOIN idx.listings l ON l.id = m.listing_id
    WHERE m.feed_id = $1 AND m.source_key = $2`,
          [feed.feedId, key],
        )
      ).rows[0];
    const due = () =>
      db.query(
        "UPDATE idx.feed_sync_positions SET ids_checked_at = now() - interval '6 hours 1 second' WHERE feed_id = $1",
        [feed.feedId],
      );
    const eligible = (...keys: string[]) =>
      db.query(
        "UPDATE idx.source_mappings SET checked_at = now() - interval '7 hours' WHERE feed_id = $1 AND source_key = ANY($2::text[])",
        [feed.feedId, keys],
      );
    const revision = new Date(Date.now() - 20_000)
      .toISOString()
      .replace(/Z$/, "789Z");
    const later = new Date(Date.parse(revision) + 1000).toISOString();
    const gone = "Synthetic owner's home";
    const held = "Synthetic held home";
    const withdrawn = "Synthetic withdrawn home";
    const bigKey = "12345678901234567890123456";
    const record = (key: string, timestamp = revision) => ({
      ...fixtures.listings[0].source,
      ListingKey: key,
      ChangeTime: timestamp,
    });
    const idPage = (url: URL, ...keys: string[]) =>
      feedPage(
        url,
        keys.map((ListingKey) => ({ ListingKey })),
        2,
      );
    const shownKeys = async () => {
      const { rows } = await db.query<{ source_key: string }>(
        `SELECT m.source_key FROM idx.source_mappings m
        JOIN idx.listings l ON l.id = m.listing_id WHERE m.feed_id = $1`,
        [feed.feedId],
      );
      return rows.map(({ source_key }) => source_key);
    };
    const selectable = (url: URL) =>
      url.searchParams.get("$select") === "ListingKey";
    const byKey = (url: URL) =>
      url.searchParams.get("$filter")?.includes("ListingKey eq");
    const queried = (time: string) => `(${filter}) and ChangeTime ge ${time}`;
    const after = (time: string, key: string) =>
      `(${filter}) and (ChangeTime gt ${time} or (ChangeTime eq ${time} and ListingKey gt '${key.replaceAll("'", "''")}'))`;
    const overlap = (time: string) =>
      new Date(Date.parse(time) - 600_000)
        .toISOString()
        .replace(/Z$/, time.slice(-4));
    const notStarted = (await upstreamState()).refreshed_at;

    await t.test(
      "empty initial pages do not advance the first load",
      async () => {
        const before = await upstreamState();
        for (const [last, code] of [
          [page([]), "empty_feed"],
          [{ status: 503 }, "http_error"],
        ] as const) {
          reply = () => last;
          assert.equal(JSON.parse(await command("sync", 1)).code, code);
          assert.deepEqual(await upstreamState(), before);
        }
      },
    );

    await t.test(
      "a failure or empty reply after a saved page preserves its change time",
      async () => {
        const time = revision;
        for (const [last, code, initialFilter, exit] of [
          [{ status: 503, body: feedToken }, "http_error", filter, 1],
          [page([]), "complete", queried(overlap(time)), 0],
        ] as const) {
          reply = (url) => {
            if (selectable(url)) return idPage(url, gone);
            if (url.searchParams.get("$filter") === after(time, gone))
              return last;
            assert.equal(url.searchParams.get("$filter"), initialFilter);
            assert.equal(
              url.searchParams.get("$orderby"),
              "ChangeTime asc,ListingKey asc",
            );
            return page([
              record(gone),
              record(""),
              record("Synthetic malformed time", "unreadable"),
              record(gone, "9999-01-01T00:00:00Z"),
            ]);
          };
          const report = JSON.parse(await command("sync", exit));
          assert.equal(report.code, code);
          assert.deepEqual(report.counts.rejectedByCode, {
            invalid_key: 1,
            invalid_revision: 1,
            future_revision: 1,
          });
          const partial = await upstreamState();
          assert.equal(partial.mark, time);
          if (exit) assert.deepEqual(partial.refreshed_at, notStarted);
          else assert.ok(partial.refreshed_at > notStarted);
          await command("sync:prepare", 0);
          assert.deepEqual(await upstreamState(), partial);
        }

        await due();
        reply = (url) => {
          if (selectable(url))
            return idPage(url, gone, held, withdrawn, bigKey);
          const records = feedPage(url, [
            record(gone),
            record(held),
            record(withdrawn),
            record(bigKey),
          ]);
          return {
            raw: JSON.stringify(records).replace(
              JSON.stringify(bigKey),
              bigKey,
            ),
          };
        };
        const sinceLastRun = upstream.calls.length;
        const complete = JSON.parse(await command("sync", 0));
        assert.equal(complete.code, "complete");
        assert.equal(complete.idsChecked, true);
        assert.equal(complete.lookups, 0);
        assert.equal((await upstreamState()).mark, time);
        assert.ok((await read(bigKey)).id);
        assert.ok(upstream.calls.every(({ authorized }) => authorized));
        const requests = upstream.calls
          .slice(sinceLastRun)
          .map(({ query }) => new URLSearchParams(query));
        assert.deepEqual(
          requests.map((q) => q.get("$top")),
          ["37", "37", "1000", "1000", "1000"],
        );
        assert.equal(requests[2].get("$filter"), filter);
        assert.equal(requests[2].get("$orderby"), "ListingKey asc");
        assert.equal(
          requests[3].get("$filter"),
          `(${filter}) and ListingKey gt 'Synthetic held home'`,
        );
        assert.ok(upstream.calls.every(({ prefer }) => prefer === undefined));
      },
    );

    await t.test(
      "polls overlap, apply notices, count bad inputs and keep withdrawals ahead of replays",
      async () => {
        await db.query(
          "UPDATE idx.feed_sync_positions SET ids_checked_at = now() - interval '5 hours 59 minutes' WHERE feed_id = $1",
          [feed.feedId],
        );
        const { mark, ids_checked_at: checked } = await upstreamState();
        feed.disclosures.approvedListingBlocks[0].text =
          "Updated synthetic notice";
        feed.disclosures.approvedFeedBlocks[0].text =
          "Updated synthetic feed notice";
        feed.disclosures.approvedPageBlocks =
          feed.disclosures.approvedListingBlocks;
        reply = (url) => {
          if (changeFilter(url).afterKey) return page([]);
          assert.equal(url.searchParams.get("$filter"), queried(overlap(mark)));
          return page([
            record(withdrawn),
            { ...record(withdrawn), InternetEntireListingDisplayYN: false },
            { ...record(held, "unreadable"), InternetAddressDisplayYN: false },
            record(gone, later),
          ]);
        };
        const report = await run();
        assert.equal(report.code, "complete");
        assert.equal(report.idPages, 0);
        assert.equal(report.counts.rejected, 1);
        assert.deepEqual((await upstreamState()).ids_checked_at, checked);
        assert.equal((await read(held)).id, null);
        assert.equal((await read(withdrawn)).id, null);
        assert.equal(
          (await read(bigKey)).display_blocks[0].text,
          "Updated synthetic notice",
        );
        const { rows } = await db.query(
          "SELECT display_blocks FROM idx.feeds WHERE id=$1",
          [feed.feedId],
        );
        assert.equal(
          rows[0].display_blocks[0].text,
          "Updated synthetic feed notice",
        );
        assert.equal(
          (await read(bigKey)).page_blocks[0].text,
          "Updated synthetic notice",
        );
        reply = (url) => feedPage(url, [record(held), record(withdrawn)]);
        await run();
        assert.equal((await read(held)).id, null);
        assert.equal((await read(withdrawn)).id, null);
      },
    );

    await t.test(
      "an empty retry after a refused request keeps an older update within reach",
      async () => {
        const before = await upstreamState();
        reply = () => ({ status: 503 });
        assert.equal((await run()).code, "http_error");
        assert.deepEqual(await upstreamState(), before);
        reply = () => page([]);
        assert.equal((await run()).code, "complete");
        const empty = await upstreamState();
        assert.ok(empty.refreshed_at > before.refreshed_at);
        assert.equal(empty.mark, before.mark);
        const older = new Date(Date.parse(later) - 500).toISOString();
        reply = (url) => {
          if (changeFilter(url).afterKey) return page([]);
          assert.equal(
            url.searchParams.get("$filter"),
            queried(overlap(before.mark)),
          );
          return feedPage(url, [
            { ...record(bigKey, older), ListPrice: 213000 },
          ]);
        };
        assert.equal((await run()).code, "complete");
        assert.equal((await read(bigKey)).price, "213000");
        assert.equal((await upstreamState()).mark, before.mark);
      },
    );

    await t.test(
      "empty, repeated and refused ID pages leave homes up",
      async () => {
        await due();
        const checked = (await upstreamState()).ids_checked_at;
        for (const [idReply, code] of [
          [page([]), "empty_ids"],
          [page([{}]), "invalid_id_cursor"],
          [page([{ ListingKey: bigKey }]), "invalid_id_cursor"],
          [page([{ ListingKey: bigKey }]), "http_error"],
        ] as const) {
          reply = (url) => {
            if (code === "http_error" && changeFilter(url).afterKey)
              return { status: 403 };
            return selectable(url) ? idReply : page([]);
          };
          const report = await run();
          assert.equal(report.code, code);
          assert.equal(report.lookups, 0);
          assert.ok((await read(gone)).id);
          assert.deepEqual((await upstreamState()).ids_checked_at, checked);
        }
        for (const [answer, code] of [
          [page([record(bigKey)]), "invalid_lookup"],
          [page([record(gone), record(gone)]), "invalid_lookup"],
          [{ status: 202, body: JSON.stringify(page([])) }, "http_error"],
          [{ status: 206, body: JSON.stringify(page([])) }, "http_error"],
          [
            { raw: '{"value":[],"error":{"message":"Synthetic failure"}}' },
            "invalid_page",
          ],
        ] as const) {
          await eligible(gone);
          reply = (url) =>
            byKey(url)
              ? answer
              : selectable(url)
                ? idPage(url, bigKey, held)
                : page([]);
          assert.equal((await run()).code, code);
          assert.ok((await read(gone)).id);
        }
        await eligible(gone);
        reply = (url) => {
          if (byKey(url))
            return { status: 429, retryAfter: "600", body: feedToken };
          return selectable(url) ? idPage(url, bigKey, held) : page([]);
        };
        const refused = JSON.parse(await command("sync", 1));
        assert.equal(refused.code, "http_error");
        assert.equal(refused.httpStatus, 429);
        const calls = upstream.calls.length;
        assert.equal(JSON.parse(await command("sync", 0)).code, "waiting");
        assert.equal(upstream.calls.length, calls);
        assert.ok((await read(gone)).id);
        await db.query("UPDATE idx.feeds SET wait_until = NULL WHERE id = $1", [
          feed.feedId,
        ]);
      },
    );

    await t.test(
      "a failed lookup waits while the next missing home is reached",
      async () => {
        const checked = (await read(gone)).checked_at;
        assert.ok(checked);
        reply = (url) => {
          if (byKey(url)) {
            assert.match(
              url.searchParams.get("$filter") ?? "",
              new RegExp(bigKey),
            );
            return page([record(bigKey)]);
          }
          return selectable(url) ? idPage(url, held) : page([]);
        };
        const report = await run();
        assert.equal(report.idsChecked, true);
        assert.equal(report.lookups, 1);
        assert.deepEqual((await read(gone)).checked_at, checked);
        assert.ok((await read(gone)).id);
        await due();
      },
    );

    await t.test(
      "a held home waits before a good reply can restore it",
      async () => {
        await eligible(gone);
        const lookedUp: string[] = [];
        const before = await read(held);
        reply = (url) => {
          const query = url.searchParams.get("$filter") ?? "";
          if (byKey(url)) {
            lookedUp.push(query);
            return query.includes("owner''s") ? page([]) : page([record(held)]);
          }
          if (!selectable(url)) return page([]);
          const ids = idPage(url, bigKey, held);
          if (!changeFilter(url).afterKey) ids.value.unshift({});
          return ids;
        };
        const fresh = await run();
        assert.equal(fresh.idsChecked, true);
        assert.equal(fresh.idsRejected, 1);
        assert.equal(fresh.removed, 1);
        assert.equal((await read(gone)).id, null);
        assert.equal((await read(held)).id, null);
        assert.deepEqual(lookedUp, [
          `(${filter}) and ListingKey eq 'Synthetic owner''s home'`,
        ]);

        await eligible(held);
        assert.equal((await run()).idPages, 0);
        assert.equal(lookedUp.length, 1);
        await due();
        const good = reply;
        reply = (url, number) => (byKey(url) ? page([]) : good(url, number));
        assert.equal((await run()).code, "invalid_lookup");
        assert.equal((await read(held)).id, null);

        await eligible(held);
        reply = good;
        assert.equal((await run()).idsChecked, true);
        assert.equal(lookedUp[1], `(${filter}) and ListingKey eq '${held}'`);
        assert.equal((await read(held)).id, before.listing_id);
        assert.equal((await read(held)).held_at, null);
      },
    );

    await t.test(
      "a matching lookup record is saved instead of taking down the missing home",
      async () => {
        await due();
        await eligible(held);
        const returned = { ...record(held, later), ListPrice: 214000 };
        reply = (url) => {
          if (byKey(url)) return page([returned]);
          return selectable(url) ? idPage(url, bigKey) : page([]);
        };
        const report = await run();
        assert.equal(report.idsChecked, true);
        assert.equal(report.lookups, 1);
        assert.equal(report.removed, 0);
        assert.equal((await read(held)).price, "214000");
      },
    );

    await t.test(
      "a later change read invalidates an older empty lookup",
      async () => {
        await due();
        await eligible(held);
        let release!: () => void;
        let called!: () => void;
        const lookup = new Promise<void>((resolve) => {
          called = resolve;
        });
        const blocked = new Promise<void>((resolve) => {
          release = resolve;
        });
        const peer = await connectWriter(t);
        reply = async (url) => {
          if (byKey(url)) {
            called();
            await blocked;
            return page([]);
          }
          return selectable(url) ? idPage(url, bigKey) : page([]);
        };
        const first = run();
        try {
          assert.equal(
            await Promise.race([
              lookup.then(() => "lookup"),
              first.then(({ code }) => code),
            ]),
            "lookup",
          );
          reply = (url) =>
            selectable(url)
              ? idPage(url, bigKey, held)
              : feedPage(url, [record(held, later)]);
          assert.equal((await runSync(peer, feed, feedToken)).code, "complete");
        } finally {
          release();
          assert.equal((await first).code, "position_changed");
        }
        assert.ok((await read(held)).id);
      },
    );

    await t.test(
      "an all-rejected run fails even when the change read hits the page limit",
      async () => {
        const checked = (await upstreamState()).ids_checked_at;
        let pages = 0;
        const time = new Date(Date.parse(later) + 1000).toISOString();
        reply = (url) => {
          const key = `Synthetic invalid price ${String(++pages).padStart(3, "0")}`;
          return feedPage(url, [
            { ...record(key, time), ListPrice: "unusable" },
          ]);
        };
        const partial = JSON.parse(await command("sync", 1));
        assert.equal(partial.code, "page_limit");
        assert.equal(partial.pagesApplied, 500);
        assert.equal(partial.counts.rejected, 500);
        assert.match(syncFailure(partial) ?? "", /in this run/);
        assert.equal(partial.idPages, 0);
        assert.deepEqual((await upstreamState()).ids_checked_at, checked);
        reply = (url) => feedPage(url, [record(bigKey)]);
        assert.equal((await run()).code, "complete");
      },
    );

    await t.test(
      "a time reversal within or across pages restores the saved time and fails",
      async () => {
        for (const acrossPages of [false, true]) {
          const before = await upstreamState();
          const latest = new Date(Date.parse(before.mark) + 1000)
            .toISOString()
            .replace(/Z$/, "000Z");
          const calls = upstream.calls.length;
          reply = (url) => {
            if (url.searchParams.get("$filter") === after(latest, bigKey))
              return page([record(bigKey, later)]);
            assert.equal(
              url.searchParams.get("$filter"),
              queried(overlap(before.mark)),
            );
            const rows = [record(bigKey, latest)];
            if (!acrossPages) rows.push(record(bigKey, later));
            return page(rows);
          };
          assert.equal(
            JSON.parse(await command("sync", 1)).code,
            "unordered_feed",
          );
          assert.equal(upstream.calls.length - calls, acrossPages ? 2 : 1);
          const state = await upstreamState();
          assert.equal(state.mark, before.mark);
          assert.deepEqual(state.refreshed_at, before.refreshed_at);
        }
      },
    );

    await t.test(
      "a supplier ignoring the key filter fails in two runs with newer changes",
      async () => {
        const key = "Synthetic repeated withdrawal";
        const rows: ReturnType<typeof record>[] = [];
        reply = (url) => {
          const { since, afterKey } = changeFilter(url);
          const request = new URL(url);
          if (since && afterKey)
            request.searchParams.set("$filter", queried(since));
          return feedPage(request, rows);
        };
        for (const offset of [1000, 2000]) {
          const before = await upstreamState();
          const time = new Date(Date.parse(before.mark) + offset)
            .toISOString()
            .replace(/Z$/, "000Z");
          rows.push({
            ...record(key, time),
            InternetEntireListingDisplayYN: false,
          });
          const report = JSON.parse(await command("sync", 1));
          assert.equal(report.code, "invalid_change_cursor");
          assert.equal(report.pagesApplied, 2);
          assert.equal(report.idPages, 0);
          const state = await upstreamState();
          assert.equal(state.mark, time);
          assert.deepEqual(state.refreshed_at, before.refreshed_at);
        }
      },
    );

    await t.test(
      "a full run of equal change times at the saved mark fails without progress",
      async () => {
        const before = await upstreamState();
        let pages = 0;
        reply = (url) => {
          const key = `Synthetic tied withdrawal ${String(++pages).padStart(3, "0")}`;
          return feedPage(url, [
            {
              ...record(key, before.mark),
              InternetEntireListingDisplayYN: false,
            },
          ]);
        };
        const stalled = JSON.parse(await command("sync", 1));
        assert.equal(stalled.code, "no_progress");
        assert.equal(stalled.pagesApplied, 500);
        const after = await upstreamState();
        assert.equal(after.mark, before.mark);
        assert.deepEqual(after.refreshed_at, before.refreshed_at);
        reply = (url) => feedPage(url, [record(bigKey, before.mark)]);
        assert.equal((await run()).code, "complete");
      },
    );

    await t.test(
      "matching replies use the normal privacy and withdrawal rules",
      async (t) => {
        const privateKey = "Synthetic private lookup";
        const bad = "Synthetic bad lookup";
        const removed = "Synthetic withdrawn lookup";
        const afterWithdrawal = revision.replace(/789Z$/, "790Z");
        const withdrawal = (key: string, time = revision) => ({
          ...record(key, time),
          InternetEntireListingDisplayYN: false,
        });
        const restriction = (key: string) => ({
          ...record(key, "unreadable"),
          InternetAddressDisplayYN: false,
        });
        reply = (url) =>
          feedPage(url, [record(privateKey), record(bad), withdrawal(removed)]);
        await run();
        await t.test(
          "a change page without a cursor is written without advancing the saved time",
          async () => {
            const before = await upstreamState();
            reply = () => page([restriction(removed), record("", later)]);
            const report = await run();
            assert.equal(report.code, "invalid_change_cursor");
            assert.equal(report.pagesApplied, 1);
            assert.ok((await read(removed)).held_at);
            const state = await upstreamState();
            assert.equal(state.mark, before.mark);
            assert.deepEqual(state.refreshed_at, before.refreshed_at);
          },
        );

        await eligible(removed);
        await due();
        reply = (url) => {
          const lookup = url.searchParams.get("$filter") ?? "";
          if (byKey(url)) {
            if (lookup.includes(privateKey))
              return page([restriction(privateKey)]);
            if (lookup.includes(bad))
              return page([{ ...record(bad, later), ListPrice: "unusable" }]);
            return page([record(removed)]);
          }
          return selectable(url)
            ? idPage(url, bigKey, held, removed)
            : page([]);
        };
        const first = await run();
        assert.equal(first.idsChecked, true);
        assert.equal(first.lookups, 3);
        assert.equal(first.lookupsRejected, 2);
        assert.equal((await read(privateKey)).id, null);
        assert.ok((await read(bad)).id);
        assert.equal((await read(removed)).id, null);

        await due();
        await eligible(privateKey, removed);
        reply = (url) => {
          if (byKey(url)) {
            const lookup = url.searchParams.get("$filter") ?? "";
            return page([
              lookup.includes(privateKey)
                ? withdrawal(privateKey)
                : record(removed, afterWithdrawal),
            ]);
          }
          return selectable(url)
            ? idPage(url, bigKey, held, privateKey, removed)
            : page([]);
        };
        assert.equal((await run()).idsChecked, true);
        const confirmedWithdrawal = await read(privateKey);
        assert.equal(confirmedWithdrawal.id, null);
        assert.equal(confirmedWithdrawal.held_at, null);
        assert.ok((await read(removed)).id);
        reply = (url) =>
          feedPage(url, [
            record(privateKey),
            withdrawal(bad, later),
            withdrawal(removed, later),
          ]);
        await run();
        assert.deepEqual(await read(privateKey), confirmedWithdrawal);
      },
    );

    await t.test(
      "transport faults leave the last complete read in place",
      async (t) => {
        const before = await upstreamState();
        const timeout = AbortSignal.timeout.bind(AbortSignal);
        for (const [answer, code] of [
          [
            { status: 302, location: `${upstream.propertyUrl}?redirect=1` },
            "http_error",
          ],
          [
            {
              send: (response) =>
                response.write('{"value":', () => response.destroy()),
            },
            "fetch_failed",
          ],
          [
            { send: (response) => response.write('{"value":') },
            "fetch_timeout",
          ],
        ] as const satisfies readonly [Reply, string][]) {
          const calls = upstream.calls.length;
          reply = () => answer;
          const shortened =
            code === "fetch_timeout" &&
            t.mock.method(AbortSignal, "timeout", () => timeout(150));
          try {
            assert.equal((await run()).code, code);
            assert.equal(upstream.calls.length, calls + 1);
            assert.deepEqual(await upstreamState(), before);
          } finally {
            if (shortened) shortened.mock.restore();
          }
        }
        await t.test(
          "cancels an oversized body before the request timeout",
          { timeout: 5000 },
          async () => {
            let cancelled!: () => void;
            const closed = new Promise<void>((resolve) => {
              cancelled = resolve;
            });
            reply = () => ({
              send(response) {
                response.on("close", cancelled);
                response.write(Buffer.alloc(8 * 1024 * 1024 + 1));
              },
            });
            assert.equal((await run()).code, "page_too_large");
            await closed;
            assert.deepEqual(await upstreamState(), before);
          },
        );
      },
    );

    await t.test(
      "lookups stop at 500 and leave the check due while a missing home remains",
      async () => {
        await due();
        const checked = (await upstreamState()).ids_checked_at;
        const size = 501;
        const key = (index: number) =>
          `Synthetic lookup budget ${String(index).padStart(3, "0")}`;
        const records = Array.from({ length: size }, (_, n) => record(key(n)));
        reply = (url) => {
          if (byKey(url)) {
            const match = /'(Synthetic lookup budget \d+)'$/.exec(
              url.searchParams.get("$filter") ?? "",
            );
            assert.ok(match);
            return page([record(match[1])]);
          }
          if (selectable(url)) return idPage(url, bigKey, held);
          return feedPage(url, records);
        };
        const limited = await run();
        assert.equal(limited.code, "lookup_limit");
        assert.equal(limited.lookups, 500);
        assert.equal(limited.removed, 0);
        assert.equal(limited.idsChecked, false);
        assert.deepEqual((await upstreamState()).ids_checked_at, checked);
        assert.ok((await read(key(500))).id);
        reply = (url) =>
          selectable(url) ? idPage(url, bigKey, held) : page([]);
        const next = await run();
        assert.equal(next.idsChecked, true);
        assert.equal(next.lookups, 1);
        assert.ok((await read(key(0))).id);
        assert.equal((await read(key(500))).id, null);
      },
    );

    await t.test(
      "a record dated after the run starts leaves a late privacy change within the next overlap",
      async () => {
        const now = Date.now();
        const time = (offset: number) =>
          new Date(now + offset).toISOString().replace(/Z$/, "000Z");
        const addressKey = "Synthetic late A";
        const boundaryKey = "Synthetic late C";
        const checkpoint = time(-1000);
        const laterKey = "Synthetic late E";
        const rows = [
          record(addressKey, time(-599_000)),
          record(boundaryKey, time(-598_000)),
          record("Synthetic late D", checkpoint),
          record(laterKey, time(10_000)),
        ];
        let published = false;
        reply = (url) => {
          if (changeFilter(url).afterKey === boundaryKey) {
            rows[0] = {
              ...record(addressKey, time(-598_000)),
              InternetAddressDisplayYN: false,
            };
            published = true;
            return feedPage(url, rows, 2);
          }
          return feedPage(url, rows, 1);
        };
        assert.equal((await run()).code, "complete");
        assert.ok(published);
        assert.ok((await read(laterKey)).id);
        assert.ok((await read(addressKey)).address);
        assert.equal((await upstreamState()).mark, checkpoint);

        reply = (url) => {
          if (!changeFilter(url).afterKey)
            assert.equal(
              url.searchParams.get("$filter"),
              queried(overlap(checkpoint)),
            );
          return feedPage(url, rows, 4);
        };
        assert.equal((await run()).code, "complete");
        assert.ok((await read(addressKey)).id);
        assert.equal((await read(addressKey)).address, null);
      },
    );

    await t.test(
      "moving a home cannot skip a tied home when keys and exact times guide the read",
      async () => {
        for (const blank of [false, true]) {
          const keys = ["A's", "B's", "C's"].map(
            (letter) =>
              `Synthetic ${blank ? "blank" : "precise"} ${letter} home`,
          );
          const { mark } = await upstreamState();
          const tie = new Date(Date.parse(mark) + 1000)
            .toISOString()
            .replace(/Z$/, blank ? "000Z" : "4567Z");
          const changed = new Date(Date.parse(tie) + 1000)
            .toISOString()
            .replace(/Z$/, "000Z");
          const rows = keys.map((key) => record(key, tie));
          const unusable = record("\u00a0", tie);
          if (blank) rows.push(unusable);
          let calls = 0;
          reply = (url) => {
            const result = feedPage(url, rows, 2);
            if (++calls === 2) {
              rows.shift();
              rows.push({
                ...record(keys[0], changed),
                ListPrice: 215000,
              });
            }
            if (result.value.includes(unusable))
              rows.splice(rows.indexOf(unusable), 1);
            return result;
          };
          const report = await run();
          assert.equal(report.code, "complete");
          assert.equal(report.counts.rejected, blank ? 1 : 0);
          assert.equal(calls, 4);
          for (const key of keys) assert.ok((await read(key)).id);
          assert.equal((await read(keys[0])).price, "215000");
        }
      },
    );

    await t.test(
      "standard Property records retain exact details and enforce withheld addresses",
      async (t) => {
        await db.query(
          "UPDATE idx.feed_sync_positions SET ids_checked_at = now() WHERE feed_id = $1",
          [feed.feedId],
        );
        const { mark } = await upstreamState();
        const latest = (seconds: number) =>
          new Date(Date.parse(mark) + seconds * 1000).toISOString();
        const first = latest(1);
        const second = latest(2);
        const street = "Synthetic Gossamer";
        const photoPath = "/photos/synthetic-gossamer.jpg";
        const agentNote = "Synthetic restricted agent note";
        const parcel = "SYNTHETIC-GOSSAMER-PARCEL";
        const room = "Synthetic address-bearing room";
        const price = "912345678901234567890.01234567890123456789";
        const area = "1234.56789012345678901200";
        const wideNumber = "987654321098765432109876543210";
        const withheldValues = [
          street,
          photoPath,
          agentNote,
          parcel,
          room,
          wideNumber,
        ];
        for (const value of [...withheldValues, price, area])
          privateValues.add(value);
        const photo = {
          MediaCategory: "Photo",
          Permission: ["Public"],
          Order: 2,
          ShortDescription: street,
          MediaURL: photoPath,
        };
        const details = {
          StandardStatus: "ActiveUnderContract",
          ChangeTime: first,
          StreetNumberNumeric: 48,
          StreetDirPrefix: "N",
          StreetName: street,
          StreetSuffix: "Lane",
          StreetDirSuffix: "W",
          UnitNumber: "7",
          UnparsedAddress: "48 Synthetic Gossamer Lane",
          City: "Example Springs",
          StateOrProvince: "NC",
          PostalCode: "00000",
          ListPrice: "exact-price",
          BathroomsTotalInteger: 2,
          LivingArea: "exact-area",
          LotSizeAcres: 0.25,
          YearBuilt: 1998,
          PropertyType: "Residential",
          InteriorFeatures: ["Pantry", "Built-in Features"],
          PublicRemarks: `A covered porch at ${street}.`,
          ParcelNumber: parcel,
          ListOfficeName: "Synthetic Example Brokerage",
          PrivateRemarks: agentNote,
          LocalGardenBedCount: "exact-local-number",
          LocalFlags: [false, 0],
          InternetAddressDisplayYN: true,
          InternetEntireListingDisplayYN: true,
        };
        const roomFields = { RoomDescription: room, RoomType: "Living Room" };
        const publicHouse = {
          OpenHouseType: "Public",
          OpenHouseDate: "2027-01-02",
        };
        const green = { GreenVerificationYear: 2019 };
        const power = { PowerProductionType: "Solar" };
        const unit = { UnitTypeBedsTotal: 2 };
        const source = {
          ...details,
          StreetNumber: " \t ",
          Rooms: [{ ...roomFields, Listing: { StreetName: street } }],
          OpenHouses: [
            { ...publicHouse, OpenHouseRemarks: street },
            { OpenHouseType: "Broker", OpenHouseDate: "2027-01-03" },
          ],
          GreenBuildingVerifications: [green],
          PowerProduction: [power],
          UnitTypes: [unit],
          ListOffice: { OfficeName: "Synthetic nested office" },
          HistoryTransactional: [{ PreviousValue: street }],
          LocalEmpty: [null, " ", {}],
          LocalNull: null,
          LocalBlank: " ",
          Cooling: { invalid: true },
          LocalMixed: ["Synthetic value", { StreetName: street }, null],
          Media: [
            photo,
            {
              ...photo,
              Order: 1,
              Permission: "IDX",
              MediaURL: "/photos/front.jpg",
              ShortDescription: "Front porch",
            },
            ...[
              "Agent Only",
              "AgentOnly",
              "Firm Only",
              "FirmOnly",
              "Office Only",
              "OfficeOnly",
              "Private",
            ].map((permission) => ({
              ...photo,
              Permission: ["IDX", permission],
              MediaURL: "/photos/restricted.jpg",
            })),
            { ...photo, Permission: undefined },
            { ...photo, MediaStatus: "Deleted" },
            { ...photo, MediaCategory: "Document" },
            { ...photo, MediaCategory: { toString: null } },
            { ...photo, MediaURL: "invalid", Order: "invalid" },
          ],
        };
        const asSent = (value: unknown) =>
          JSON.stringify(value)
            .replaceAll('"exact-price"', price)
            .replaceAll('"exact-area"', area)
            .replaceAll('"exact-local-number"', wideNumber);
        const write = async (...rows: Record<string, unknown>[]) => {
          reply = (url) => ({ raw: asSent(feedPage(url, rows)) });
          const output = JSON.parse(await command("sync", 0));
          assert.equal(output.code, "complete");
          assert.deepEqual(output.counts, {
            accepted: rows.length,
            rejected: 0,
            rejectedByCode: {},
          });
        };
        const live = (ListingKey: string) => ({ ...source, ListingKey });
        const hide = (ListingKey: string, ChangeTime = first) => ({
          ...live(ListingKey),
          ChangeTime,
          InternetAddressDisplayYN: false,
        });
        const stored = async (key: string) => {
          const {
            rows: [row],
          } = await db.query(
            `SELECT l.price::text, l.address, l.status, l.images, l.property_details::text,
               l.searchable_details,
               row_to_json(l)::text || row_to_json(m)::text || row_to_json(f)::text AS stored
             FROM idx.source_mappings m
             JOIN idx.feeds f ON f.id = m.feed_id
             JOIN idx.listings l ON l.id = m.listing_id
             WHERE m.feed_id = $1 AND m.source_key = $2`,
            [feed.feedId, key],
          );
          return row;
        };
        const assertHidden = async (key: string) => {
          const row = await stored(key);
          assert.ok(row);
          assert.equal(row.address, null);
          assert.deepEqual(row.images, []);
          const hidden = JSON.parse(row.property_details);
          assert.equal(hidden.BathroomsTotalInteger, 2);
          assert.equal(hidden.PropertyType, "Residential");
          assert.equal(row.searchable_details.BathroomsTotalInteger, 2);
          for (const value of withheldValues)
            assert.ok(
              !row.stored.includes(value),
              "Stored rows must omit withheld values",
            );
        };

        const newKey = "Synthetic detail withheld first";
        const editedKey = "Synthetic detail withheld later";
        const tieKey = "Synthetic detail withheld on tie";
        const pageTie = "Synthetic detail withheld on same page";
        await write(
          hide(newKey),
          live(editedKey),
          live(tieKey),
          live(pageTie),
          hide(pageTie),
        );
        await assertHidden(newKey);
        await assertHidden(pageTie);
        const record = await stored(editedKey);
        assert.equal(
          record.searchable_details.PublicRemarks,
          details.PublicRemarks,
        );
        assert.equal(record.searchable_details.PrivateRemarks, undefined);
        assert.equal(record.price, price);
        assert.equal(record.status, "active under contract");
        assert.deepEqual(record.address, {
          line1: "48 N Synthetic Gossamer Lane W 7",
          city: "Example Springs",
          region: "NC",
          postalCode: "00000",
          country: "US",
        });
        assert.deepEqual(record.images, [
          { url: "/photos/front.jpg", alt: "Front porch" },
          { url: photoPath, alt: street },
        ]);
        const expected = asSent({
          ...details,
          Rooms: [roomFields],
          OpenHouses: [publicHouse],
          GreenBuildingVerifications: [green],
          PowerProduction: [power],
          UnitTypes: [unit],
          LocalMixed: ["Synthetic value"],
          ListingKey: editedKey,
        });
        assert.deepEqual(
          JSON.parse(record.property_details),
          JSON.parse(expected),
        );
        for (const number of [price, area, wideNumber])
          assert.ok(record.property_details.includes(number));

        await write(hide(editedKey, second), hide(tieKey));
        await assertHidden(editedKey);
        await assertHidden(tieKey);
        await write(live(newKey), live(editedKey), live(tieKey), live(pageTie));
        for (const key of [newKey, editedKey, tieKey, pageTie])
          await assertHidden(key);
        await write({
          ...live(editedKey),
          ChangeTime: latest(3),
          StandardStatus: "Closed",
        });
        assert.equal(await stored(editedKey), undefined);

        await t.test(
          "held homes store only their revision until a lookup restores them",
          async () => {
            const keys = ["Synthetic held detail A", "Synthetic held detail B"];
            const initial = latest(4);
            const newer = latest(5);
            const [firstPublic, secondPublic] = keys.map((key) => ({
              ...live(key),
              ChangeTime: initial,
            }));
            const restrict = (key: string) => hide(key, "unreadable");
            const checkHeld = async (time: string) => {
              const { rows } = await db.query<{ listing: string }>(
                "SELECT row_to_json(l)::text AS listing FROM idx.listings l",
              );
              for (const { listing } of rows) {
                for (const value of withheldValues)
                  assert.ok(
                    !listing.includes(value),
                    "Stored rows must omit held details",
                  );
              }
              for (const key of keys) {
                const row = await read(key);
                assert.ok(row.held_at);
                assert.equal(row.id, null);
                assert.deepEqual(row.source_revision, new Date(time));
              }
            };

            reply = (url) => ({
              raw: asSent(
                changeFilter(url).afterKey
                  ? page([])
                  : page([
                      firstPublic,
                      restrict(keys[0]),
                      restrict(keys[1]),
                      secondPublic,
                    ]),
              ),
            });
            const heldPage = await run();
            assert.equal(heldPage.code, "complete");
            assert.equal(heldPage.counts.rejectedByCode.invalid_revision, 2);
            await checkHeld(initial);
            await write(
              ...keys.map((key) => ({ ...live(key), ChangeTime: newer })),
            );
            await checkHeld(newer);

            await due();
            await eligible(...keys);
            const ids = [...(await shownKeys()), ...keys];
            reply = (url) => {
              if (selectable(url)) return idPage(url, ...ids);
              if (!byKey(url)) return page([]);
              const query = url.searchParams.get("$filter");
              const key = keys.find((key) => query?.endsWith(`'${key}'`));
              assert.ok(key);
              return {
                raw: asSent(page([{ ...live(key), ChangeTime: newer }])),
              };
            };
            const restored = await run();
            assert.equal(restored.idsChecked, true);
            assert.equal(restored.lookups, 2);
            for (const key of keys) {
              assert.equal((await read(key)).held_at, null);
              const row = await stored(key);
              assert.deepEqual(row.address, record.address);
              assert.deepEqual(row.images, record.images);
              assert.equal(row.price, price);
              assert.deepEqual(JSON.parse(row.property_details), {
                ...JSON.parse(expected),
                ListingKey: key,
                ChangeTime: newer,
              });
            }
          },
        );

        await t.test(
          "a change-feed withdrawal leaves privacy holds in place across pages",
          async () => {
            const withdrawnAt = latest(6);
            const publicAt = latest(7);
            for (const split of [false, true]) {
              const key = `Synthetic withdrawal ${split ? "split" : "same"}`;
              const publicCopy = { ...live(key), ChangeTime: publicAt };
              const withdrawal = {
                ...live(key),
                ChangeTime: withdrawnAt,
                InternetEntireListingDisplayYN: false,
              };
              const firstPage = [withdrawal, hide(key, "unreadable")];
              if (!split) firstPage.push(publicCopy);
              const checkHeld = async (time: string) => {
                const row = await read(key);
                assert.ok(row.held_at);
                assert.equal(row.id, null);
                assert.deepEqual(row.source_revision, new Date(time));
                return row;
              };
              reply = async (url) => {
                const { since, afterKey } = changeFilter(url);
                if (!afterKey) return { raw: asSent(page(firstPage)) };
                if (split && since === withdrawnAt) {
                  await checkHeld(withdrawnAt);
                  return { raw: asSent(page([publicCopy])) };
                }
                return page([]);
              };
              const report = await run();
              assert.equal(report.code, "complete");
              assert.equal(report.pagesApplied, split ? 2 : 1);
              assert.equal(report.counts.rejectedByCode.invalid_revision, 1);
              const held = await checkHeld(publicAt);
              const replay = { ...publicCopy, ChangeTime: withdrawnAt };
              await write(replay, withdrawal);
              assert.deepEqual(await read(key), held);
            }
          },
        );
      },
    );

    await t.test(
      "setup and scheduled updates change which details a saved home shows",
      async () => {
        const { id } = await read(bigKey);
        const {
          rows: [current],
        } = await db.query<{ applied_disclosures: typeof feed.disclosures }>(
          "SELECT applied_disclosures FROM idx.feeds WHERE id=$1",
          [feed.feedId],
        );
        const settings = { ...feed, disclosures: current.applied_disclosures };
        const published = () =>
          db.query(
            `SELECT json_object_agg(name, value) AS details
           FROM idx.public_listing_details WHERE listing_id=$1
           AND name IN ('LocalGardenBedCount', 'YearBuilt', 'BathroomsTotalInteger')`,
            [id],
          );
        const searchable = async (listingId = id) =>
          (
            await db.query(
              "SELECT searchable_details FROM idx.listings WHERE id=$1",
              [listingId],
            )
          ).rows[0].searchable_details;
        const catalog = async () =>
          (
            await db.query(
              "SELECT search_detail_catalog FROM idx.feeds WHERE id=$1",
              [feed.feedId],
            )
          ).rows[0].search_detail_catalog;
        const { mark } = await upstreamState();
        const arriving = {
          ...record("Synthetic home with a new detail", mark),
          BathroomsTotalInteger: 3,
          LocalPatioFinish: "Brick",
        };
        reply = async (url) => {
          assert.equal((await catalog()).BathroomsTotalInteger, undefined);
          return feedPage(url, [arriving]);
        };
        await writeSettings({
          ...settings,
          details: {
            show: ["LocalGardenBedCount", "LocalPatioFinish"],
            hide: ["BathroomsTotalInteger"],
          },
        });
        assert.equal(JSON.parse(await command("sync", 0)).code, "complete");
        assert.deepEqual((await published()).rows, [
          { details: { LocalGardenBedCount: 3, YearBuilt: 1984 } },
        ]);
        assert.equal((await searchable()).LocalGardenBedCount, 3);
        assert.equal((await searchable()).BathroomsTotalInteger, undefined);
        const { id: arrivingId } = await read(arriving.ListingKey);
        assert.ok(arrivingId);
        const arrivingDetails = await searchable(arrivingId);
        assert.equal(arrivingDetails.LocalPatioFinish, "Brick");
        assert.equal(arrivingDetails.BathroomsTotalInteger, undefined);
        assert.equal((await catalog()).LocalPatioFinish, undefined);

        const shown = await shownKeys();
        await due();
        reply = (url) => (selectable(url) ? idPage(url, ...shown) : page([]));
        assert.equal(JSON.parse(await command("sync", 0)).idsChecked, true);
        assert.equal((await catalog()).LocalPatioFinish, "text");

        const calls = upstream.calls.length;
        await writeSettings(settings);
        await command("setup", 0);
        assert.equal(upstream.calls.length, calls);
        assert.equal((await searchable()).BathroomsTotalInteger, 1);
        assert.equal((await searchable(arrivingId)).BathroomsTotalInteger, 3);
      },
    );

    await t.test("the scheduled command names a refused detail", async () => {
      await writeSettings({ ...feed, details: { hide: ["YearBuiltt"] } });
      const calls = upstream.calls.length;
      await assert.rejects(
        promisify(execFile)("npm", ["run", "--silent", "sync"], { env }),
        {
          code: 1,
          stderr: 'Cannot hide detail "YearBuiltt". Use a default name.\n',
        },
      );
      assert.equal(upstream.calls.length, calls);
    });

    await t.test(
      "only the approved feed address can be contacted",
      async () => {
        const calls = upstream.calls.length;
        await writeSettings({
          ...feed,
          propertyUrl: new URL("https://feed.example.test/Property"),
        });
        assert.equal(
          JSON.parse(await command("sync", 1)).code,
          "address_changed",
        );
        assert.equal(
          (
            await runSync(
              writer,
              { ...feed, feedId: "feed_missing_example" },
              feedToken,
            )
          ).code,
          "missing_feed",
        );
        assert.equal(upstream.calls.length, calls);
        await command("sync", 1, "--", "scan");
      },
    );

    await t.test(
      "a newly approved address refreshes notices even when the supplier is down or asks to wait",
      async () => {
        const propertyUrl = new URL(feed.propertyUrl);
        propertyUrl.searchParams.set("edition", "replacement");
        const settings = { ...feed, propertyUrl };
        feed.disclosures.approvedListingBlocks[0].text =
          "Replacement synthetic notice";
        await writeSettings(settings);
        await command("setup", 0);
        reply = (url) => {
          assert.equal(url.searchParams.get("edition"), "replacement");
          return { status: 503, retryAfter: "600" };
        };
        assert.equal(JSON.parse(await command("sync", 1)).code, "http_error");
        assert.equal(
          (await read(bigKey)).display_blocks[0].text,
          "Replacement synthetic notice",
        );

        const calls = upstream.calls.length;
        feed.disclosures.approvedListingBlocks[0].text =
          "New synthetic notice during wait";
        await writeSettings(settings);
        assert.equal(JSON.parse(await command("sync", 0)).code, "waiting");
        assert.equal(upstream.calls.length, calls);
        assert.equal(
          (await read(bigKey)).display_blocks[0].text,
          "New synthetic notice during wait",
        );
      },
    );
  },
);

test("price and status history is private and opt-in per feed", async (t) => {
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  t.after(() => db.end());
  const fixtures = await new FixtureConnector().read();
  const sourceKey = "Synthetic history home";
  const time = (second: number) => `2025-01-01T12:00:0${second}.000001Z`;
  const initial = {
    ListingKey: sourceKey,
    ModificationTimestamp: time(1),
    InternetAddressDisplayYN: true,
    InternetEntireListingDisplayYN: true,
    StandardStatus: "Active",
    ListPrice: 310000,
  };
  let records: Record<string, unknown>[] = [initial];
  const upstream = await standIn(t, (url) => feedPage(url, records));
  const feed = parseFeedSettings({
    feedId: "feed_history_example",
    propertyUrl: upstream.propertyUrl,
    synthetic: true,
    disclosures: fixtureDisclosures(fixtures, fixtures.feeds[0].id),
  });
  await prepareDatabase(db, feed);
  const writer = await connectWriter(t);
  const sync = async (...rows: Record<string, unknown>[]) => {
    records = rows;
    const report = await runSync(writer, feed, feedToken);
    assert.equal(report.code, "complete");
    assert.equal(report.counts.accepted, rows.length);
  };
  const history = async (key = sourceKey) => {
    const { rows } = await writer.query(
      `SELECT to_char(h.source_updated_at AT TIME ZONE 'UTC',
         'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS time, price, currency, status
       FROM idx.listing_history h JOIN idx.source_mappings m USING (listing_id)
       WHERE m.feed_id = $1 AND m.source_key = $2 ORDER BY h.source_updated_at`,
      [feed.feedId, key],
    );
    return rows;
  };
  await sync({ ...initial, ModificationTimestamp: time(0) });
  assert.deepEqual(await history(), []);
  await prepareDatabase(db, { ...feed, keepListingHistory: true });
  const newKey = "Synthetic new home";
  await sync(initial, { ...initial, ListingKey: newKey });
  await sync(initial);
  const reduced = {
    ...initial,
    ModificationTimestamp: time(2),
    ListPrice: 300000,
  };
  const pending = {
    ...reduced,
    ModificationTimestamp: time(3),
    StandardStatus: "Pending",
  };
  await sync(initial, reduced, pending);
  const current = async (key = sourceKey) => {
    const { rows } = await writer.query(
      `SELECT price, status FROM idx.listings l
       JOIN idx.source_mappings m ON m.listing_id = l.id
       WHERE m.feed_id = $1 AND m.source_key = $2`,
      [feed.feedId, key],
    );
    return rows[0];
  };
  assert.deepEqual(await current(), { price: "300000", status: "pending" });
  await sync({
    ...pending,
    ModificationTimestamp: time(4),
    Media: fixtures.listings[0].source.Media,
  });
  await sync({ ...reduced, ListPrice: 290000 });
  const expected = [
    { time: time(1), price: "310000", currency: "USD", status: "active" },
    { time: time(2), price: "300000", currency: "USD", status: "active" },
    { time: time(3), price: "300000", currency: "USD", status: "pending" },
  ];
  assert.deepEqual(await history(), expected);
  assert.deepEqual(await history(newKey), [expected[0]]);

  const runtime = new pg.Client({
    connectionString: process.env.RUNTIME_DATABASE_URL,
  });
  await runtime.connect();
  t.after(() => runtime.end());
  await assert.rejects(runtime.query("SELECT * FROM idx.listing_history"), {
    code: "42501",
  });

  await sync({
    ...pending,
    ModificationTimestamp: time(5),
    ListPrice: undefined,
  });
  assert.deepEqual(await history(), [
    ...expected,
    { time: time(5), price: null, currency: null, status: "pending" },
  ]);

  await sync({ ...initial, ModificationTimestamp: time(6) });
  await sync(
    { ...initial, ModificationTimestamp: time(7), StandardStatus: "Withdrawn" },
    { ...initial, ModificationTimestamp: time(8) },
  );
  assert.deepEqual(await history(), [{ ...expected[0], time: time(8) }]);

  // A direct correction can restrict facts without clearing the source columns.
  const restrict = (key: string) =>
    writer.query(
      `UPDATE idx.listings l SET withheld_fields = ARRAY['price', 'status']
       FROM idx.source_mappings m
       WHERE l.id = m.listing_id AND m.feed_id = $1 AND m.source_key = $2`,
      [feed.feedId, key],
    );
  await restrict(sourceKey);
  assert.deepEqual(await current(), { price: "310000", status: "active" });
  const restricted = {
    time: time(8),
    price: null,
    currency: null,
    status: null,
  };
  assert.deepEqual(await history(), [restricted]);
  await prepareDatabase(db, feed);
  await restrict(newKey);
  assert.deepEqual(await history(newKey), [{ ...restricted, time: time(1) }]);
  const home = { ...initial, ListingKey: newKey };
  await sync(
    { ...home, ModificationTimestamp: time(7), StandardStatus: "Withdrawn" },
    { ...home, ModificationTimestamp: time(8) },
  );
  assert.deepEqual(await current(newKey), {
    price: "310000",
    status: "active",
  });
  assert.deepEqual(await history(newKey), []);
  await restrict(newKey);
  assert.deepEqual(await history(newKey), []);
  await sync({ ...initial, ModificationTimestamp: time(9) });
  assert.deepEqual(await history(), [restricted]);
  await applyListingPage(writer, feed.feedId, [
    { kind: "deleted", sourceKey, revision: "unreadable" },
  ]);
  assert.deepEqual(await history(), []);
});
