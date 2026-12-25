import { cloneRecords } from "./property-records.ts";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import pg from "pg";
import { FixtureConnector } from "@idx-kit/engine/src/connectors/fixture.ts";
import { normalize } from "@idx-kit/engine/src/domain/normalize.ts";
import { migrate } from "@idx-kit/engine/src/db/migrate.ts";
import { repository } from "@idx-kit/engine/src/db/read.ts";
import { seed } from "@idx-kit/engine/src/db/seed.ts";

test("fresh PostgreSQL database and transactional fixture loading", async (t) => {
  assert.ok(
    process.env.DATABASE_URL,
    "A disposable migration database is required",
  );
  assert.ok(
    process.env.RUNTIME_DATABASE_URL,
    "A restricted runtime connection is required",
  );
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
  const fixtures = await new FixtureConnector().read();
  const reset = () =>
    db.query("TRUNCATE idx.feeds, idx.sites, idx.listings CASCADE");
  const snapshot = async () =>
    (await db.query("SELECT * FROM idx.listings ORDER BY id")).rows;

  await t.test("migrations build from empty and can run twice", async () => {
    assert.equal(
      (await db.query("SELECT to_regnamespace('idx') AS schema")).rows[0]
        .schema,
      null,
    );
    // Start with the previous schema and a feed still visible to the API.
    const directory = new URL(
      "../packages/engine/migrations/",
      import.meta.url,
    );
    await db.query(
      "CREATE TABLE public.schema_migrations (name text PRIMARY KEY)",
    );
    for (const name of (await readdir(directory)).sort()) {
      if (!name.endsWith(".sql") || name >= "024_") continue;
      await db.query(await readFile(new URL(name, directory), "utf8"));
      await db.query("INSERT INTO public.schema_migrations VALUES ($1)", [
        name,
      ]);
    }
    await db.query(`
      INSERT INTO idx.feeds (id, refreshed_at, display_blocks, rules_version)
      VALUES ('feed_untouched', '2000-01-01', '[]', '1');
      INSERT INTO idx.sites VALUES ('site_untouched');
      INSERT INTO idx.data_licenses VALUES ('site_untouched', 'feed_untouched');
      INSERT INTO idx.listings (
        id, synthetic, status, price, currency, address, images, withheld_fields, entire_listing_display,
        display_blocks, page_blocks, ingested_at
      ) VALUES
        ('lst_untouched', true, 'active', 425000.00, 'USD', NULL, NULL, '{address}', true, '[]', '[]', '1999-12-31'),
        ('lst_held', true, 'active', 425000.00, 'USD', '{"line1":"201 Synthetic Held Lane"}',
         '[{"url":"/media/synthetic-house-003.svg"}]', '{}', false, '[]', '[]', '1999-12-31');
      INSERT INTO idx.source_mappings (feed_id, source_key, listing_id, source_revision, held_at)
      VALUES
        ('feed_untouched', 'Synthetic legacy home', 'lst_untouched', NULL, NULL),
        ('feed_untouched', 'Synthetic held legacy home', 'lst_held', '1999-12-31', '2000-01-01');
    `);
    const existing = () =>
      runtime.query(`
      SELECT l.id, l.price::text FROM idx.listings l
      JOIN idx.source_mappings m ON m.listing_id = l.id
      JOIN idx.feeds f ON f.id = m.feed_id
      JOIN idx.data_licenses d ON d.feed_id = f.id AND d.site_id = 'site_untouched'
      WHERE l.id = 'lst_untouched' AND l.entire_listing_display`);
    const heldMapping = () =>
      db.query(
        "SELECT * FROM idx.source_mappings WHERE listing_id = 'lst_held'",
      );
    const before = await existing();
    const heldBefore = await heldMapping();
    assert.deepEqual(before.rows, [
      { id: "lst_untouched", price: "425000.00" },
    ]);
    assert.equal(heldBefore.rowCount, 1);
    const previous = "024_property_details.sql";
    await db.query(await readFile(new URL(previous, directory), "utf8"));
    await db.query("INSERT INTO public.schema_migrations VALUES ($1)", [
      previous,
    ]);
    await db.query(
      "UPDATE idx.listings SET property_details=$1 WHERE id='lst_untouched'",
      [
        JSON.stringify({
          City: "Synthetic Withheld City",
          PostalCity: "Synthetic Postal City",
          StateOrProvince: "NC",
          PostalCode: "00000",
          Country: "US",
          PrivateRemarks: "Synthetic malformed text\0",
          BathroomsTotalInteger: 2,
        }),
      ],
    );
    const { rows: inquiries } = await db.query(`
      INSERT INTO idx.inquiries
        (id, site_id, listing_id, visitor_name, visitor_email, message,
         context, idempotency_key, body_hash)
      VALUES ('inq_upgrade_synthetic', 'site_untouched', 'lst_untouched',
        'Synthetic Visitor', 'upgrade@example.invalid', 'Synthetic inquiry before upgrade.',
        '{"pagePath":"/contact"}', '"00000000-0000-4000-8000-000000000000"', repeat('a', 64))
      RETURNING *
    `);
    for (const name of [
      "025_public_listing_details.sql",
      "026_inquiry_limits.sql",
    ]) {
      await db.query(await readFile(new URL(name, directory), "utf8"));
      await db.query("INSERT INTO public.schema_migrations VALUES ($1)", [
        name,
      ]);
    }
    const saved = {
      PropertyType: "Residential",
      PropertySubType: "Townhouse",
      BathroomsTotalInteger: 2,
      LivingArea: 1234.5,
      LivingAreaUnits: "Square Feet",
      SubdivisionName: "  Synthetic   Terrace  ",
      OriginalEntryTimestamp: "2026-11-03T23:00:00-02:00",
      ListingId: "000312",
      Longitude: -42.5,
      Latitude: 15.25,
      PrivateRemarks: "Synthetic private note",
    };
    await db.query(
      "UPDATE idx.feeds SET public_detail_names=$1 WHERE id='feed_untouched'",
      [Object.keys(saved).filter((name) => name !== "PrivateRemarks")],
    );
    await db.query(
      `INSERT INTO idx.listings (id, synthetic, withheld_fields, entire_listing_display,
        display_blocks, page_blocks, ingested_at, property_details)
      VALUES ('lst_search_saved', true, '{}', true, '[]', '[]', '2000-01-01', $1),
        ('lst_search_withheld', true, '{address}', true, '[]', '[]', '2000-01-01', $1)`,
      [JSON.stringify(saved)],
    );
    await db.query(`
      INSERT INTO idx.source_mappings (feed_id, source_key, listing_id)
      VALUES ('feed_untouched', 'Synthetic saved home', 'lst_search_saved'),
        ('feed_untouched', 'Synthetic withheld home', 'lst_search_withheld')
    `);
    await db.query("SET TIME ZONE 'Pacific/Honolulu'");
    await migrate(db);
    await db.query("RESET TIME ZONE");
    await migrate(db);
    assert.equal(
      (
        await db.query(
          "SELECT count(*)::int AS count FROM public.schema_migrations",
        )
      ).rows[0].count,
      27,
    );
    const { rows: sites } = await runtime.query(
      "SELECT inquiry_limit FROM idx.sites WHERE id='site_untouched'",
    );
    assert.deepEqual(sites, [{ inquiry_limit: 10 }]);
    const kept = await db.query(
      "SELECT * FROM idx.inquiries WHERE id='inq_upgrade_synthetic'",
    );
    assert.deepEqual(kept.rows, inquiries);
    assert.deepEqual((await existing()).rows, before.rows);
    const upgraded = await repository(runtime).listing(
      "site_untouched",
      "lst_untouched",
      true,
    );
    assert.equal(upgraded?.details, null);
    assert.deepEqual(
      (
        await db.query(
          `SELECT id, property_details FROM idx.listings
           WHERE id IN ('lst_untouched', 'lst_held')`,
        )
      ).rows,
      [{ id: "lst_untouched", property_details: null }],
    );
    const expected = {
      property_type: "Residential",
      property_subtype: "Townhouse",
      bathrooms: 2,
      living_area_sqft: "1234.5",
      neighborhood: "synthetic terrace",
      market_date: "2026-11-04",
      mls_number: "000312",
      map_position: "(-42.5,15.25)",
    };
    const projected = await db.query(`
      SELECT property_type, property_subtype, bathrooms, living_area_sqft, neighborhood,
        market_date::text, mls_number, map_position::text
      FROM idx.listings WHERE id IN ('lst_search_saved', 'lst_search_withheld') ORDER BY id
    `);
    assert.deepEqual(projected.rows, [
      expected,
      { ...expected, neighborhood: null, mls_number: null, map_position: null },
    ]);
    assert.equal(
      (
        await runtime.query(`SELECT name FROM idx.public_listing_details
          WHERE listing_id = 'lst_search_saved' AND name = 'PrivateRemarks'`)
      ).rowCount,
      0,
    );
    assert.deepEqual((await heldMapping()).rows, heldBefore.rows);
    for (const relation of [
      "feed_scan_positions",
      "listing_scan_stamps",
      "feed_sync_outcomes",
    ]) {
      const { rows } = await db.query("SELECT to_regclass($1) AS relation", [
        `idx.${relation}`,
      ]);
      assert.equal(rows[0].relation, null);
    }
    await reset();
    const owners = await db.query(
      "SELECT DISTINCT tableowner FROM pg_tables WHERE schemaname = 'idx'",
    );
    assert.deepEqual(owners.rows, [{ tableowner: "idx_migration" }]);
    assert.equal(
      (await db.query("SELECT count(*)::int AS count FROM idx.listings"))
        .rows[0].count,
      0,
    );
  });
  await t.test(
    "the form migration preserves an inquiry saved by the previous schema",
    async () => {
      await seed(db, fixtures);
      await db.query(`
        ALTER TABLE idx.inquiries
          DROP CONSTRAINT inquiries_contact_present,
          DROP COLUMN form, DROP COLUMN visitor_phone,
          ALTER COLUMN listing_id SET NOT NULL,
          ALTER COLUMN visitor_email SET NOT NULL,
          ALTER COLUMN message SET NOT NULL;
        DELETE FROM public.schema_migrations WHERE name = '022_inquiry_forms.sql';
      `);
      const id = "inq_legacy_synthetic";
      const {
        rows: [legacy],
      } = await db.query(
        `INSERT INTO idx.inquiries
          (id, site_id, listing_id, visitor_name, visitor_email, message, context, idempotency_key, body_hash)
        VALUES ($1, 'site_demo_primary', 'lst_demo_0001', 'Synthetic Visitor',
          'legacy@example.invalid', 'Synthetic message', '{"pagePath":"/contact"}',
          '"00000000-0000-4000-8000-000000000000"', repeat('a', 64)) RETURNING *`,
        [id],
      );
      await migrate(db);
      const select = "SELECT * FROM idx.inquiries WHERE id=$1";
      assert.deepEqual((await db.query(select, [id])).rows, [
        { ...legacy, form: null, visitor_phone: null },
      ]);
      await assert.rejects(
        db.query("UPDATE idx.inquiries SET visitor_email=NULL WHERE id=$1", [
          id,
        ]),
        { code: "23514", constraint: "inquiries_contact_present" },
      );
      await db.query("DELETE FROM idx.inquiries WHERE id=$1", [id]);
    },
  );
  await t.test(
    "runtime reads listings and mapping IDs but cannot read source keys or change stored data",
    async () => {
      await runtime.query("SELECT id, address FROM idx.listings");
      await runtime.query(
        "SELECT oldest_listing_ingested_at, wait_until FROM idx.feeds",
      );
      await runtime.query(
        "SELECT feed_id, listing_id FROM idx.source_mappings",
      );
      const { rows: permissions } = await runtime.query(`
        SELECT has_function_privilege('idx.project_search_values(json,text[],boolean,boolean)', 'EXECUTE') AS project,
          has_function_privilege('idx.refresh_search_values(text)', 'EXECUTE') AS refresh
      `);
      assert.deepEqual(permissions, [{ project: false, refresh: false }]);
      for (const sql of [
        "SELECT property_details FROM idx.listings",
        "SELECT property_type FROM idx.listings",
        "SELECT property_subtype FROM idx.listings",
        "SELECT bathrooms FROM idx.listings",
        "SELECT living_area_sqft FROM idx.listings",
        "SELECT neighborhood FROM idx.listings",
        "SELECT market_date FROM idx.listings",
        "SELECT mls_number FROM idx.listings",
        "SELECT map_position FROM idx.listings",
        "SELECT public_detail_names FROM idx.feeds",
        "UPDATE idx.feeds SET public_detail_names = '{}'",
        "SELECT * FROM idx.listings",
        "SELECT source_key FROM idx.source_mappings",
        "SELECT source_revision FROM idx.source_mappings",
        "SELECT held_at FROM idx.source_mappings",
        "SELECT checked_at FROM idx.source_mappings",
        "CREATE TABLE idx.forbidden (id int)",
        "CREATE TABLE public.forbidden (id int)",
        "DROP TABLE idx.listings",
        "DELETE FROM idx.listings",
        "UPDATE idx.listings SET address=NULL",
        "INSERT INTO idx.source_mappings (feed_id, source_key, listing_id) SELECT 'a', 'b', 'c'",
        "UPDATE idx.source_mappings SET source_revision=now()",
        "UPDATE idx.feeds SET oldest_listing_ingested_at=now()",
        "UPDATE idx.feeds SET display_blocks='[]'",
        "UPDATE idx.feeds SET refreshed_at=now()",
        "UPDATE idx.feeds SET wait_until=now()",
        "SELECT * FROM idx.feed_sync_positions",
        "INSERT INTO idx.feed_sync_positions (feed_id, version) VALUES ('feed_demo_primary', 1)",
        "UPDATE idx.feed_sync_positions SET version=2",
        "DELETE FROM idx.feed_sync_positions",
        "INSERT INTO idx.sites VALUES ('forbidden')",
        "UPDATE idx.sites SET inquiry_limit=1000",
        "UPDATE idx.site_secret_keys SET listing_request_limit=1000",
        "DELETE FROM idx.listing_request_windows",
        "UPDATE idx.inquiries SET message='forbidden'",
        "DELETE FROM idx.inquiries",
        "TRUNCATE idx.inquiries",
      ]) {
        await assert.rejects(runtime.query(sql), { code: "42501" });
      }
    },
  );
  await t.test(
    "feed writers serialize before a new feed commits and permit cross-feed licenses",
    async (t) => {
      await reset();
      await seed(db, fixtures);
      const peer = new pg.Client({
        connectionString: process.env.DATABASE_URL,
      });
      await peer.connect();
      t.after(() => peer.end());
      const [feed, otherFeed] = fixtures.feeds;
      const newFeed = { ...feed, id: "feed_seed_new" };
      const [first, later] = cloneRecords(fixtures.listings);
      first.feedId = newFeed.id;
      first.publicId = "lst_seed_first";
      later.feedId = newFeed.id;
      later.publicId = "lst_seed_later";
      later.ingestedAt = "2026-11-01T01:00:00Z";
      const partial = { feeds: [], sites: [], listings: [later] };
      const query = db.query.bind(db);
      const peerQuery = peer.query.bind(peer);
      const blocked = new Error("The first seed still holds the feed lock");
      const tryLock = async (sql: string, values?: unknown[]) => {
        if (sql === "BEGIN" || sql === "ROLLBACK") return peerQuery(sql);
        assert.match(sql, /pg_advisory_xact_lock/);
        // Probe the same lock without waiting for the writer paused at COMMIT.
        const probe = sql.replace("pg_advisory", "pg_try_advisory");
        const attempt = await peerQuery(probe, values);
        assert.equal(attempt.rows[0].pg_try_advisory_xact_lock, false);
        throw blocked;
      };
      const beforeCommit = async (sql: string, values?: unknown[]) => {
        if (sql === "COMMIT") {
          const visible = await peer.query(
            "SELECT id FROM idx.feeds WHERE id = $1",
            [newFeed.id],
          );
          assert.equal(visible.rowCount, 0);
          const contender = t.mock.method(peer, "query", tryLock);
          await assert.rejects(seed(peer, partial), blocked);
          contender.mock.restore();
          await peer.query(
            "SELECT id FROM idx.feeds WHERE id = $1 FOR KEY SHARE NOWAIT",
            [feed.id],
          );
          await seed(peer, {
            feeds: [otherFeed],
            sites: [{ id: "site_demo_other", feedIds: [feed.id] }],
            listings: [],
          });
        }
        return query(sql, values);
      };
      const writer = t.mock.method(db, "query", beforeCommit);
      await seed(db, {
        feeds: [feed, newFeed],
        sites: [{ id: "site_demo_primary", feedIds: [otherFeed.id] }],
        listings: [first],
      });
      writer.mock.restore();
      await seed(peer, partial);
      const freshness = await db.query(
        "SELECT oldest_listing_ingested_at FROM idx.feeds WHERE id = $1",
        [newFeed.id],
      );
      assert.deepEqual(freshness.rows, [
        { oldest_listing_ingested_at: new Date(first.ingestedAt) },
      ]);
    },
  );
  await t.test(
    "all 24 fixture identities seed, reseed identically and update without changing public IDs",
    async () => {
      await reset();
      assert.equal(fixtures.listings.length, 24);
      await seed(db, fixtures);
      const original = await snapshot();
      assert.equal(original.length, 23);
      assert.deepEqual(
        original.map((row) => row.id),
        fixtures.listings
          .filter((record) => record.source.InternetEntireListingDisplayYN)
          .map((record) => record.publicId)
          .sort(),
      );
      await seed(db, fixtures);
      assert.deepEqual(await snapshot(), original);
      const changed = cloneRecords(fixtures);
      changed.listings[0].source.ListPrice = 123456.789;
      changed.listings[0].publicId = "lst_candidate_changed";
      await seed(db, changed);
      const updated = await snapshot();
      assert.equal(updated.length, 23);
      assert.deepEqual(
        updated.map((row) => row.id),
        original.map((row) => row.id),
      );
      assert.equal(updated[0].price, "123456.789");
      assert.equal(
        (
          await db.query(
            "SELECT count(*)::int AS count FROM idx.source_mappings",
          )
        ).rows[0].count,
        24,
      );
    },
  );
  await t.test(
    "every missing required source fact rolls back the entire seed",
    async () => {
      for (const fact of [
        "ListingKey",
        "InternetAddressDisplayYN",
        "InternetEntireListingDisplayYN",
      ]) {
        await reset();
        const invalid = cloneRecords(fixtures);
        Reflect.deleteProperty(invalid.listings.at(-1)!.source, fact);
        await assert.rejects(
          seed(db, invalid),
          /Invalid source key|Missing display permission/,
        );
        for (const table of [
          "feeds",
          "sites",
          "data_licenses",
          "listings",
          "source_mappings",
        ]) {
          assert.equal(
            (await db.query(`SELECT count(*)::int AS count FROM idx.${table}`))
              .rows[0].count,
            0,
          );
        }
      }
    },
  );
  await t.test(
    "a failed reseed also restores previously committed values",
    async () => {
      await seed(db, fixtures);
      const original = await snapshot();
      const invalid = cloneRecords(fixtures);
      invalid.listings[0].source.ListPrice = 1;
      Reflect.deleteProperty(
        invalid.listings.at(-1)!.source,
        "InternetAddressDisplayYN",
      );
      await assert.rejects(
        seed(db, invalid),
        /Invalid source key|Missing display permission/,
      );
      assert.deepEqual(await snapshot(), original);
    },
  );
  await t.test(
    "explicit null is preserved for every nullable fact",
    async () => {
      await reset();
      const nullable = cloneRecords(fixtures);
      Object.assign(nullable.listings[0].source, {
        StandardStatus: null,
        ListPrice: null,
        BedroomsTotal: null,
        UnparsedAddress: null,
        City: null,
        StateOrProvince: null,
        PostalCode: null,
        Media: null,
      });
      await seed(db, nullable);
      const row = (await snapshot())[0];
      for (const fact of [
        "status",
        "price",
        "currency",
        "bedrooms",
        "address",
        "images",
      ])
        assert.equal(row[fact], null);
      assert.deepEqual(row.withheld_fields, []);
    },
  );
  await t.test(
    "exact source keys stay separate and are scoped by feed",
    async () => {
      await reset();
      const scoped = cloneRecords(fixtures);
      scoped.listings[23].source.ListingKey =
        scoped.listings[0].source.ListingKey;
      scoped.listings[1].source.ListingKey =
        scoped.listings[0].source.ListingKey.trim();
      scoped.listings[2].source.ListingKey =
        scoped.listings[0].source.ListingKey.toLowerCase();
      await seed(db, scoped);
      const mappings = (await db.query("SELECT * FROM idx.source_mappings"))
        .rows;
      for (const record of scoped.listings)
        assert.ok(
          mappings.some(
            (row) =>
              row.feed_id === record.feedId &&
              row.source_key === record.source.ListingKey &&
              row.listing_id === record.publicId,
          ),
        );
      const columns = (
        await db.query(
          "SELECT column_name FROM information_schema.columns WHERE table_schema = 'idx' AND table_name = 'listings'",
        )
      ).rows;
      assert.ok(
        !columns.some((row) =>
          ["source_key", "ListingKey", "ListPrice"].includes(row.column_name),
        ),
      );
      assert.ok(
        !Object.hasOwn(normalize(scoped.listings[0]).facts, "ListingKey"),
      );
    },
  );
  await t.test(
    "withholding, withdrawal, closed disclosures and isolated expired feed are data",
    async () => {
      await reset();
      await seed(db, fixtures);
      const rows = await snapshot();
      assert.equal(rows[1].address, null);
      assert.deepEqual(rows[1].withheld_fields, ["address"]);
      assert.ok(
        !JSON.stringify(rows[1]).includes(
          fixtures.listings[1].source.UnparsedAddress!,
        ),
      );
      assert.equal(rows[2].status, "closed");
      assert.equal(rows[2].page_blocks[0].id, "closed_information");
      assert.ok(!rows.some((row) => row.id === "lst_demo_0006"));
      assert.equal(rows[3].price, null);
      assert.equal(rows[0].price, rows[2].price);
      assert.ok(
        rows.every(
          (row) =>
            row.synthetic && row.display_blocks[0].id === "synthetic_broker",
        ),
      );
      assert.deepEqual(
        (await db.query("SELECT * FROM idx.data_licenses ORDER BY site_id"))
          .rows,
        [
          { site_id: "site_demo_other", feed_id: "feed_demo_expired" },
          { site_id: "site_demo_primary", feed_id: "feed_demo_primary" },
        ],
      );
      assert.deepEqual(
        (
          await db.query(
            "SELECT id FROM idx.feeds WHERE refreshed_at < '2001-01-01'",
          )
        ).rows,
        [{ id: "feed_demo_expired" }],
      );
    },
  );
  await t.test(
    "Site key storage accepts only scoped hashes and retains revocation",
    async () => {
      const hash = createHash("sha256").update(randomBytes(32)).digest("hex");
      await db.query(
        "INSERT INTO idx.site_secret_keys VALUES ('key_test', 'site_demo_primary', $1, ARRAY['listings:read'], NULL)",
        [hash],
      );
      await db.query(
        "UPDATE idx.site_secret_keys SET revoked_at = now() WHERE id = 'key_test'",
      );
      const row = (
        await runtime.query(
          "SELECT * FROM idx.site_secret_keys WHERE id = 'key_test'",
        )
      ).rows[0];
      assert.equal(row.secret_hash, hash);
      assert.ok(row.revoked_at);
      await assert.rejects(
        db.query(
          "INSERT INTO idx.site_secret_keys VALUES ('key_bad', 'site_demo_primary', 'unhashed', ARRAY['listings:read'], NULL)",
        ),
        { code: "23514" },
      );
      await assert.rejects(
        db.query(
          "INSERT INTO idx.site_secret_keys VALUES ('key_bad', 'site_demo_primary', $1, ARRAY['admin'], NULL)",
          [hash],
        ),
        { code: "23514" },
      );
    },
  );
});
