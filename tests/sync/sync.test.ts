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
import { runSync, syncFailure } from "@idx-kit/engine/src/sync/run.ts";
import { fixtureDisclosures } from "../api/listing-page.ts";
import { captureLog, registerSecret } from "../logs.ts";
import { connectWriter, feedToken, page, standIn } from "./feed.ts";
import type { Reply } from "./feed.ts";
import { changeFilter } from "./stand-in-records.ts";

test(
  "server sync resumes changes and verifies individual homes",
  { timeout: 60_000 },
  async (t) => {
    const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    t.after(() => db.end());
    let reply: Parameters<typeof standIn>[1];
    const upstream = await standIn(t, (url, number) => reply(url, number));
    const fixtures = await new FixtureConnector().read();
    const filter = "StandardStatus ne 'Closed'";
    const feed = {
      feedId: "feed_sync_example",
      propertyUrl: new URL(upstream.propertyUrl),
      changeField: "ChangeTime",
      synthetic: true,
      disclosures: fixtureDisclosures(fixtures, fixtures.feeds[0].id),
    };
    feed.propertyUrl.searchParams.set("$filter", filter);
    const directory = await mkdtemp(join(tmpdir(), "idx-sync-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const file = join(directory, "feed.yaml");
    const writeSettings = async (settings = feed) => {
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
          `SELECT m.listing_id, m.held_at, m.checked_at, l.id, l.address, l.price::text, l.display_blocks, l.page_blocks
    FROM idx.source_mappings m LEFT JOIN idx.listings l ON l.id = m.listing_id
    WHERE m.feed_id = $1 AND m.source_key = $2`,
          [feed.feedId, key],
        )
      ).rows[0];
    const due = () =>
      db.query(
        "UPDATE idx.feed_sync_positions SET ids_checked_at = now() - interval '12 hours 1 second' WHERE feed_id = $1",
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
    const idPage = (...keys: string[]) =>
      page(keys.map((ListingKey) => ({ ListingKey })));
    const selectable = (url: URL) =>
      url.searchParams.get("$select") === "ListingKey";
    const byKey = (url: URL) =>
      url.searchParams.get("$filter")?.includes("ListingKey eq");
    const queried = (time: string) => `(${filter}) and ChangeTime ge ${time}`;
    const overlap = (time: string) =>
      new Date(Date.parse(time) - 600_000)
        .toISOString()
        .replace(/Z$/, time.slice(-4));
    const changePage = (
      url: URL,
      rows: ReturnType<typeof record>[],
      size: number,
    ) => {
      const { since = "", afterKey = "" } = changeFilter(url);
      const exact = (time: string) =>
        time.replace(
          /\.(\d+)Z$/,
          (_, digits: string) => `.${digits.padEnd(7, "0")}Z`,
        );
      const minimum = exact(since);
      const matching = rows.filter(({ ChangeTime, ListingKey }) => {
        const time = exact(ChangeTime);
        return time > minimum || (time === minimum && ListingKey > afterKey);
      });
      const start = Number(url.searchParams.get("skip"));
      const end = start + size;
      const next = new URLSearchParams(url.search);
      next.set("skip", String(end));
      return page(
        matching.slice(start, end),
        end < matching.length ? `?${next}` : undefined,
      );
    };
    const notStarted = (await upstreamState()).refreshed_at;

    await t.test(
      "empty initial pages do not advance the first load",
      async () => {
        const before = await upstreamState();
        for (const [last, code] of [
          [page([]), "empty_feed"],
          [{ status: 503 }, "http_error"],
        ] as const) {
          reply = (url) =>
            url.searchParams.has("cursor") ? last : page([], "?cursor=empty");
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
            if (selectable(url)) return idPage(gone);
            assert.ok(!url.searchParams.has("cursor"));
            if (url.searchParams.get("$filter") === queried(time)) return last;
            assert.equal(url.searchParams.get("$filter"), initialFilter);
            assert.equal(
              url.searchParams.get("$orderby"),
              "ChangeTime asc,ListingKey asc",
            );
            return page(
              [
                record(gone),
                record(""),
                record("Synthetic malformed time", "unreadable"),
                record(gone, "9999-01-01T00:00:00Z"),
              ],
              "?cursor=initial",
            );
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
          if (selectable(url)) {
            assert.equal(url.searchParams.get("$filter"), filter);
            return idPage(gone, held, withdrawn, bigKey);
          }
          assert.equal(url.searchParams.get("$filter"), queried(overlap(time)));
          const records = page([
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
        const complete = JSON.parse(await command("sync", 0));
        assert.equal(complete.code, "complete");
        assert.equal(complete.idsChecked, true);
        assert.equal(complete.lookups, 0);
        assert.equal((await upstreamState()).mark, time);
        assert.ok((await read(bigKey)).id);
        assert.ok(upstream.calls.every(({ authorized }) => authorized));
      },
    );

    await t.test(
      "polls overlap, apply notices, count bad inputs and keep withdrawals ahead of replays",
      async () => {
        const { mark, ids_checked_at: checked } = await upstreamState();
        feed.disclosures.approvedListingBlocks[0].text =
          "Updated synthetic notice";
        feed.disclosures.approvedFeedBlocks[0].text =
          "Updated synthetic feed notice";
        feed.disclosures.approvedPageBlocks =
          feed.disclosures.approvedListingBlocks;
        reply = (url) => {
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
        reply = () => page([record(held), record(withdrawn)]);
        await run();
        assert.equal((await read(held)).id, null);
        assert.equal((await read(withdrawn)).id, null);
      },
    );

    await t.test(
      "an empty retry after a failed link keeps an older update within reach",
      async () => {
        const before = await upstreamState();
        reply = (url) =>
          url.searchParams.has("cursor")
            ? { status: 503 }
            : page([], "?cursor=failed");
        assert.equal((await run()).code, "http_error");
        assert.deepEqual(await upstreamState(), before);
        reply = () => page([]);
        assert.equal((await run()).code, "complete");
        const empty = await upstreamState();
        assert.ok(empty.refreshed_at > before.refreshed_at);
        assert.equal(empty.mark, before.mark);
        const older = new Date(Date.parse(later) - 500).toISOString();
        reply = (url) => {
          assert.equal(
            url.searchParams.get("$filter"),
            queried(overlap(before.mark)),
          );
          return page([{ ...record(bigKey, older), ListPrice: "213000.00" }]);
        };
        assert.equal((await run()).code, "complete");
        assert.equal((await read(bigKey)).price, "213000.00");
        assert.equal((await upstreamState()).mark, before.mark);
      },
    );

    await t.test(
      "empty, interrupted and refused checks leave homes up",
      async () => {
        await due();
        const checked = (await upstreamState()).ids_checked_at;
        for (const [idReply, code] of [
          [page([]), "empty_ids"],
          [page([{}]), "empty_ids"],
          [page([{ ListingKey: bigKey }], "?cursor=ids"), "http_error"],
        ] as const) {
          reply = (url) => {
            if (url.searchParams.get("cursor") === "ids")
              return { status: 403 };
            return selectable(url) ? idReply : page([]);
          };
          assert.equal((await run()).code, code);
          assert.ok((await read(gone)).id);
          assert.deepEqual((await upstreamState()).ids_checked_at, checked);
        }
        for (const [answer, code] of [
          [page([record(bigKey)]), "invalid_lookup"],
          [page([record(gone), record(gone)]), "invalid_lookup"],
          [page([], "?cursor=extra"), "invalid_lookup"],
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
                ? idPage(bigKey, held)
                : page([]);
          assert.equal((await run()).code, code);
          assert.ok((await read(gone)).id);
        }
        await eligible(gone);
        reply = (url) => {
          if (byKey(url))
            return { status: 429, retryAfter: "600", body: feedToken };
          return selectable(url) ? idPage(bigKey, held) : page([]);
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
          return selectable(url) ? idPage(held) : page([]);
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
          return page([{}, { ListingKey: bigKey }, { ListingKey: held }]);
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
        const returned = { ...record(held, later), ListPrice: "214000.00" };
        reply = (url) => {
          if (byKey(url)) return page([returned]);
          return selectable(url) ? idPage(bigKey) : page([]);
        };
        const report = await run();
        assert.equal(report.idsChecked, true);
        assert.equal(report.lookups, 1);
        assert.equal(report.removed, 0);
        assert.equal((await read(held)).price, "214000.00");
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
          return selectable(url) ? idPage(bigKey) : page([]);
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
              ? idPage(bigKey, held)
              : page([record(held, later)]);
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
        const bad = {
          ...record("Synthetic invalid price", time),
          ListPrice: "unusable",
        };
        reply = () => page([bad], `?cursor=${++pages}`);
        const partial = JSON.parse(await command("sync", 1));
        assert.equal(partial.code, "page_limit");
        assert.equal(partial.pagesApplied, 500);
        assert.equal(partial.counts.rejected, 500);
        assert.match(syncFailure(partial) ?? "", /in this run/);
        assert.equal(partial.idPages, 0);
        assert.deepEqual((await upstreamState()).ids_checked_at, checked);
        reply = () => page([record(bigKey)]);
        assert.equal((await run()).code, "complete");
      },
    );

    await t.test(
      "a time reversal within or across pages restores the saved time and fails",
      async () => {
        const latest = new Date(Date.now() + 2000)
          .toISOString()
          .replace(/Z$/, "000Z");
        for (const acrossPages of [false, true]) {
          const before = await upstreamState();
          const calls = upstream.calls.length;
          reply = (url) => {
            assert.ok(!url.searchParams.has("cursor"));
            if (url.searchParams.get("$filter") === queried(latest))
              return page([record(bigKey, later)], "?cursor=out-of-order");
            assert.equal(
              url.searchParams.get("$filter"),
              queried(overlap(before.mark)),
            );
            const rows = [record(bigKey, latest)];
            if (!acrossPages) rows.push(record(bigKey, later));
            return page(rows, "?cursor=next");
          };
          assert.equal(
            JSON.parse(await command("sync", 1)).code,
            "unordered_feed",
          );
          assert.equal(upstream.calls.length - calls, acrossPages ? 2 : 1);
          const after = await upstreamState();
          assert.equal(after.mark, before.mark);
          assert.deepEqual(after.refreshed_at, before.refreshed_at);
        }
      },
    );

    await t.test(
      "a full run of equal change times at the saved mark fails without progress",
      async () => {
        const before = await upstreamState();
        let pages = 0;
        reply = () => {
          const key = `Synthetic tied withdrawal ${String(++pages).padStart(3, "0")}`;
          return page(
            [
              {
                ...record(key, before.mark),
                InternetEntireListingDisplayYN: false,
              },
            ],
            `?cursor=${pages}`,
          );
        };
        const stalled = JSON.parse(await command("sync", 1));
        assert.equal(stalled.code, "no_progress");
        assert.equal(stalled.pagesApplied, 500);
        const after = await upstreamState();
        assert.equal(after.mark, before.mark);
        assert.deepEqual(after.refreshed_at, before.refreshed_at);
        reply = () => page([record(bigKey, before.mark)]);
        assert.equal((await run()).code, "complete");
      },
    );

    await t.test(
      "matching replies use the normal privacy and withdrawal rules",
      async () => {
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
        reply = () =>
          page([record(privateKey), record(bad), withdrawal(removed)]);
        await run();
        reply = () => page([restriction(removed)]);
        await run();
        assert.ok((await read(removed)).held_at);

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
          return selectable(url) ? idPage(bigKey, held, removed) : page([]);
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
                ? withdrawal(privateKey, later)
                : record(removed, afterWithdrawal),
            ]);
          }
          return selectable(url)
            ? idPage(bigKey, held, privateKey, removed)
            : page([]);
        };
        assert.equal((await run()).idsChecked, true);
        assert.equal((await read(privateKey)).id, null);
        assert.equal((await read(privateKey)).held_at, null);
        assert.ok((await read(removed)).id);
        reply = () =>
          page([withdrawal(bad, later), withdrawal(removed, later)]);
        await run();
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
          [page([], "/DifferentProperty"), "invalid_link"],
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
        reply = (url) => {
          if (byKey(url)) {
            const match = /'(Synthetic lookup budget \d+)'$/.exec(
              url.searchParams.get("$filter") ?? "",
            );
            assert.ok(match);
            return page([record(match[1])]);
          }
          if (selectable(url)) return idPage(bigKey, held);
          const { afterKey } = changeFilter(url);
          const start = afterKey ? Number(afterKey.slice(-3)) + 1 : 0;
          const end = Math.min(start + 200, size);
          return page(
            Array.from({ length: end - start }, (_, n) =>
              record(key(start + n)),
            ),
            end < size ? `?insert=${end}` : undefined,
          );
        };
        const limited = await run();
        assert.equal(limited.code, "lookup_limit");
        assert.equal(limited.lookups, 500);
        assert.equal(limited.removed, 0);
        assert.equal(limited.idsChecked, false);
        assert.deepEqual((await upstreamState()).ids_checked_at, checked);
        assert.ok((await read(key(500))).id);
        reply = (url) => (selectable(url) ? idPage(bigKey, held) : page([]));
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
            return changePage(url, rows, 2);
          }
          return changePage(url, rows, 1);
        };
        assert.equal((await run()).code, "complete");
        assert.ok(published);
        assert.ok((await read(laterKey)).id);
        assert.ok((await read(addressKey)).address);
        assert.equal((await upstreamState()).mark, checkpoint);

        reply = (url) => {
          assert.equal(
            url.searchParams.get("$filter"),
            queried(overlap(checkpoint)),
          );
          return changePage(url, rows, 4);
        };
        assert.equal((await run()).code, "complete");
        assert.ok((await read(addressKey)).id);
        assert.equal((await read(addressKey)).address, null);
      },
    );

    await t.test(
      "a shifting offset cannot skip a tied home when keys and exact times guide the read",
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
            const result = changePage(url, rows, 2);
            if (++calls === 2) {
              rows.shift();
              rows.push({
                ...record(keys[0], changed),
                ListPrice: "215000.00",
              });
            }
            if (result.value.includes(unusable))
              rows.splice(rows.indexOf(unusable), 1);
            return result;
          };
          const report = await run();
          assert.equal(report.code, "complete");
          assert.equal(report.counts.rejected, blank ? 1 : 0);
          assert.equal(calls, blank ? 4 : 3);
          for (const key of keys) assert.ok((await read(key)).id);
          assert.equal((await read(keys[0])).price, "215000.00");
        }
      },
    );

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

    await t.test(
      "an interrupted first load resumes from the earliest supported timestamp",
      async () => {
        const settings = { ...feed, feedId: "feed_sync_earliest" };
        await writeSettings(settings);
        await command("setup", 0);
        const earliest = "0001-01-01T00:00:00Z";
        const keys = [
          "Synthetic earliest A",
          "Synthetic earliest B",
          "Synthetic later C",
        ];
        const initial = keys.slice(0, 2).map((key) => record(key, earliest));
        reply = (url) =>
          url.searchParams.get("$filter") === filter
            ? page(initial, "?cursor=earliest")
            : { status: 503 };
        const interrupted = await runSync(writer, settings, feedToken);
        assert.equal(interrupted.code, "http_error");
        assert.equal(interrupted.pagesApplied, 1);

        let requested: string | null = null;
        reply = (url) => {
          if (selectable(url)) return idPage(...keys);
          requested = url.searchParams.get("$filter");
          return page([...initial, record(keys[2])]);
        };
        const resumed = await runSync(writer, settings, feedToken);
        assert.equal(resumed.code, "complete");
        assert.equal(requested, queried("0001-01-01T00:00:00.000000Z"));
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
