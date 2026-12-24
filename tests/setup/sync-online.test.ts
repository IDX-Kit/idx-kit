import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import pg from "pg";
import { parse } from "yaml";
import { FixtureConnector } from "@idx-kit/engine/src/connectors/fixture.ts";
import {
  readFeedState,
  saveFeedWait,
} from "@idx-kit/engine/src/db/feed-sync-outcomes.ts";
import { migrate } from "@idx-kit/engine/src/db/migrate.ts";
import { seed } from "@idx-kit/engine/src/db/seed.ts";
import { parseFeedSettings } from "@idx-kit/engine/src/runtime/sync-feed-settings.ts";
import { prepareDatabase } from "@idx-kit/engine/src/runtime/sync-prepare.ts";
import { syncFullScan } from "@idx-kit/engine/src/sync/full-scan.ts";
import { syncIncrementally } from "@idx-kit/engine/src/sync/incremental.ts";
import { feedToken, page, standIn } from "../sync/feed.ts";

test("shared setup and hosted builds preserve feed state and logins", async (t) => {
  const owner = process.env.DATABASE_URL!;
  const password = randomBytes(32).toString("base64url");
  const fixtures = await new FixtureConnector().read();
  const { listings } = fixtures;
  const revision = "2026-11-03T00:00:00.000001Z";
  const listing = { ...listings[0].source, ModificationTimestamp: revision };
  const selection = "BedroomsTotal ge 2 or ListPrice lt 500000";
  let interruptScan = false;
  const feed = await standIn(t, (url) => {
    if (interruptScan && url.searchParams.has("cursor")) return { status: 503 };
    if (url.searchParams.has("cursor")) return page([]);
    const poll = url.searchParams.get("$filter")?.includes("Timestamp ge ");
    if (interruptScan) return page([listing], "?cursor=upgrade");
    return page([listing], poll ? "?cursor=poll%20page" : undefined);
  });
  const guide = await readFile(
    new URL("../../docs/feed-sync.md", import.meta.url),
    "utf8",
  );
  const example = guide.match(/```yaml\n([\s\S]+?)```/)![1];
  const parameters = new URLSearchParams({
    $filter: selection,
    $select: "ListingKey",
    $skiptoken: "example",
  });
  const address = new URL(`${feed.propertyUrl}?${parameters}`);
  const settings = { ...parse(example), propertyUrl: address.href };
  const env = {
    ...process.env,
    MIGRATION_DATABASE_URL: owner,
    LISTING_WRITER_DATABASE_PASSWORD: password,
    IDX_SYNC_FRESHNESS_SECONDS: "2700",
    IDX_SYNC_FEED_JSON: JSON.stringify(settings),
    IDX_SYNC_FEED_TOKEN: feedToken,
  };
  function prepare(overrides: NodeJS.ProcessEnv = {}, status = 0) {
    const result = spawnSync("npm", ["run", "--silent", "sync:prepare"], {
      env: { ...env, ...overrides },
      encoding: "utf8",
    });
    const log = result.stdout + result.stderr;
    for (const secret of [owner, password, feedToken])
      assert.ok(!log.includes(secret), "Preparation exposed a credential");
    assert.equal(result.status, status, log);
    return log;
  }
  assert.match(
    prepare({ IDX_SYNC_FRESHNESS_SECONDS: "" }, 1),
    /IDX_SYNC_FRESHNESS_SECONDS/,
  );
  assert.match(
    prepare({ IDX_SYNC_FEED_JSON: `{"token":"${feedToken}"}` }, 1),
    /IDX_SYNC_FEED_JSON/,
  );
  for (const query of [
    "$filter=a&%24filter=b",
    "$Filter=a",
    "filter=a",
    "%20$filter=a",
    "$filter%20=a",
    "customFiLteR=a",
  ]) {
    const propertyUrl = `${feed.propertyUrl}?${query}`;
    const log = prepare(
      { IDX_SYNC_FEED_JSON: JSON.stringify({ ...settings, propertyUrl }) },
      1,
    );
    assert.match(log, /use a single \$filter query parameter/);
    assert.ok(!log.includes(propertyUrl));
  }
  for (const [query, option] of [
    ["%20%24Top=1", "$top"],
    ["$sKip%20=1", "$skip"],
    ["%20Top=1", "top"],
    ["sKip%20=1", "skip"],
  ]) {
    const propertyUrl = `${feed.propertyUrl}?${query}`;
    const log = prepare(
      { IDX_SYNC_FEED_JSON: JSON.stringify({ ...settings, propertyUrl }) },
      1,
    );
    assert.ok(log.includes(`Remove ${option} from propertyUrl.`));
    assert.ok(!log.includes(propertyUrl));
  }
  const badConnection = new URL(owner);
  badConnection.port = "1";
  const failed = prepare({ MIGRATION_DATABASE_URL: badConnection.href }, 1);
  assert.match(failed, /Check the database connection and permissions/);
  assert.ok(!failed.includes(badConnection.href));
  const db = new pg.Client({ connectionString: owner });
  await db.connect();
  t.after(() => db.end());
  const roles = () =>
    db.query(`
      SELECT rolname, rolcanlogin, rolsuper OR rolcreatedb OR rolcreaterole OR rolinherit
        OR rolbypassrls OR rolreplication AS unsafe,
        EXISTS (SELECT 1 FROM pg_auth_members WHERE member=pg_roles.oid) AS member
      FROM pg_roles WHERE rolname IN ('idx_runtime', 'idx_listing_writer') ORDER BY rolname
    `);
  assert.deepEqual((await roles()).rows, []);
  const query = t.mock.method(db, "query");
  await prepareDatabase(db, parseFeedSettings(settings), 2700);
  for (const call of query.mock.calls)
    assert.doesNotMatch(
      JSON.stringify(call.arguments),
      /password|postgres(?:ql)?:\/\//i,
    );
  query.mock.restore();
  assert.deepEqual((await roles()).rows, [
    {
      rolname: "idx_listing_writer",
      rolcanlogin: true,
      unsafe: false,
      member: false,
    },
    { rolname: "idx_runtime", rolcanlogin: true, unsafe: false, member: false },
  ]);
  const feeds = () => db.query("SELECT xmin::text, * FROM idx.feeds");
  const previousRenewal = await readFile(
    new URL(
      "../../packages/engine/migrations/017_feed_freshness_window.sql",
      import.meta.url,
    ),
    "utf8",
  );
  const restorePreviousRenewal = () =>
    db.query(`
    DROP FUNCTION idx.renew_feed_freshness(text, timestamptz);
    ALTER TABLE idx.feeds DROP COLUMN freshness_seconds;
    ${previousRenewal}
    GRANT EXECUTE ON FUNCTION idx.renew_feed_freshness(text) TO idx_listing_writer;
    DELETE FROM public.schema_migrations WHERE name = '019_freshness_from_clean_scan.sql';
  `);
  const returnToPreviousVersion = () =>
    db.query(`
    ALTER TABLE idx.source_mappings DROP COLUMN held_at;
    ALTER TABLE idx.feed_scan_positions DROP COLUMN started_at;
    DELETE FROM public.schema_migrations WHERE name LIKE '018_%';
  `);
  await t.test(
    "setup upgrades seeded demo listings without changing their facts",
    async () => {
      await seed(db, fixtures);
      const seeded = () => db.query("SELECT * FROM idx.listings ORDER BY id");
      const before = (await seeded()).rows;
      const deadlines = () =>
        db.query(
          "SELECT id, refreshed_at, expires_at FROM idx.feeds ORDER BY id",
        );
      const beforeDeadlines = (await deadlines()).rows;
      assert.ok(before.length > 0);
      await returnToPreviousVersion();
      await restorePreviousRenewal();
      prepare();
      assert.deepEqual((await seeded()).rows, before);
      assert.deepEqual((await deadlines()).rows, beforeDeadlines);
      await db.query("TRUNCATE idx.feeds, idx.sites, idx.listings CASCADE");
      prepare();
    },
  );
  const original = (await feeds()).rows;
  assert.equal(original.length, 1);
  assert.equal(original[0].id, settings.feedId);
  assert.equal(original[0].property_url, address.href);
  assert.equal(original[0].freshness_seconds, 2700);
  assert.equal(original[0].rules_version, "1");
  assert.equal(
    original[0].expires_at.toISOString(),
    "1900-01-01T00:00:00.000Z",
  );
  assert.deepEqual(original[0].applied_disclosures, {
    ...settings.disclosures,
    approvedPageBlocks: [],
  });

  await db.query(`
    ALTER ROLE idx_runtime NOLOGIN;
    ALTER ROLE idx_listing_writer NOLOGIN;
  `);
  prepare();
  assert.deepEqual(
    (await roles()).rows.map(({ rolcanlogin }) => rolcanlogin),
    [false, false],
  );
  assert.deepEqual((await feeds()).rows, original);
  await db.query(`
    ALTER ROLE idx_runtime LOGIN;
    ALTER ROLE idx_listing_writer LOGIN;
  `);

  const urls = new Map<string, string>();
  for (const name of ["idx_runtime", "idx_listing_writer"]) {
    const result = spawnSync(
      "psql",
      ["-X", owner, "-v", "ON_ERROR_STOP=1", "-c", `\\password ${name}`],
      { input: `${password}\n${password}\n` },
    );
    assert.equal(result.status, 0, "psql could not set the login password");
    const url = new URL(owner);
    url.username = name;
    url.password = password;
    urls.set(name, url.href);
  }
  const directory = await mkdtemp(join(tmpdir(), "idx-sync-online-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "feed.json");
  await writeFile(file, env.IDX_SYNC_FEED_JSON);
  async function sync(command = "scan") {
    const { stdout } = await promisify(execFile)(
      "npm",
      ["run", "--silent", "sync", "--", command],
      {
        env: {
          ...env,
          LISTING_WRITER_DATABASE_URL: urls.get("idx_listing_writer"),
          IDX_SYNC_FEED_FILE: file,
        },
      },
    );
    assert.equal(JSON.parse(stdout).code, "complete");
  }
  await t.test(
    "upgrade expires a scan-only feed and its resumed scan uses the longer window",
    async () => {
      await sync();
      const state = (await readFeedState(db, settings.feedId))!;
      const mark = state.checkpoint.position.completedMark!;
      assert.equal(
        Date.parse(mark),
        Number((await feeds()).rows[0].refreshed_at) - 600_000,
      );
      await sync("incremental");
      const [first, next] = feed.calls.slice(-2);
      const query = new URLSearchParams(first.query);
      assert.deepEqual(query.getAll("$filter"), [
        `(${selection}) and ModificationTimestamp ge ${mark}`,
      ]);
      assert.equal(query.get("$select"), "ListingKey");
      assert.equal(query.get("$skiptoken"), "example");
      assert.equal(next.query, "?cursor=poll%20page");
      await db.query("DELETE FROM idx.feed_sync_positions");
      interruptScan = true;
      try {
        await assert.rejects(sync(), { code: 3 });
      } finally {
        interruptScan = false;
      }
      const {
        rows: [saved],
      } = await db.query(`
        UPDATE idx.feed_scan_positions SET started_at = statement_timestamp() - interval '50 minutes'
        WHERE active RETURNING started_at
      `);
      await restorePreviousRenewal();
      prepare({ IDX_SYNC_FRESHNESS_SECONDS: "5400" });
      assert.ok((await feeds()).rows[0].expires_at.getTime() <= Date.now());
      await sync();
      assert.equal(feed.calls.at(-1)?.query, "?cursor=upgrade");
      const [renewed] = (await feeds()).rows;
      assert.deepEqual(renewed.refreshed_at, saved.started_at);
      assert.equal(renewed.expires_at - renewed.refreshed_at, 5_400_000);
      assert.ok(renewed.expires_at.getTime() > Date.now());
      prepare();
    },
  );
  const beforePoll = (await readFeedState(db, settings.feedId))!;
  await sync("incremental");
  await sync();
  const afterScan = (await readFeedState(db, settings.feedId))!;
  assert.equal(
    afterScan.checkpoint.position.completedMark,
    beforePoll.checkpoint.position.completedMark,
  );
  assert.deepEqual(
    feed.calls.slice(-2).map(({ authorized }) => authorized),
    [true, true],
  );
  const snapshot = async () => {
    const { rows } = await db.query(`
      SELECT to_jsonb(f) - 'freshness_seconds' AS feed, to_jsonb(p) AS position, to_jsonb(s) AS scan,
        (SELECT jsonb_agg(l ORDER BY l.id) FROM idx.listings l) AS listings
      FROM idx.feeds f JOIN idx.feed_sync_positions p ON p.feed_id=f.id
      LEFT JOIN idx.feed_scan_positions s ON s.feed_id=f.id
    `);
    return rows;
  };
  const loaded = await snapshot();
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].listings.length, 1);
  assert.ok(loaded[0].feed.applied_disclosures);
  const active = (await feeds()).rows[0];
  assert.ok(active.expires_at.getTime() > Date.now());
  assert.equal(active.expires_at - active.refreshed_at, 2_700_000);

  // Restore the earlier renewal function and a legacy window with microseconds.
  await restorePreviousRenewal();
  await db.query(`
    DELETE FROM idx.feed_scan_positions;
    UPDATE idx.feeds SET expires_at = refreshed_at + interval '2700.125001 seconds';
  `);
  const [beforeUpgrade] = await snapshot();
  await migrate(db);
  const writer = new pg.Client({
    connectionString: urls.get("idx_listing_writer"),
  });
  await writer.connect();
  t.after(() => writer.end());
  await assert.rejects(
    writer.query("SELECT idx.renew_feed_freshness($1)", [settings.feedId]),
    { code: "42883" },
  );
  const [upgraded] = await snapshot();
  assert.deepEqual(upgraded.position, beforeUpgrade.position);
  assert.deepEqual(upgraded.listings, beforeUpgrade.listings);
  const expired = (await feeds()).rows[0];
  assert.ok(expired.expires_at.getTime() <= Date.now());
  await db.query(
    await readFile(
      new URL(
        "../../packages/engine/setup/listing-writer.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  assert.equal((await feeds()).rows[0].freshness_seconds, null);
  await sync("incremental");
  assert.deepEqual((await feeds()).rows[0].expires_at, expired.expires_at);
  await sync();
  assert.ok((await feeds()).rows[0].expires_at.getTime() > Date.now());
  const legacy = await db.query(`
    SELECT refreshed_at, expires_at - refreshed_at = interval '2700.125001 seconds' AS exact
    FROM idx.feeds
  `);
  assert.ok(legacy.rows[0].refreshed_at > active.refreshed_at);
  assert.equal(legacy.rows[0].exact, true);

  const first = await snapshot();
  settings.disclosures.approvedFeedBlocks[0].text = "Invented unapplied notice";
  await db.query("REVOKE SELECT ON idx.listings FROM idx_listing_writer");
  prepare({
    IDX_SYNC_FRESHNESS_SECONDS: "1800",
    IDX_SYNC_FEED_JSON: JSON.stringify(settings),
  });
  assert.equal((await feeds()).rows[0].freshness_seconds, 1800);
  assert.deepEqual(await snapshot(), first);

  // A successful renewal uses the new window.
  await sync();
  const renewed = (await feeds()).rows[0];
  assert.equal(renewed.expires_at - renewed.refreshed_at, 1_800_000);

  for (const name of urls.keys()) {
    const login = new pg.Client({ connectionString: urls.get(name) });
    await login.connect();
    t.after(() => login.end());
    assert.equal((await login.query("SELECT * FROM idx.listings")).rowCount, 1);
    if (name === "idx_listing_writer") {
      await assert.rejects(login.query("SELECT * FROM idx.site_secret_keys"), {
        code: "42501",
      });
      const saved = await login.query("SELECT property_url FROM idx.feeds");
      assert.equal(saved.rows[0].property_url, address.href);
    } else {
      await assert.rejects(login.query("SELECT property_url FROM idx.feeds"), {
        code: "42501",
      });
    }
    await assert.rejects(
      login.query("UPDATE idx.feeds SET property_url = NULL"),
      { code: "42501" },
    );
  }

  await t.test("an upgrade discards a scan from before approval", async () => {
    interruptScan = true;
    try {
      await assert.rejects(sync(), { code: 3 });
    } finally {
      interruptScan = false;
    }
    const scan =
      "SELECT version, scan_number, active, next_link FROM idx.feed_scan_positions";
    const [before] = (await db.query(scan)).rows;
    assert.ok(before.next_link);
    const [saved] = await snapshot();
    await db.query(`
      ALTER TABLE idx.feeds DROP COLUMN property_url;
      DELETE FROM public.schema_migrations WHERE name = '021_approved_feed_address.sql';
    `);
    prepare();
    assert.deepEqual((await db.query(scan)).rows, [
      {
        ...before,
        active: false,
        next_link: null,
        version: String(BigInt(before.version) + 1n),
      },
    ]);
    const [after] = await snapshot();
    assert.deepEqual(after.feed, saved.feed);
    assert.deepEqual(after.listings, saved.listings);
    assert.equal(after.position.completed_mark, null);
    await sync();
    assert.equal(feed.calls.at(-1)?.query, `?${parameters}`);
  });

  for (const [name, run, firstPage] of [
    ["scan", syncFullScan, false],
    ["poll", syncIncrementally, false],
    ["first poll", syncIncrementally, true],
  ] as const) {
    await t.test(`new address invalidates an in-flight ${name}`, async (t) => {
      const feedId = firstPage ? "feed_first_poll" : settings.feedId;
      let approved: Awaited<ReturnType<typeof snapshot>> | undefined;
      const old = await standIn(t, async (_url, number) => {
        if (number === 1 && !firstPage) return page([], "?cursor=old");
        const before = await readFeedState(db, feedId);
        if (firstPage) assert.equal(before!.checkpoint.version, 0n);
        await saveFeedWait(db, feedId, 60);
        const held = await readFeedState(db, feedId);
        await prepareDatabase(db, { ...options, propertyUrl: address }, 1800);
        const after = (await readFeedState(db, feedId))!;
        assert.equal(after.checkpoint.version, before!.checkpoint.version + 1n);
        assert.equal(after.checkpoint.position.nextLink, null);
        assert.equal(after.status.waitUntil, held!.status.waitUntil);
        approved = await snapshot();
        return page([
          {
            ...listing,
            ModificationTimestamp: "2026-11-03T00:00:00.000002Z",
            StandardStatus: "Withdrawn",
          },
          { ...listing, ListingKey: "listing_from_old_address" },
        ]);
      });
      const options = {
        ...parseFeedSettings(settings),
        feedId,
        propertyUrl: new URL(old.propertyUrl),
      };
      await prepareDatabase(db, options, 1800);
      const syncOptions = { ...options, connector: old.connector };
      assert.equal((await run(writer, syncOptions)).code, "position_changed");
      assert.ok(approved);
      assert.deepEqual(await snapshot(), approved);
      assert.equal((await run(writer, syncOptions)).code, "address_changed");
      assert.equal(old.calls.length, firstPage ? 1 : 2);
      await db.query("UPDATE idx.feeds SET wait_until = NULL WHERE id = $1", [
        feedId,
      ]);
      if (firstPage)
        await db.query("DELETE FROM idx.feeds WHERE id = $1", [feedId]);
    });
  }

  await t.test(
    "setup refuses to upgrade a previously synced database without touching its listings",
    async () => {
      await db.query("DELETE FROM idx.feed_scan_positions");
      await returnToPreviousVersion();
      const saved = await snapshot();
      assert.match(
        prepare({}, 1),
        /Create a new database and load the feed again\./,
      );
      assert.deepEqual(await snapshot(), saved);

      await db.query(`
      INSERT INTO idx.feed_scan_positions (feed_id, version, scan_number, active)
      SELECT feed_id, 1, 1, true FROM idx.feed_sync_positions;
      DELETE FROM idx.feed_sync_positions;
    `);
      assert.match(
        prepare({}, 1),
        /Create a new database and load the feed again\./,
      );
      assert.equal(
        (await db.query("SELECT * FROM idx.feed_scan_positions")).rowCount,
        1,
      );
      assert.equal(
        (
          await db.query(
            "SELECT 1 FROM public.schema_migrations WHERE name LIKE '018_%'",
          )
        ).rowCount,
        0,
      );
    },
  );
});
