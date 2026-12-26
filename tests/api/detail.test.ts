import { Buffer } from "node:buffer";
import { cloneRecords } from "../property-records.ts";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { test } from "node:test";
import pg from "pg";
import type {
  DisplayBlock,
  Listing,
  ListFiltersResult,
  PinsResponse,
} from "@idx-kit/client";
import { FixtureConnector } from "@idx-kit/engine/src/connectors/fixture.ts";
import fields from "@idx-kit/engine/src/domain/reso-fields.json" with { type: "json" };
import { parseResoJson } from "@idx-kit/engine/src/domain/reso-json.ts";
import { parseFeedSettings } from "@idx-kit/engine/src/runtime/sync-feed-settings.ts";
import {
  writeListingPage,
  applyDisclosures,
  listingFeedTransaction,
  listingPageLimit,
} from "@idx-kit/engine/src/db/listings.ts";
import type { ListingChange } from "@idx-kit/engine/src/db/listings.ts";
import { repository } from "@idx-kit/engine/src/db/read.ts";
import { seed } from "@idx-kit/engine/src/db/seed.ts";
import { createApp } from "@idx-kit/engine/src/http/app.ts";
import { connectWriter } from "../sync/feed.ts";
import { workerRuntime } from "../workers/runtime.ts";
import { contract, valid, validateResponse } from "./contract.ts";
import { applyListingPage, fixtureDisclosures } from "./listing-page.ts";
import {
  keyCommand,
  preserveKeys,
  setListingRequestLimit,
  startEngine,
} from "./runtime.ts";

test("real HTTP listing and key acceptance", { timeout: 90_000 }, async (t) => {
  const directory = await mkdtemp(`${tmpdir()}/idx-api-`);
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  const restoreOriginalKeys = await preserveKeys(db);
  t.after(async () => {
    try {
      await restoreOriginalKeys();
    } finally {
      try {
        await db.end();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });
  const fixtures = await new FixtureConnector().read();
  t.afterEach(() => seed(db, fixtures));
  const key = await keyCommand(
    directory,
    "create",
    "site_demo_primary",
    "listings:read",
  );
  const other = await keyCommand(
    directory,
    "create",
    "site_demo_other",
    "listings:read",
    "other",
  );
  const limited = await keyCommand(
    directory,
    "create",
    "site_demo_primary",
    "inquiries:write,inquiries:read",
    "limited",
  );
  const secrets = [key.secret, other.secret, limited.secret];
  await setListingRequestLimit(db, key.id, 1000);
  const restoreSuiteKeys = await preserveKeys(db);
  t.afterEach(restoreSuiteKeys);
  const engine = await startEngine();
  t.after(() => engine.stop());
  const requests: { id: string; status: number; code: string }[] = [];
  const detailPath = "/api/v1/listings/{listingId}";
  const listing = "/api/v1/listings/lst_demo_0001";
  const ids = new Set<string>();
  async function request(
    path: string,
    status = 200,
    secret: string | null = key.secret,
    init: RequestInit = {},
  ) {
    const headers = new Headers(init.headers);
    if (secret !== null) headers.set("Authorization", `Bearer ${secret}`);
    headers.set("Request-Id", "untrusted-request-id");
    const response = await fetch(`http://127.0.0.1:8787${path}`, {
      ...init,
      headers,
    });
    assert.equal(response.status, status);
    const id = response.headers.get("Request-Id")!;
    assert.match(id, /^[0-9a-f-]{36}$/);
    assert.ok(!ids.has(id));
    ids.add(id);
    assert.ok(
      !Array.from(response.headers.keys()).some((name) =>
        name.startsWith("access-control-"),
      ),
    );
    const text = await response.text();
    const body = init.method === "HEAD" ? undefined : JSON.parse(text);
    const schemaPath = /^\/api\/v1\/listings\/[^/?]+/.test(path)
      ? detailPath
      : path.split("?")[0];
    validateResponse(
      schemaPath,
      response,
      body,
      init.method === "HEAD",
      init.method === "POST" ? "post" : "get",
    );
    if (status >= 400 && body) {
      assert.equal(body.status, status);
      assert.equal(body.requestId, id);
      assert.ok(!text.includes("untrusted-request-id"));
    }
    requests.push({
      id,
      status,
      code: body?.code ?? (status === 405 ? "method_not_allowed" : "ok"),
    });
    return { body, response, text };
  }
  await t.test(
    "feed pages apply ordered, scoped changes and clear unsafe data",
    async (t) => {
      assert.ok(process.env.LISTING_WRITER_DATABASE_URL);
      const writer = new pg.Client({
        connectionString: process.env.LISTING_WRITER_DATABASE_URL,
      });
      await writer.connect();
      const primary = "feed_demo_primary";
      const secondary = "feed_demo_expired";
      t.after(async () => {
        await writer.end();
        await db.query(`
        DELETE FROM idx.listings l USING idx.source_mappings m
          WHERE l.id = m.listing_id AND m.source_key LIKE 'Synthetic writer %';
        DELETE FROM idx.source_mappings WHERE source_key LIKE 'Synthetic writer %';
      `);
        await db.query(
          "UPDATE idx.feeds SET applied_disclosures=NULL WHERE id=ANY($1::text[])",
          [[primary, secondary]],
        );
      });
      const feed = fixtureDisclosures(fixtures, primary);
      const applyNotices = (disclosures = feed) =>
        listingFeedTransaction(writer, primary, () =>
          applyDisclosures(writer, primary, disclosures),
        );
      const write = (changes: ListingChange[]) =>
        applyListingPage(writer, primary, changes, {
          initialDisclosures: feed,
        });
      const sourceKey = "Synthetic writer shared key";
      const otherKey = "Synthetic writer companion key";
      const oldStreet = "999 Synthetic Writer Way";
      const oldPhoto = "https://images.example.invalid/old-writer-photo.svg";
      const newPhoto = "https://images.example.invalid/new-writer-photo.svg";
      const revision = (number: number) =>
        `2026-11-02T00:00:00.${String(number).padStart(6, "0")}Z`;
      const upsert = (sourceKey: string, number: number) => ({
        kind: "upsert" as const,
        sourceKey,
        revision: revision(number),
        listing: cloneRecords(fixtures.listings[0]),
      });
      const identity = async (feed: string, source: string) => {
        const { rows } = await db.query(
          "SELECT listing_id FROM idx.source_mappings WHERE feed_id=$1 AND source_key=$2",
          [feed, source],
        );
        assert.equal(rows.length, 1);
        return String(rows[0].listing_id);
      };
      const stored = async (id: string) =>
        (await db.query("SELECT * FROM idx.listings WHERE id=$1", [id])).rows;
      const search = () => request("/api/v1/listings?limit=50");
      const media = (
        { url, alt }: { url: string; alt?: string },
        order = 0,
      ) => ({
        MediaURL: url,
        ShortDescription: alt,
        MediaCategory: "Photo",
        Permission: "IDX",
        Order: order,
      });
      const original = upsert(sourceKey, 1);
      original.listing.source.UnparsedAddress! = oldStreet;
      original.listing.source.Media = [
        media({ url: oldPhoto, alt: oldStreet }),
      ];
      original.listing.ingestedAt = "2026-11-01T00:01:00Z";
      await write([original, upsert(otherKey, 1)]);
      await applyListingPage(writer, secondary, [upsert(sourceKey, 1)], {
        initialDisclosures: fixtureDisclosures(fixtures, secondary),
      });
      const id = await identity(primary, sourceKey);
      const second = await identity(secondary, sourceKey);
      const companion = await identity(primary, otherKey);
      const detail = `/api/v1/listings/${id}`;
      assert.notEqual(id, second);
      const secondFacts = await stored(second);
      assert.ok((await request(detail)).text.includes(oldPhoto));

      const replacement = upsert(sourceKey, 2);
      replacement.listing.source.ListPrice = 123456.78;
      replacement.listing.source.UnparsedAddress! = "1000 Synthetic Writer Way";
      replacement.listing.source.Media = [
        media({ url: newPhoto, alt: "New photo" }),
      ];
      replacement.listing.blocks[0].text = oldStreet;
      await write([replacement, original]);
      await write([replacement]);
      await write([original]);
      for (const value of [
        JSON.stringify(await stored(id)),
        (await request(detail)).text,
        (await search()).text,
      ]) {
        assert.ok(!value.includes(oldStreet));
        assert.ok(!value.includes(oldPhoto));
        assert.ok(value.includes(newPhoto));
      }
      const updated = (await request(detail)).body.data;
      assert.equal(updated.address.line1, "1000 Synthetic Writer Way");
      assert.equal(updated.price.amount, "123456.78");
      assert.deepEqual(await stored(second), secondFacts);
      assert.equal(
        (await search()).body.display.freshness.ingestedAt,
        new Date(fixtures.listings[0].ingestedAt).toISOString(),
      );

      const unknown = (
        await request("/api/v1/listings/lst_missing_writer", 404)
      ).body;
      const publicAbsent = async (hiddenId: string) => {
        const { body } = await request(`/api/v1/listings/${hiddenId}`, 404);
        assert.deepEqual(
          { ...body, requestId: "" },
          { ...unknown, requestId: "" },
        );
        assert.ok(
          !(await search()).body.data.some(
            (item: Listing) => item.id === hiddenId,
          ),
        );
      };
      const absent = async (hiddenId: string) => {
        await publicAbsent(hiddenId);
        assert.deepEqual(await stored(hiddenId), []);
      };
      for (const [index, kind] of [
        "withdrawn",
        "deleted",
        "upsert",
        "sold",
      ].entries()) {
        const liveRevision = 3 + index * 2;
        const live = upsert(sourceKey, liveRevision);
        const hidden = upsert(sourceKey, liveRevision + 1);
        hidden.listing.source.InternetEntireListingDisplayYN =
          kind !== "upsert";
        if (kind === "sold") hidden.listing.source.StandardStatus = "closed";
        await write([live]);
        await request(detail);
        await write([
          kind === "withdrawn" || kind === "deleted"
            ? { ...hidden, kind }
            : hidden,
          live,
        ]);
        await absent(id);
        await write([live]);
        await absent(id);
        assert.equal(await identity(primary, sourceKey), id);
      }
      const restored = upsert(sourceKey, 11);
      restored.listing.source.UnparsedAddress! = oldStreet;
      await write([restored]);
      assert.equal((await request(detail)).body.data.id, id);
      assert.equal(
        (await request("/api/v1/listings/lst_demo_0003")).body.data.status,
        "closed",
      );

      const unsafe = upsert(sourceKey, 12);
      unsafe.listing.source.UnparsedAddress = null;
      unsafe.listing.source.InternetAddressDisplayYN = false;
      unsafe.listing.source.BedroomsTotal = -1;
      const result = await write([
        unsafe,
        { kind: "deleted", sourceKey: otherKey, revision: revision(12) },
        upsert("Synthetic writer valid sibling", 12),
        upsert("", 12),
      ]);
      assert.deepEqual(result.rejected, [
        { index: 0, code: "invalid_change", hidden: true },
        { index: 3, code: "invalid_key", hidden: false },
      ]);
      await absent(id);
      await absent(companion);
      const sibling = await identity(primary, "Synthetic writer valid sibling");
      await request(`/api/v1/listings/${sibling}`);
      await assert.rejects(
        write(Array(listingPageLimit + 1).fill(restored)),
        /Listing page too large/,
      );
      await assert.rejects(writer.query("SELECT * FROM idx.inquiries"), {
        code: "42501",
      });
      await assert.rejects(
        writer.query("UPDATE idx.feeds SET property_url=NULL"),
        { code: "42501" },
      );

      const remove = (sourceKey: string, number: number) => ({
        kind: "withdrawn" as const,
        sourceKey,
        revision: revision(number),
      });
      const special = upsert("Synthetic writer unique detail", 1);
      special.listing.source.GarageYN = true;
      await write([special]);
      await writer.query("SELECT idx.refresh_search_detail_catalog($1)", [
        primary,
      ]);
      const hasGarage = async () => {
        const { body } = await request("/api/v1/filters");
        const result: ListFiltersResult = body;
        return result.data.some((item) => item.field === "GarageYN");
      };
      assert.equal(await hasGarage(), true);
      await write([remove(special.sourceKey, 2)]);
      assert.equal(await hasGarage(), false);

      const publicDetail = (id: string) => request(`/api/v1/listings/${id}`);
      const searchItem = async (id: string) => {
        const result = (await search()).body.data.find(
          (item: Listing) => item.id === id,
        );
        assert.ok(result);
        return result as Listing;
      };
      const hiddenAddress = (sourceKey: string, number: number) => {
        const change = upsert(sourceKey, number);
        change.listing.source.UnparsedAddress = null;
        change.listing.source.InternetAddressDisplayYN = false;
        return change;
      };

      await t.test(
        "off-market, empty, and missing feed statuses hide listings",
        async () => {
          const key = "Synthetic writer removal statuses";
          const statuses = [
            "Canceled",
            "Closed",
            "Delete",
            "Expired",
            "Incomplete",
            "Withdrawn",
            "Deleted",
            "Sold",
            "Hold",
            "",
            null,
            undefined,
          ];
          for (const [index, status] of statuses.entries()) {
            const live = upsert(key, index * 2 + 1);
            const removed = upsert(key, index * 2 + 2);
            if (status === undefined) {
              Reflect.deleteProperty(removed.listing.source, "StandardStatus");
            } else {
              removed.listing.source.StandardStatus = status;
            }
            await write([live]);
            const id = await identity(primary, key);
            assert.equal((await publicDetail(id)).body.data.status, "active");
            assert.equal((await searchItem(id)).status, "active");
            assert.deepEqual((await write([removed])).rejected, []);
            await absent(id);
            if (status === "Hold") {
              await write([live]);
              await absent(id);
              await write([upsert(key, index * 2 + 3)]);
              const restored = (await publicDetail(id)).body.data;
              assert.equal(restored.id, id);
              assert.equal(restored.status, "active");
            }
          }
        },
      );

      await t.test("all four on-market statuses stay visible", async () => {
        const key = "Synthetic writer on-market statuses";
        const statuses = [
          "Active",
          "Active Under Contract",
          "Coming Soon",
          "Pending",
        ];
        for (const [index, status] of statuses.entries()) {
          const change = upsert(key, index + 1);
          change.listing.source.StandardStatus = status;
          assert.deepEqual((await write([change])).rejected, []);
          const id = await identity(primary, key);
          const expected = status.toLowerCase();
          assert.equal((await publicDetail(id)).body.data.status, expected);
          assert.equal((await searchItem(id)).status, expected);
        }
      });

      await t.test("fixtures retain their own status rules", async () => {
        const record = cloneRecords(fixtures.listings[0]);
        record.publicId = "lst_writer_fixture_delete";
        record.source.ListingKey = "Synthetic writer fixture delete";
        record.source.StandardStatus = "closed";
        const batch = { feeds: [], sites: [], listings: [record] };
        await seed(db, batch);
        assert.equal(
          (await publicDetail(record.publicId)).body.data.status,
          "closed",
        );
        record.source.StandardStatus = "Unrecognized";
        await seed(db, batch);
        assert.equal(
          (await publicDetail(record.publicId)).body.data.status,
          "Unrecognized",
        );
        assert.equal(
          (await searchItem(record.publicId)).status,
          "Unrecognized",
        );
        record.source.StandardStatus = "Delete";
        await seed(db, batch);
        await absent(record.publicId);
      });

      await t.test(
        "feed photos are checked individually within the first 128 entries",
        async () => {
          const key = "Synthetic writer photo validation";
          const open = upsert(key, 1);
          Object.assign(open.listing.source, {
            Media: [
              media({ url: newPhoto, alt: oldStreet }),
              media({
                url: `/media/${encodeURIComponent(oldStreet)}${"x".repeat(2048)}.svg`,
              }),
              null,
            ],
          });
          assert.deepEqual((await write([open])).rejected, []);
          const id = await identity(primary, key);
          assert.deepEqual((await publicDetail(id)).body.data.images, [
            { url: newPhoto, alt: oldStreet },
          ]);

          const many = upsert(key, 2);
          const photos = Array.from({ length: 130 }, (_, index) => ({
            url: `/media/synthetic-${index}.svg`,
            alt: `Property photo ${index}`,
          }));
          many.listing.source.Media = photos.map(media);
          assert.deepEqual((await write([many])).rejected, []);
          assert.deepEqual((await searchItem(id)).images, photos.slice(0, 128));

          const malformed = upsert(key, 3);
          Object.assign(malformed.listing.source, {
            Media: media({ url: newPhoto }),
          });
          assert.deepEqual((await write([malformed])).rejected, []);
          assert.equal((await publicDetail(id)).body.data.images, null);
        },
      );

      await t.test(
        "equal revisions keep the most restrictive address permission in either order",
        async () => {
          for (const [index, [reverse, samePage]] of [
            [false, false],
            [true, false],
            [false, true],
            [true, true],
          ].entries()) {
            const key = `Synthetic writer tied address ${index}`;
            const open = upsert(key, 1);
            open.listing.source.UnparsedAddress! = oldStreet;
            open.listing.source.Media = [
              media({ url: oldPhoto, alt: oldStreet }),
            ];
            if (samePage) open.listing.withheldFields = ["bedrooms", "price"];
            const closed = hiddenAddress(key, 1);
            const changes = reverse ? [closed, open] : [open, closed];
            if (samePage) await write(changes);
            else {
              for (const change of changes) await write([change]);
            }
            const id = await identity(primary, key);
            const [row] = await stored(id);
            assert.equal(row.address, null);
            assert.deepEqual(row.images, []);
            assert.ok(row.withheld_fields.includes("address"));
            for (const item of [
              (await publicDetail(id)).body.data,
              await searchItem(id),
            ]) {
              assert.equal(item.address, null);
              assert.deepEqual(item.images, []);
              assert.ok(item.withheldFields.includes("address"));
            }
          }
        },
      );

      await t.test(
        "property photos are cleared when a feed withholds the address",
        async () => {
          const key = "Synthetic writer photo permissions";
          const open = upsert(key, 1);
          open.listing.source.UnparsedAddress! = oldStreet;
          const encoded = encodeURIComponent(oldStreet);
          const reference = { url: `/media/${encoded}.svg`, alt: "Side view" };
          const photos = [{ url: newPhoto, alt: oldStreet }, reference];
          const blanks = [
            { url: "/media/blank.svg", alt: "" },
            { url: "/media/spaces.svg", alt: " ".repeat(1025) },
            { url: "/media/missing.svg" },
          ];
          const generic = ({ url }: { url: string }) => ({
            url,
            alt: "Property photo",
          });
          open.listing.source.Media = [...photos, ...blanks].map(media);
          assert.deepEqual((await write([open])).rejected, []);
          const id = await identity(primary, key);
          const expected = [...photos, ...blanks.map(generic)];
          assert.deepEqual((await searchItem(id)).images, expected);
          assert.deepEqual((await publicDetail(id)).body.data.images, expected);

          const hidden = upsert(key, 2);
          hidden.listing.source.InternetAddressDisplayYN = false;
          hidden.listing.source.UnparsedAddress! = oldStreet;
          hidden.listing.source.Media = photos.map(media);
          assert.deepEqual((await write([hidden])).rejected, []);
          const [row] = await stored(id);
          assert.deepEqual(row.images, []);
          assert.deepEqual((await searchItem(id)).images, []);
          assert.deepEqual((await publicDetail(id)).body.data.images, []);

          const unknownKey = `${key} unknown street`;
          const unknownStreet = hiddenAddress(unknownKey, 1);
          unknownStreet.listing.source.Media = [media(reference)];
          assert.deepEqual((await write([unknownStreet])).rejected, []);
          const unknownId = await identity(primary, unknownKey);
          assert.deepEqual((await searchItem(unknownId)).images, []);
          assert.deepEqual(
            (await publicDetail(unknownId)).body.data.images,
            [],
          );
        },
      );

      await t.test(
        "search and detail hide photos left in a stored row with a withheld address",
        async () => {
          const id = "lst_writer_legacy_photos";
          await db.query(
            `WITH copied AS (
              INSERT INTO idx.listings
                (id, synthetic, status, price, currency, bedrooms, images,
                 withheld_fields, entire_listing_display, display_blocks,
                 page_blocks, source_updated_at, ingested_at)
              SELECT $1, synthetic, status, price, currency, bedrooms, images,
                ARRAY['address'], true, display_blocks, page_blocks,
                source_updated_at, ingested_at
              FROM idx.listings WHERE id = 'lst_demo_0001'
              RETURNING id, source_updated_at
            )
            INSERT INTO idx.source_mappings (feed_id, source_key, listing_id, source_revision)
            SELECT $2, $3, id, source_updated_at FROM copied`,
            [id, primary, "Synthetic writer legacy photos"],
          );
          const [row] = await stored(id);
          assert.deepEqual(
            row.images,
            fixtures.listings[0].source.Media?.map(
              ({ MediaURL, ShortDescription }) => ({
                url: MediaURL,
                alt: ShortDescription,
              }),
            ),
          );
          for (const item of [
            (await publicDetail(id)).body.data,
            await searchItem(id),
          ]) {
            assert.deepEqual(item.withheldFields, ["address"]);
            assert.deepEqual(item.images, []);
          }
        },
      );

      await t.test(
        "approved disclosures replace legacy blocks and ignore carried property photos",
        async () => {
          const key = "Synthetic writer legacy disclosure";
          const open = upsert(key, 1);
          open.listing.source.UnparsedAddress! =
            "998 Imaginary Disclosure Road";
          open.listing.source.Media = [
            media({ url: oldPhoto, alt: "Old photo" }),
          ];
          await write([open]);
          const id = await identity(primary, key);
          const stale = {
            ...open.listing.blocks[0],
            text: `Disclosure with ${open.listing.source.UnparsedAddress!} and ${oldPhoto}`,
            image: { url: oldPhoto, alt: open.listing.source.UnparsedAddress! },
          };
          await db.query(
            "UPDATE idx.listings SET display_blocks=$2, page_blocks=$2 WHERE id=$1",
            [id, JSON.stringify([stale])],
          );
          await db.query("UPDATE idx.feeds SET display_blocks=$2 WHERE id=$1", [
            primary,
            JSON.stringify([...feed.approvedFeedBlocks, stale]),
          ]);
          const replacement = hiddenAddress(key, 2);
          const notice = {
            ...open.listing.blocks[0],
            id: "synthetic_page_notice",
            text: "Synthetic property information.  Keep the spacing!",
          };
          replacement.listing.blocks = [stale];
          replacement.listing.pageBlocks = [{ ...stale, id: notice.id }];
          await applyNotices({ ...feed, approvedPageBlocks: [notice] });
          assert.deepEqual((await write([replacement])).rejected, []);
          const feedRow = await db.query(
            "SELECT display_blocks FROM idx.feeds WHERE id=$1",
            [primary],
          );
          const empty = await request("/api/v1/listings?city=No%20Such%20City");
          assert.deepEqual(empty.body.data, []);
          assert.deepEqual(empty.body.display.blocks, feed.approvedFeedBlocks);
          const { body } = await publicDetail(id);
          assert.deepEqual(
            body.data.display.blocks,
            feed.approvedListingBlocks,
          );
          assert.deepEqual(body.display.blocks, [
            ...feed.approvedFeedBlocks,
            notice,
          ]);
          for (const payload of [
            feedRow.rows,
            await stored(id),
            (await publicDetail(id)).body,
            (await search()).body,
          ]) {
            const text = JSON.stringify(payload);
            assert.ok(!text.includes(oldPhoto));
            assert.ok(!text.includes(open.listing.source.UnparsedAddress!));
          }
        },
      );

      await t.test(
        "search uses one snapshot when a writer replaces disclosures mid-request",
        async (t) => {
          const reader = new pg.Client({
            connectionString: process.env.RUNTIME_DATABASE_URL,
          });
          await reader.connect();
          t.after(() => reader.end());
          const app = createApp(
            repository(reader),
            contract,
            "snapshot-test",
            () => {},
          );
          const query = reader.query.bind(reader);
          let afterFeeds: (() => Promise<void>) | undefined;
          const counted = t.mock.method(
            reader,
            "query",
            async (sql: string, values: unknown[]) => {
              const result = await query(sql, values);
              if (sql.includes("oldest_listing_ingested_at") && afterFeeds) {
                const commit = afterFeeds;
                afterFeeds = undefined;
                await commit();
              }
              return result;
            },
          );
          for (const empty of [false, true]) {
            const key = `Synthetic writer search snapshot ${empty}`;
            const open = upsert(key, 1);
            open.listing.source.UnparsedAddress! = oldStreet;
            await write([open]);
            const id = await identity(primary, key);
            const stale = {
              ...feed.approvedFeedBlocks[0],
              text: `${oldStreet} ${oldPhoto}`,
            };
            await applyNotices({ ...feed, approvedFeedBlocks: [stale] });
            afterFeeds = async () => {
              const change = empty ? upsert(key, 2) : hiddenAddress(key, 2);
              if (empty) change.listing.source.City = "Imaginary Snapshot City";
              await applyNotices();
              await write([change]);
            };
            const path = empty
              ? "/api/v1/listings?city=Imaginary%20Snapshot%20City"
              : "/api/v1/listings?limit=50";
            counted.mock.resetCalls();
            const response = await app.request(path, {
              headers: { Authorization: `Bearer ${secrets[0]}` },
            });
            assert.equal(response.status, 200);
            assert.equal(counted.mock.callCount(), 5);
            const earlier = await response.json();
            validateResponse("/api/v1/listings", response, earlier);
            assert.equal(afterFeeds, undefined);
            assert.ok(
              earlier.display.blocks.some(
                (block: DisplayBlock) => block.text === stale.text,
              ),
            );
            const later = (await request(path)).body;
            assert.ok(!JSON.stringify(later).includes(stale.text));
            if (empty) {
              assert.deepEqual(earlier.data, []);
              assert.deepEqual(
                later.data.map((item: Listing) => item.id),
                [id],
              );
            } else {
              assert.equal(
                earlier.data.find((item: Listing) => item.id === id).address
                  .line1,
                oldStreet,
              );
              assert.equal(
                later.data.find((item: Listing) => item.id === id).address,
                null,
              );
            }
          }
        },
      );

      await t.test(
        "a connection dropped during search returns 503 and the Node engine recovers",
        { skip: workerRuntime },
        async (t) => {
          const observer = new pg.Client({
            connectionString: process.env.RUNTIME_DATABASE_URL,
          });
          await observer.connect();
          t.after(() => observer.end());
          await db.query("BEGIN");
          try {
            await db.query("LOCK TABLE idx.feeds IN ACCESS EXCLUSIVE MODE");
            const pending = request("/api/v1/listings", 503);
            void pending.catch(() => {});
            let terminated = false;
            for (let attempt = 0; attempt < 100; attempt++) {
              const { rows } = await observer.query(`
                SELECT pg_terminate_backend(pid, 500) AS terminated
                FROM pg_stat_activity
                WHERE usename = current_user AND pid <> pg_backend_pid()
                  AND query LIKE '%oldest_listing_ingested_at%'
                  AND wait_event_type = 'Lock'
              `);
              if (rows.length) {
                terminated = rows[0].terminated;
                break;
              }
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
            assert.ok(
              terminated,
              "The active search connection was terminated",
            );
            assert.equal((await pending).body.code, "service_unavailable");
          } finally {
            await db.query("ROLLBACK");
          }
          await search();
        },
      );

      await t.test(
        "a hold removes the listing row and still allows inquiries",
        async () => {
          const key = "Synthetic writer unreadable revision";
          await write([upsert(key, 1)]);
          const id = await identity(primary, key);
          const newer = upsert(key, 2);
          const bad = { ...remove(key, 0), revision: "unreadable" };
          assert.deepEqual((await write([newer, bad])).rejected, [
            { index: 1, code: "invalid_revision", hidden: true },
          ]);
          await write([newer]);
          await publicAbsent(id);
          const { body } = await request(
            "/api/v1/inquiries",
            201,
            limited.secret,
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Idempotency-Key": `"${randomUUID()}"`,
              },
              body: JSON.stringify({
                listingId: id,
                visitor: {
                  name: "Synthetic Visitor",
                  email: "visitor@example.invalid",
                },
                message: "Synthetic inquiry about a held home.",
                context: { pagePath: `/properties/${id}` },
              }),
            },
          );
          const kept = await db.query(
            "DELETE FROM idx.inquiries WHERE id=$1 AND listing_id=$2",
            [body.data.id, id],
          );
          assert.equal(kept.rowCount, 1);
          assert.deepEqual(await stored(id), []);
          const result = await db.query(
            `SELECT held_at, to_char(source_revision AT TIME ZONE 'UTC',
              'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS revision
            FROM idx.source_mappings WHERE listing_id=$1`,
            [id],
          );
          assert.ok(result.rows[0].held_at);
          assert.equal(result.rows[0].revision, newer.revision);
        },
      );

      await t.test(
        "an oversized indexed city cannot roll back a sibling removal",
        async () => {
          const badKey = "Synthetic writer oversized city";
          const removeKey = "Synthetic writer city sibling";
          await write([upsert(badKey, 1), upsert(removeKey, 1)]);
          const badId = await identity(primary, badKey);
          const siblingId = await identity(primary, removeKey);
          const bad = upsert(badKey, 2);
          bad.listing.source.City = randomBytes(8192).toString("hex");
          assert.deepEqual(
            (await write([bad, remove(removeKey, 2)])).rejected,
            [{ index: 0, code: "invalid_change", hidden: true }],
          );
          await absent(badId);
          await absent(siblingId);
        },
      );

      await t.test(
        "applying invalid configured disclosures preserves stored listings",
        async () => {
          const key = "Synthetic writer invalid disclosure";
          const cases = [
            { approvedFeedBlocks: [] },
            { approvedListingBlocks: [] },
            {
              approvedPageBlocks: [{ ...feed.approvedFeedBlocks[0], text: "" }],
            },
          ];
          await write([upsert(key, 1)]);
          const id = await identity(primary, key);
          const before = await stored(id);
          for (const blocks of cases) {
            await assert.rejects(applyNotices({ ...feed, ...blocks }));
            assert.deepEqual(await stored(id), before);
          }
        },
      );

      await t.test(
        "legacy long source keys can be reseeded, updated, and removed",
        async () => {
          const key = "Synthetic writer " + "x".repeat(1025);
          const record = cloneRecords(fixtures.listings[0]);
          record.publicId = "lst_writer_legacy_key";
          record.source.ListingKey = key;
          await db.query(
            `WITH copied AS (
            INSERT INTO idx.listings
            SELECT (jsonb_populate_record(NULL::idx.listings, to_jsonb(l) || jsonb_build_object('id', $1::text))).*
            FROM idx.listings l WHERE id='lst_demo_0001'
            RETURNING id, source_updated_at
          )
          INSERT INTO idx.source_mappings (feed_id, source_key, listing_id, source_revision)
          SELECT $2, $3, id, source_updated_at FROM copied`,
            [record.publicId, primary, key],
          );
          record.source.ListPrice = 123000;
          await seed(db, { feeds: [], sites: [], listings: [record] });
          assert.equal((await stored(record.publicId))[0].price, "123000");
          const update = upsert(key, 1);
          update.listing.source.ListPrice = 124000;
          assert.deepEqual((await write([update])).rejected, []);
          assert.equal(
            (await publicDetail(record.publicId)).body.data.price.amount,
            "124000",
          );
          assert.equal(
            (await searchItem(record.publicId)).price?.amount,
            "124000",
          );
          await write([remove(key, 2)]);
          await absent(record.publicId);
        },
      );

      await t.test(
        "two restricted writers serialize concurrent pages for the same feed",
        async (t) => {
          const peer = new pg.Client({
            connectionString: process.env.LISTING_WRITER_DATABASE_URL,
          });
          await peer.connect();
          t.after(() => peer.end());
          const key = "Synthetic writer concurrent updates";
          await write([upsert(key, 1)]);
          const id = await identity(primary, key);
          const peerPid = (await peer.query("SELECT pg_backend_pid() AS pid"))
            .rows[0].pid;
          let committing!: () => void;
          let release!: () => void;
          const commit = new Promise<void>((resolve) => {
            committing = resolve;
          });
          const released = new Promise<void>((resolve) => {
            release = resolve;
          });
          const query = writer.query.bind(writer);
          t.mock.method(
            writer,
            "query",
            async (sql: string, values?: unknown[]) => {
              if (sql === "COMMIT") {
                committing();
                await released;
              }
              return query(sql, values);
            },
          );
          const first = write([remove(key, 3)]);
          await Promise.race([commit, first]);
          const second = applyListingPage(peer, primary, [upsert(key, 2)]);
          try {
            let waiting = false;
            for (let attempt = 0; attempt < 100; attempt++) {
              const result = await db.query(
                "SELECT 1 FROM pg_locks WHERE pid=$1 AND locktype='advisory' AND NOT granted",
                [peerPid],
              );
              if (result.rowCount) {
                waiting = true;
                break;
              }
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
            assert.ok(waiting, "The second writer must wait on the feed lock");
            await publicDetail(id);
          } finally {
            release();
            await Promise.all([first, second]);
          }
          await absent(id);
        },
      );
    },
  );
  await t.test(
    "anonymous discovery advertises only implemented capabilities and exact release contract",
    async () => {
      const { body } = await request("/api", 200, null);
      assert.equal(body.data.engineVersion, "0.1.0");
      assert.deepEqual(body.data.supportedVersions, [
        {
          major: "v1",
          contractVersion: "1.10.0",
          capabilities: [
            "listingSearch",
            "listingSearchFirstPhoto",
            "listingFilters",
            "listingPins",
            "listingDetail",
            "displayRulesV1",
            "inquiryCreate",
            "inquiryForms",
            "inquiryReceipt",
          ],
        },
      ]);
      const discovery = contract.paths["/api"].get.responses["200"];
      const example = discovery.content["application/json"].examples.demo.value;
      const { supportedVersions } =
        contract.components.schemas.DiscoveryResponse.properties.data
          .properties;
      const reportedVersion = body.data.supportedVersions[0].contractVersion;
      assert.equal(
        example.data.supportedVersions[0].contractVersion,
        reportedVersion,
      );
      assert.deepEqual(
        supportedVersions.items.properties.contractVersion.examples,
        [reportedVersion],
      );
      assert.deepEqual(
        (await request("/api/v1/openapi.json", 200, null)).body,
        contract,
      );
    },
  );
  await t.test(
    "detail translates facts, ordered display and feed freshness without private columns",
    async () => {
      const good = await request(listing);
      assert.equal(good.body.data.id, "lst_demo_0001");
      assert.deepEqual(good.body.data.price, {
        amount: "425000.00",
        currency: "USD",
      });
      assert.equal(good.body.data.bedrooms, 1);
      assert.equal(good.body.data.synthetic, true);
      assert.equal(good.body.data.display.blocks[0].id, "synthetic_broker");
      assert.equal(good.body.display.blocks[0].id, "synthetic_notice");
      assert.equal(
        good.body.data.display.freshness.refreshedAt,
        "2026-11-01T00:00:00.000Z",
      );
      assert.deepEqual(
        Object.keys(good.body.data).sort(),
        [
          "id",
          "synthetic",
          "status",
          "price",
          "address",
          "bedrooms",
          "details",
          "images",
          "withheldFields",
          "display",
        ].sort(),
      );
      assert.equal(
        good.response.headers.get("Cache-Control"),
        "private, no-store",
      );
      const closed = await request("/api/v1/listings/lst_demo_0003");
      assert.equal(closed.body.data.status, "closed");
      assert.deepEqual(
        closed.body.display.blocks.map((block: DisplayBlock) => block.id),
        ["synthetic_notice", "closed_information"],
      );
    },
  );
  await t.test("status and ZIP respect display rules", async (t) => {
    const listings = cloneRecords(fixtures.listings.slice(-2));
    const [first, second] = listings;
    // Allow reseeding to restore permissions after equal-revision updates.
    t.after(async () => {
      await db.query(
        "UPDATE idx.source_mappings SET source_revision = NULL WHERE feed_id = $1",
        [first.feedId],
      );
    });
    second.source.StandardStatus = "Pending";
    second.source.PostalCode = "00042";
    const save = () => seed(db, { ...fixtures, listings });
    await save();

    const read = async (path: string) =>
      (await request(path, 200, other.secret)).body;
    const choices = async () => {
      const result: ListFiltersResult = await read(
        "/api/v1/filters?choices=StandardStatus,PostalCode",
      );
      return result.data.filter(
        ({ field }) => field === "StandardStatus" || field === "PostalCode",
      );
    };
    const matches = async (field: string, ...anyOf: string[]) => {
      const filters = JSON.stringify([{ field, anyOf }]);
      const result = await read(
        "/api/v1/listings?filters=" + encodeURIComponent(filters),
      );
      return result.data.map((home: Listing) => home.id);
    };
    const both = [first.publicId, second.publicId];
    const old = "/api/v1/listings?minBedrooms=3&limit=1";
    const page = await read(old);
    assert.equal(page.data[0].id, first.publicId);
    const saved = old + "&after=" + page.meta.page.nextCursor;
    assert.equal((await read(saved)).data[0].id, second.publicId);
    const status = "StandardStatus";
    assert.deepEqual(await matches(status, "active"), [first.publicId]);
    assert.deepEqual(await matches(status, "active", "pending"), both);
    assert.deepEqual(await matches("PostalCode", "00042"), [second.publicId]);
    assert.deepEqual(await choices(), [
      {
        field: "PostalCode",
        type: "text",
        choices: ["00000", "00042"],
        tooMany: false,
      },
      {
        field: "StandardStatus",
        type: "text",
        choices: ["active", "pending"],
        tooMany: false,
      },
    ]);

    const checkMissingValues = async () => {
      for (const field of ["PostalCode", status]) {
        const filters = JSON.stringify([{ field, hasValue: true }]);
        const result = await read(
          "/api/v1/listings?filters=" + encodeURIComponent(filters),
        );
        assert.deepEqual(
          result.data.map((home: Listing) => home.id),
          [first.publicId],
        );
      }
      assert.deepEqual(
        (await choices()).map((item) => item.choices),
        [["00000"], ["active"]],
      );
    };
    second.source.PostalCode = null;
    second.source.StandardStatus = "";
    await save();
    await checkMissingValues();

    // Older stored ZIP codes can contain whitespace that imports now trim.
    await db.query(
      `UPDATE idx.listings SET status = $1,
        address = jsonb_set(address, '{postalCode}', to_jsonb($1::text))
        WHERE id = $2`,
      [" \t ", second.publicId],
    );
    await checkMissingValues();

    second.source.PostalCode = "00042";
    second.source.StandardStatus = "Pending";
    first.withheldFields = ["status"];
    second.source.InternetAddressDisplayYN = false;
    await save();
    assert.deepEqual(await matches(status, "active"), []);
    assert.deepEqual(await matches("PostalCode", "00042"), []);
    assert.deepEqual(
      (await choices()).map((item) => item.choices),
      [["00000"], ["pending"]],
    );
    assert.equal((await read(old)).data[0].id, first.publicId);
    assert.equal((await read(saved)).data[0].id, second.publicId);

    first.withheldFields = ["status", "address"];
    second.withheldFields = ["status"];
    await save();
    assert.deepEqual(await choices(), []);
  });
  await t.test("a slow count still returns the requested homes", async (t) => {
    const reader = new pg.Client({
      connectionString: process.env.RUNTIME_DATABASE_URL,
    });
    await reader.connect();
    t.after(() => reader.end());
    const app = createApp(repository(reader), contract, "count-test", () => {});
    const query = reader.query.bind(reader);
    t.mock.method(reader, "query", (sql: string, values: unknown[]) =>
      query(sql.replace("AS total FROM", "AS total, pg_sleep(3) FROM"), values),
    );
    const path = "/api/v1/listings";
    const response = await app.request(path + "?limit=1&total=true", {
      headers: { Authorization: `Bearer ${key.secret}` },
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    validateResponse(path, response, body);
    assert.equal(body.meta.total, null);
    assert.deepEqual(body.data, (await request(path + "?limit=1")).body.data);
  });
  await t.test("discover and filter only visible details", async () => {
    const listings = cloneRecords(fixtures.listings);
    for (const home of listings) {
      Reflect.deleteProperty(home.source, "ListingId");
    }
    const [first, hidden, third] = listings;
    for (const home of [first, third]) {
      Object.assign(home.source, {
        ListingId: "00042",
        GarageYN: false,
        OnMarketDate: "2025-02-28",
        UnparsedAddress: "100 Synthetic Circle",
      });
    }
    hidden.source.ListingId = "HiddenNumber";
    third.source.GarageYN = [true, false];
    await seed(db, { ...fixtures, listings });
    const catalog = "/api/v1/filters";
    await request(catalog, 401, null);
    await request(catalog, 403, limited.secret);
    await request(catalog + "?choices=a,b,c,d,e,f", 400);
    const choices = catalog + "?choices=ListingId,PrivateRemarks,Missing";
    const fieldsFor = async (secret = key.secret) => {
      const result: ListFiltersResult = (await request(choices, 200, secret))
        .body;
      return result.data.filter((item) => item.choices);
    };
    assert.deepEqual(await fieldsFor(), [
      { field: "ListingId", type: "text", choices: ["00042"], tooMany: false },
    ]);
    assert.deepEqual(await fieldsFor(other.secret), []);
    const search = (filters: unknown) =>
      "/api/v1/listings?filters=" + encodeURIComponent(JSON.stringify(filters));
    const number = { field: "ListingId", anyOf: ["00042"] };
    const path = search([number]) + "&street=100+sYn";
    const results: Listing[] = (await request(path)).body.data;
    assert.deepEqual(
      results.map((home) => home.id),
      [first.publicId, third.publicId],
    );
    assert.ok(results.every((home) => home.details?.ListingId === "00042"));
    const counted = await request(path + "&limit=1&total=true");
    const { page, total } = counted.body.meta;
    assert.equal(total, 2);
    const after = "&limit=1&after=" + page.nextCursor;
    assert.equal((await request(path + after)).body.data[0].id, third.publicId);
    const next = await request(path + after + "&total=true");
    assert.equal(next.body.meta.total, 2);
    await request(search([number]) + after, 400);
    const changed = search([{ field: "ListingId", anyOf: ["00043"] }]);
    await request(changed + "&street=100+sYn" + after, 400);
    for (const answer of [true, false]) {
      const field = "GarageYN";
      const exact = search([number, { field, is: answer }]);
      const member = search([number, { field, anyOf: [answer] }]);
      const matches = async (query: string) => {
        const homes: Listing[] = (await request(query)).body.data;
        return homes.map((home) => home.id);
      };
      assert.deepEqual(await matches(exact), answer ? [] : [first.publicId]);
      assert.deepEqual(
        await matches(member),
        answer ? [third.publicId] : [first.publicId, third.publicId],
      );
    }
    const combined = search([
      number,
      { field: "GarageYN", is: false },
      { field: "LivingArea", atLeast: "764.99", atMost: "765" },
      { field: "InteriorFeatures", anyOf: ["Other", "Built-in Features"] },
      { field: "OnMarketDate", atLeast: "2025-02-28" },
      { field: "YearBuilt", hasValue: true },
    ]);
    assert.deepEqual(
      (await request(combined)).body.data.map((home: Listing) => home.id),
      [first.publicId],
    );
    for (const query of [
      "/api/v1/listings?street=102+Hidden",
      search([{ field: "ListingId", anyOf: ["HiddenNumber"] }]),
      search([{ field: "PrivateRemarks", hasValue: true }]),
      search([{ field: "Missing", hasValue: true }]),
    ]) {
      const { body } = await request(query + "&total=true");
      assert.deepEqual(body.data, []);
      assert.equal(body.meta.total, 0);
    }
    for (const filters of [
      Array(11).fill(number),
      [{ field: "ListingId", anyOf: Array(21).fill("a") }],
      [{ field: "a".repeat(1500), hasValue: true }],
      [{ field: "OnMarketDate", atLeast: "2025-02-29" }],
      [{ ...number, is: true }],
    ])
      await request(search(filters), 400);
    await db.query(
      "UPDATE idx.feeds SET public_detail_names = array_remove(public_detail_names, 'ListingId') WHERE id = $1",
      [first.feedId],
    );
    assert.deepEqual(await fieldsFor(), []);
    assert.deepEqual((await request(path)).body.data, []);
  });
  await t.test(
    "details follow feed permissions, listing permissions and licenses",
    async () => {
      const [home, hidden] = cloneRecords(fixtures.listings);
      const existingFacts = new Set([
        "ListPrice",
        "StandardStatus",
        "BedroomsTotal",
        ...fields.addressFacts,
      ]);
      const scalars = [...fields.shown, ...fields.shownUnlessAddressWithheld];
      const records = {
        GreenBuildingVerifications: [{ GreenVerificationYear: 2026 }],
        OpenHouses: [{ OpenHouseType: "Public", OpenHouseDate: "2027-01-02" }],
        PowerProduction: [{ PowerProductionType: "Solar" }],
        Rooms: [{ RoomType: "Living Room", RoomArea: 250 }],
        UnitTypes: [{ UnitTypeBedsTotal: 2 }],
      };
      const privateDetails = Object.fromEntries(
        [...fields.agentOnly, "LocalGardenLabel", "HistoryTransactional"].map(
          (name) => [name, `Synthetic restricted ${name}`],
        ),
      );
      const wideNumber = "9007199254740993.1200";
      home.source = {
        ...Object.fromEntries(
          scalars.map((name) => [name, `Synthetic ${name}`]),
        ),
        ...home.source,
        ...privateDetails,
        ...records,
        Rooms: [
          { ...records.Rooms[0], LocalNote: "Synthetic nested private note" },
        ],
        TaxAssessedValue: parseResoJson(wideNumber),
      };
      const { City, PostalCity, PostalCode, UnparsedAddress } = Object.assign(
        hidden.source,
        {
          City: "Synthetic Withheld City",
          PostalCity: "Synthetic Withheld Postal City",
          PostalCode: "01000-0000",
          LocalGardenLabel: "Synthetic withheld local label",
        },
      );
      await seed(db, { ...fixtures, listings: [home, hidden] });
      const detail = await request(listing);
      const searchPath = "/api/v1/listings?limit=50";
      const search = await request(searchPath);
      const expected = Object.fromEntries(
        scalars
          .filter((name) => !existingFacts.has(name))
          .map((name) => [name, home.source[name]]),
      );
      assert.deepEqual(detail.body.data.details, {
        ...expected,
        ...records,
        TaxAssessedValue: Number(wideNumber),
      });
      assert.ok(detail.text.includes(wideNumber));
      const card = (body: { data: Listing[] }, id = home.publicId) =>
        body.data.find((item) => item.id === id);
      const cardNames = [
        "ListingId",
        "BathroomsTotalInteger",
        "BathroomsFull",
        "BathroomsHalf",
        "LivingArea",
        "LivingAreaUnits",
        "LotSizeArea",
        "LotSizeUnits",
        "PropertyType",
        "PropertySubType",
        "YearBuilt",
        "ListAgentFullName",
        "ListOfficeName",
        "ListOfficePhone",
        "AttributionContact",
      ];
      assert.deepEqual(
        card(search.body)?.details,
        Object.fromEntries(cardNames.map((name) => [name, expected[name]])),
      );
      for (const value of [
        ...Object.values(privateDetails),
        "Synthetic nested private note",
      ]) {
        assert.ok(!detail.text.includes(value));
        assert.ok(!search.text.includes(value));
      }
      const unlicensed = await request(listing, 404, other.secret);
      assert.ok(!unlicensed.text.includes("Synthetic restricted"));
      assert.equal(
        card((await request(searchPath, 200, other.secret)).body),
        undefined,
      );

      const settings = {
        feedId: home.feedId,
        propertyUrl: "https://synthetic.example.invalid/Property",
        synthetic: true,
        disclosures: fixtureDisclosures(fixtures, home.feedId),
      };
      for (const name of [...fields.agentOnly, "City", "HistoryTransactional"])
        assert.throws(
          () => parseFeedSettings({ ...settings, details: { show: [name] } }),
          { message: `Cannot show detail "${name}".` },
        );
      assert.throws(
        () =>
          parseFeedSettings({ ...settings, details: { hide: ["YearBuiltt"] } }),
        { message: /YearBuiltt/ },
      );
      const hiddenResponse = await request(
        `/api/v1/listings/${hidden.publicId}`,
      );
      assert.equal(hiddenResponse.body.data.address, null);
      assert.equal(card(search.body, hidden.publicId)?.address, null);
      for (const value of [
        City,
        PostalCity,
        PostalCode,
        UnparsedAddress,
        hidden.source.LocalGardenLabel,
      ]) {
        assert.ok(typeof value === "string");
        assert.ok(!(hiddenResponse.text + search.text).includes(value));
      }

      Object.assign(home.source, {
        PrivateRemarks: "Synthetic malformed private\0",
        AttributionContact: "Synthetic malformed public\ud800",
        Rooms: [
          {
            ...records.Rooms[0],
            RoomDescription: "Synthetic malformed room\0",
          },
        ],
        ["Synthetic malformed name\udfff"]: "Synthetic valid value",
      });
      await seed(db, { ...fixtures, listings: [home] });
      const {
        rows: [stored],
      } = await db.query(
        `SELECT property_details::text AS details FROM idx.listings WHERE id=$1`,
        [home.publicId],
      );
      assert.doesNotMatch(stored.details, /Synthetic malformed/);
      const cleanDetail = (await request(listing)).body.data.details;
      assert.equal(cleanDetail.BathroomsTotalInteger, 1);
      assert.equal(cleanDetail.AttributionContact, undefined);
      assert.deepEqual(cleanDetail.Rooms, records.Rooms);
      const cleanCard = card((await request(searchPath)).body)?.details;
      assert.equal(cleanCard?.BathroomsTotalInteger, 1);
      assert.equal(cleanCard?.AttributionContact, undefined);

      await db.query(
        "UPDATE idx.feeds SET public_detail_names=NULL WHERE id=$1",
        [home.feedId],
      );
      assert.equal((await request(listing)).body.data.details, undefined);
      assert.equal(card((await request(searchPath)).body)?.details, undefined);
    },
  );

  await t.test(
    "required-fact negative control and required-header controls reject broken responses",
    async () => {
      const good = await request(listing);
      const broken = structuredClone(good.body);
      delete broken.data.price;
      assert.throws(
        () => validateResponse(detailPath, good.response, broken),
        /required/,
      );
      for (const header of ["Request-Id", "Cache-Control"]) {
        const headers = new Headers(good.response.headers);
        headers.delete(header);
        assert.throws(
          () =>
            validateResponse(
              detailPath,
              new Response(null, { headers }),
              good.body,
            ),
          /Required header/,
        );
      }
    },
  );
  await t.test("map bounds, display notices and live visibility", async (t) => {
    const search = "/api/v1/listings";
    const pins = "/api/v1/pins";
    await request(search + "/pins", 404);
    const box = "?bounds=10,20,11,21";
    const wide = "?bounds=-180,-90,180,90";
    const points = [
      [10, 20],
      [11, 21],
      [10.000001, 20.5],
      [10.999999, 20.5],
      [10.5, 20.000001],
      [10.5, 20.999999],
      [9.9999999, 20.5],
      [11.0000001, 20.5],
      [10.5, 19.9999999],
      [10.5, 21.0000001],
      [179, 20],
      [-179, 20],
      [181, 20],
      [10, -91],
      ["10", 20],
      [10, true],
      [10, [20]],
      [10, null],
      [10, 20],
    ];
    const homes = points.map(([Longitude, Latitude], i) => {
      const home = cloneRecords(fixtures.listings[0]);
      home.publicId = "lst_map_" + String(i).padStart(3, "0");
      Object.assign(home.source, {
        ListingKey: home.publicId,
        Longitude,
        Latitude,
        GarageYN: i === 0,
      });
      return home;
    });
    homes[0].pageBlocks = fixtures.listings[2].pageBlocks;
    homes[18].source.InternetAddressDisplayYN = false;
    t.after(async () => {
      await db.query(
        "DELETE FROM idx.source_mappings WHERE listing_id LIKE 'lst_map_%'",
      );
      await db.query("DELETE FROM idx.listings WHERE id LIKE 'lst_map_%'");
    });
    const demo = cloneRecords(fixtures.listings);
    for (const home of demo) {
      Reflect.deleteProperty(home.source, "Latitude");
      Reflect.deleteProperty(home.source, "Longitude");
    }
    await seed(db, { ...fixtures, listings: [...demo, ...homes] });
    await request(pins, 401, null);
    await request(pins, 403, limited.secret);
    assert.deepEqual((await request(pins, 200, other.secret)).body.data, []);
    for (const query of ["limit=1", "after=x", "total=true", "sort=price"])
      await request(pins + "?" + query, 400);
    const matches = async (path: string) => {
      const data: { id: string }[] = (await request(path)).body.data;
      return data.map((item) => item.id);
    };
    const ids = homes.map((home) => home.publicId);
    for (const path of [search, pins]) {
      for (const bad of [
        "",
        "0,1,2",
        "1,,2,3",
        "181,0,0,0",
        "0,2,3,1",
        "0,0,1,91",
        "10,20,11,20",
        "10,20,10,21",
        "10,20,10,20",
        "180,20,-180,21",
      ])
        await request(path + "?bounds=" + bad, 400);
      assert.deepEqual(await matches(path + box), ids.slice(0, 6));
      assert.deepEqual(await matches(path + wide), ids.slice(0, 12));
      assert.deepEqual(
        await matches(path + "?bounds=178,19,-178,21"),
        ids.slice(10, 12),
      );
      const filter = encodeURIComponent(
        JSON.stringify([{ field: "GarageYN", is: true }]),
      );
      assert.deepEqual(await matches(path + box + "&filters=" + filter), [
        ids[0],
      ]);
    }
    const page = (await request(search + box + "&total=true")).body;
    assert.equal(page.meta.total, 6);
    const result: PinsResponse = (await request(pins + box)).body;
    assert.deepEqual(result.display, page.display);
    assert.deepEqual(result.data[0], {
      id: ids[0],
      longitude: 10,
      latitude: 20,
      price: page.data[0].price,
      display: page.data[0].display,
    });
    assert.deepEqual(result.meta, { zoomIn: false });
    await db.query(
      "UPDATE idx.listings SET property_details = $1 WHERE id = $2",
      ['{"Longitude":10,"Latitude":20}', ids[18]],
    );
    assert.deepEqual(await matches(pins), ids.slice(0, 12));
    homes[0].source.InternetEntireListingDisplayYN = false;
    await seed(db, { ...fixtures, listings: [homes[0]] });
    for (const path of [search, pins])
      assert.deepEqual(await matches(path + box), ids.slice(1, 6));
    await db.query(
      "UPDATE idx.feeds SET public_detail_names = array_remove(public_detail_names, 'Latitude') WHERE id = 'feed_demo_primary'",
    );
    for (const path of [search, pins])
      assert.deepEqual(await matches(path + wide), []);

    const many = Array.from({ length: 501 }, (_, i) => {
      const home = cloneRecords(homes[1]);
      home.publicId = "lst_map_many_" + String(i).padStart(3, "0");
      home.source.ListingKey = home.publicId;
      home.source.OnMarketDate = i === 500 ? "2026-01-02" : "2026-01-01";
      home.source.ListPrice = 100 + i;
      return home;
    });
    await seed(db, { ...fixtures, listings: many });
    const full = await request(pins + box + "&maxPrice=600");
    const capped: PinsResponse = full.body;
    assert.equal(capped.data.length, 500);
    assert.deepEqual(capped.meta, { zoomIn: true });
    assert.equal(capped.data[0].id, many[500].publicId);
    assert.equal(capped.data[499].id, many[498].publicId);
    t.diagnostic(
      `500 pins with notices: ${Buffer.byteLength(full.text)} bytes`,
    );
    const exact = await request(pins + box + "&maxPrice=599");
    assert.deepEqual(exact.body.meta, { zoomIn: false });
    assert.equal(exact.body.data.length, 500);
  });
  await t.test("unsupported display rules suppress listing data", async () => {
    await db.query(`
      INSERT INTO idx.data_licenses VALUES ('site_demo_primary', 'feed_demo_expired');
      UPDATE idx.feeds SET rules_version='2' WHERE id='feed_demo_primary';
    `);
    try {
      for (const path of [
        listing,
        "/api/v1/listings",
        "/api/v1/pins",
        "/api/v1/filters",
        "/api/v1/filters?choices=PropertyType",
      ]) {
        const result = await request(path, 503);
        assert.equal(result.body.code, "display_rules_unavailable");
      }
    } finally {
      await db.query(`
        UPDATE idx.feeds SET rules_version='1' WHERE id='feed_demo_primary';
        DELETE FROM idx.data_licenses WHERE site_id='site_demo_primary' AND feed_id='feed_demo_expired';
      `);
    }
  });
  await t.test(
    "drift check rejects a removed fact and passes the real response",
    async (t) => {
      const good = await request(listing);
      const drifted = structuredClone(good.body);
      delete drifted.data.price;
      assert.throws(
        () => validateResponse(detailPath, good.response, drifted),
        /required/,
      );
      t.diagnostic("Drifted copy: FAIL as expected (required price removed).");
      validateResponse(detailPath, good.response, good.body);
      t.diagnostic("Real response: PASS.");
    },
  );
  await t.test(
    "fixture ingestion removes property photos and redacts withheld addresses in disclosures",
    async () => {
      const fixtures = await new FixtureConnector().read();
      const unsafe = cloneRecords(fixtures);
      const record = unsafe.listings[1];
      const street = "---";
      record.source.UnparsedAddress! = street;
      const hidden = "/api/v1/listings/lst_demo_0002";
      const visibleStreet = unsafe.listings[0].source.UnparsedAddress!;
      unsafe.listings[0].source.Media![0].ShortDescription = `Synthetic illustration of ${visibleStreet}`;
      const block = (id: string) => ({
        id,
        text: `Listed by Synthetic Example Brokerage. ${street}.`,
        placement: "pageFooter",
        prominence: "normal",
        image: {
          url: "/media/synthetic-house-002.svg",
          alt: `Synthetic icon for ${street.toUpperCase()}`,
        },
      });
      record.source.Media![0].ShortDescription = `Synthetic illustration of ${street.toUpperCase()}`;
      record.blocks.push(block("listing_address"));
      record.pageBlocks.push(block("page_address"));
      unsafe.feeds[0].blocks.push(block("feed_address"));
      try {
        await seed(db, unsafe);
        const { body, text } = await request(hidden);
        assert.equal(body.data.address, null);
        assert.deepEqual(body.data.withheldFields, ["address"]);
        assert.ok(!text.toLowerCase().includes(street.toLowerCase()));
        assert.deepEqual(body.data.images, []);
        for (const [blocks, id] of [
          [body.data.display.blocks, "listing_address"],
          [body.display.blocks, "feed_address"],
          [body.display.blocks, "page_address"],
        ] as const) {
          const disclosure = blocks.find(
            (item: DisplayBlock) => item.id === id,
          );
          assert.equal(
            disclosure.text,
            "Listed by Synthetic Example Brokerage. Address withheld.",
          );
          assert.equal(
            disclosure.image.alt,
            "Synthetic icon for Address withheld",
          );
          assert.equal(disclosure.image.url, "/media/synthetic-house-002.svg");
        }
        // Shared feed disclosures must also be safe when another listing is requested.
        const visible = await request(listing);
        assert.ok(!visible.text.toLowerCase().includes(street.toLowerCase()));
        assert.equal(
          visible.body.data.images[0].alt,
          `Synthetic illustration of ${visibleStreet}`,
        );
        for (const table of ["listings", "feeds"]) {
          const stored = (await db.query(`SELECT * FROM idx.${table}`)).rows;
          assert.ok(
            !JSON.stringify(stored)
              .toLowerCase()
              .includes(street.toLowerCase()),
          );
        }
      } finally {
        await seed(db, fixtures);
      }
    },
  );
  await t.test(
    "encoded disclosure image addresses reject ingestion and preserve safe rows and HTTP responses",
    async () => {
      const fixtures = await new FixtureConnector().read();
      const safe = cloneRecords(fixtures);
      const hidden = "/api/v1/listings/lst_demo_0002";
      const street = safe.listings[1].source.UnparsedAddress!;
      const asset = "/media/synthetic-house-002.svg";
      const safeUrl = `${asset}?label=%53ynthetic+house&size=2#illustration`;
      const block = () => ({
        id: "safe_media",
        text: "Synthetic disclosure.",
        placement: "pageFooter",
        prominence: "normal",
        image: { url: safeUrl, alt: "Synthetic illustration" },
      });
      safe.listings[1].blocks.push(block());
      safe.listings[1].pageBlocks.push(block());
      safe.feeds[0].blocks.push(block());
      const media = (input: typeof safe) => [
        input.listings[1].blocks.at(-1)!.image!,
        input.listings[1].pageBlocks.at(-1)!.image!,
        input.feeds[0].blocks.at(-1)!.image!,
      ];
      const rows = async () => ({
        listings: (await db.query("SELECT * FROM idx.listings ORDER BY id"))
          .rows,
        feeds: (await db.query("SELECT * FROM idx.feeds ORDER BY id")).rows,
      });
      try {
        await seed(db, safe);
        const stored = await rows();
        const hiddenBody = (await request(hidden)).body;
        const visibleBody = (await request(listing)).body;
        assert.equal(hiddenBody.data.display.blocks.at(-1).image.url, safeUrl);
        assert.deepEqual(
          hiddenBody.display.blocks
            .filter((item: DisplayBlock) => item.id === "safe_media")
            .map((item: DisplayBlock) => item.image!.url),
          [safeUrl, safeUrl],
        );
        assert.equal(
          visibleBody.display.blocks.find(
            (item: DisplayBlock) => item.id === "safe_media",
          ).image.url,
          safeUrl,
        );
        const encoded = encodeURIComponent(street);
        const escapedLetter = encoded.replace("Hidden", "%48idden");
        const references = [
          `/media/${street}.svg`,
          `/media/${encoded}.svg`,
          `/media/${escapedLetter}.svg`,
          `/media/${escapedLetter}/../synthetic-house-002.svg`,
          `${asset}?address=${encoded.replaceAll("%20", "+")}`,
          `${asset}?address=${escapedLetter.replaceAll("%20", "+")}`,
          `${asset}?address=${escapedLetter}`,
          `${asset}?${escapedLetter}=illustration`,
          `${asset}#${escapedLetter}`,
          `https://synthetic.example.invalid/media/${escapedLetter}.svg`,
          `${asset}?address=%ZZ`,
        ];
        for (const reference of references) {
          for (let target = 0; target < 3; target++) {
            const attempt = cloneRecords(safe);
            media(attempt)[target].url = reference;
            // Stage observable writes before each rejection, including shared-feed rejection.
            attempt.feeds.forEach((feed) => {
              feed.blocks[0].text = "Synthetic staged rollback marker.";
            });
            attempt.feeds.reverse();
            attempt.listings[0].source.StandardStatus = "pending";
            await assert.rejects(
              seed(db, attempt),
              /Withheld address in media reference/,
            );
            assert.deepEqual(await rows(), stored);
            assert.deepEqual((await request(hidden)).body, hiddenBody);
            assert.deepEqual((await request(listing)).body, visibleBody);
          }
        }
      } finally {
        await seed(db, fixtures);
      }
    },
  );
  await t.test(
    "null facts and withholding names have distinct meanings; hidden address is absent everywhere",
    async () => {
      const [home, hidden] = cloneRecords(fixtures.listings);
      const street = hidden.source.UnparsedAddress;
      assert.ok(street);
      const addressOnly = {
        BuilderModel: "Synthetic open floor plan",
        BuilderName: "Synthetic Builder",
        CityRegion: "Synthetic North End",
        ContinentRegion: "Northern plains",
        CopyrightNotice: "Synthetic illustration rights",
        CountryRegion: "Central foothills",
        Disclaimer: "Verify the measurements",
        FrontageLength: "Sixty feet at the widest point",
        ListingURLDescription: "Agent Website",
        Make: "Synthetic Home Make",
        MapCoordinateSource: "Synthetic Map Publisher",
        Model: "Synthetic Home Model",
        OriginatingSystemName: "Synthetic Originating Feed",
        RVParkingDimensions: "Twenty feet by ten feet",
        SourceSystemName: "Synthetic Source Feed",
        StateRegion: "Western foothills",
        Topography: "Gentle slope",
        Township: "Synthetic Township",
        Zoning: "Residential use",
      };
      Object.assign(home.source, addressOnly);
      Object.assign(hidden.source, addressOnly);
      await seed(db, { ...fixtures, listings: [home, hidden] });
      const visible = await request(listing);
      const { body, text } = await request(
        `/api/v1/listings/${hidden.publicId}`,
      );
      assert.equal(body.data.address, null);
      assert.equal(body.data.bedrooms, null);
      assert.deepEqual(body.data.withheldFields, ["address"]);
      for (const name of body.data.withheldFields)
        assert.equal(body.data[name], null);
      const {
        rows: [visibleRow, hiddenRow],
      } = await db.query<{ property_details: Record<string, unknown> }>(
        "SELECT property_details FROM idx.listings WHERE id=ANY($1::text[]) ORDER BY id",
        [[home.publicId, hidden.publicId]],
      );
      const search = await request("/api/v1/listings?limit=50");
      const card = search.body.data.find(
        (item: Listing) => item.id === hidden.publicId,
      );
      assert.ok(card);
      for (const [name, value] of Object.entries(addressOnly)) {
        assert.equal(visibleRow.property_details[name], value, name);
        assert.equal(visible.body.data.details[name], value, name);
        assert.equal(hiddenRow.property_details[name], undefined, name);
        assert.equal(body.data.details?.[name], undefined, name);
        assert.equal(card.details?.[name], undefined, name);
      }
      for (const content of [text, search.text, JSON.stringify(hiddenRow)])
        assert.ok(!content.includes(street));
      assert.equal(
        (await request("/api/v1/listings/lst_demo_0004")).body.data.price,
        null,
      );
      await db.query(
        "UPDATE idx.listings SET status=NULL, price=NULL, currency=NULL, address=NULL, bedrooms=NULL, images=NULL WHERE id='lst_demo_0001'",
      );
      const nullable = await request(listing);
      for (const fact of ["status", "price", "address", "bedrooms", "images"])
        assert.equal(nullable.body.data[fact], null);
      assert.deepEqual(nullable.body.data.withheldFields, []);
    },
  );
  await t.test(
    "missing, withdrawn and wrong-Site reads have identical generic problem content",
    async () => {
      const missing = await request(
        "/api/v1/listings/unknown-input-marker",
        404,
      );
      const withdrawn = await request("/api/v1/listings/lst_demo_0006", 404);
      const wrongSite = await request(listing, 404, other.secret);
      for (const item of [withdrawn, wrongSite])
        assert.deepEqual(
          { ...item.body, requestId: "" },
          { ...missing.body, requestId: "" },
        );
      assert.ok(!missing.text.includes("unknown-input-marker"));
      await db.query(
        "UPDATE idx.listings SET entire_listing_display=false WHERE id='lst_demo_0001'",
      );
      await request(listing, 404);
      await db.query(
        "UPDATE idx.listings SET entire_listing_display=true WHERE id='lst_demo_0001'",
      );
    },
  );
  await t.test(
    "old and current feeds stay searchable and openable",
    async () => {
      const search = "/api/v1/listings?limit=50";
      const oldListing = "/api/v1/listings/lst_demo_0023";
      const noExpiry = "9999-12-31T23:59:59Z";
      await request(oldListing, 404);
      const before: Listing[] = (await request(search)).body.data;
      assert.ok(!before.some(({ id }) => id === "lst_demo_0023"));
      await db.query(
        "INSERT INTO idx.data_licenses VALUES ('site_demo_primary', 'feed_demo_expired')",
      );
      try {
        const { body } = await request(search);
        assert.equal(body.display.freshness.expiresAt, noExpiry);
        assert.deepEqual(body.display.blocks[0], fixtures.feeds[1].blocks[0]);
        for (const path of [oldListing, listing]) {
          const { body: detail } = await request(path);
          const hit = body.data.find(
            (item: Listing) => item.id === detail.data.id,
          );
          assert.deepEqual(hit, { ...detail.data, details: hit.details });
          assert.equal(hit.display.freshness.expiresAt, noExpiry);
          assert.equal(detail.display.freshness.expiresAt, noExpiry);
        }
        await db.query(
          "UPDATE idx.feeds SET refreshed_at='2000-01-01' WHERE id='feed_demo_primary'",
        );
        await request("/api/v1/listings/lst_demo_0006", 404);
        const hidden = await request("/api/v1/listings/lst_demo_0002");
        const aged = await request(search);
        const results: Listing[] = aged.body.data;
        assert.ok(!results.some(({ id }) => id === "lst_demo_0006"));
        const hit = results.find(({ id }) => id === "lst_demo_0002");
        assert.deepEqual(hit, { ...hidden.body.data, details: hit?.details });
        assert.equal(hidden.body.data.address, null);
        assert.doesNotMatch(hidden.text + aged.text, /Hidden Stardust/);
      } finally {
        await db.query(
          "DELETE FROM idx.data_licenses WHERE site_id='site_demo_primary' AND feed_id='feed_demo_expired'",
        );
      }
    },
  );
  await t.test(
    "freshness reflects saved listings before a feed finishes its first change read",
    async (t) => {
      const search = "/api/v1/listings?limit=50";
      const working = (await request(search)).body.display.freshness;
      const [feed] = fixtures.feeds;
      const feedId = "feed_demo_first_read";
      await seed(db, {
        feeds: [
          {
            ...feed,
            id: feedId,
            refreshedAt: "1899-12-31T23:15:00Z",
          },
        ],
        sites: [{ id: "site_demo_primary", feedIds: [feedId] }],
        listings: [],
      });
      t.after(async () => {
        await db.query("DELETE FROM idx.data_licenses WHERE feed_id=$1", [
          feedId,
        ]);
        await db.query(
          `WITH mappings AS (DELETE FROM idx.source_mappings WHERE feed_id=$1 RETURNING listing_id)
          DELETE FROM idx.listings WHERE id IN (SELECT listing_id FROM mappings)`,
          [feedId],
        );
        await db.query("DELETE FROM idx.feeds WHERE id=$1", [feedId]);
      });
      const mixedEmpty = (await request(search)).body;
      assert.ok(
        mixedEmpty.data.some((item: Listing) => item.id === "lst_demo_0001"),
      );
      await db.query(
        "DELETE FROM idx.data_licenses WHERE site_id='site_demo_primary' AND feed_id=$1",
        [feed.id],
      );
      const before = Date.now();
      const empty = (await request(search)).body;
      const after = Date.now();
      await seed(db, { feeds: [], sites: [fixtures.sites[0]], listings: [] });

      const writer = await connectWriter(t);
      const oldest = "2026-10-31T23:50:00.000Z";
      const newest = "2026-10-31T23:55:00.000Z";
      const saved = await listingFeedTransaction(writer, feedId, async () => {
        await applyDisclosures(
          writer,
          feedId,
          fixtureDisclosures(fixtures, feed.id),
        );
        return writeListingPage(
          writer,
          feedId,
          [oldest, newest].map((ingestedAt, index): ListingChange => ({
            kind: "upsert",
            sourceKey: `Synthetic first read ${ingestedAt}`,
            revision: "2026-10-31T23:45:00.000Z",
            listing: {
              ...fixtures.listings[0],
              ingestedAt,
              source: {
                ...fixtures.listings[0].source,
                ListPrice: index === 0 ? 200 : 100,
              },
            },
          })),
        );
      });
      assert.equal(saved.counts.accepted, 2);
      const mixedPage = (await request(search)).body;
      const hit = mixedPage.data.find(
        (item: Listing) => item.display.freshness.ingestedAt === newest,
      );
      assert.ok(hit);
      const detail = (await request(`/api/v1/listings/${hit.id}`)).body;
      const firstPage = (await request("/api/v1/listings?limit=1")).body;

      assert.deepEqual(mixedEmpty.display.freshness, working);
      assert.deepEqual(empty.data, []);
      const emptyTime = Date.parse(empty.display.freshness.ingestedAt);
      assert.ok(emptyTime >= before && emptyTime <= after);
      assert.equal(
        empty.display.freshness.refreshedAt,
        empty.display.freshness.ingestedAt,
      );
      assert.equal(mixedPage.display.freshness.ingestedAt, oldest);
      assert.equal(mixedPage.display.freshness.refreshedAt, oldest);
      assert.deepEqual(firstPage.data, [hit]);
      assert.equal(firstPage.display.freshness.ingestedAt, newest);
      assert.equal(firstPage.display.freshness.refreshedAt, newest);
      assert.equal(hit.display.freshness.refreshedAt, newest);
      assert.equal(detail.data.display.freshness.refreshedAt, newest);
      assert.equal(detail.display.freshness.refreshedAt, newest);
      assert.equal(
        (await request(listing)).body.display.freshness.refreshedAt,
        working.refreshedAt,
      );
    },
  );
  await t.test(
    "missing, invalid and revoked keys; missing scope; Origin on secret requests",
    async () => {
      await request(listing, 401, null);
      await request(listing, 401, "invalid-secret-marker");
      await request(listing, 403, limited.secret);
      await request(listing, 403, key.secret, {
        headers: { Origin: "https://synthetic.example.invalid" },
      });
      await request("/api", 403, key.secret, { headers: { Origin: "null" } });
      await keyCommand(directory, "revoke", limited.id);
      await request(listing, 401, limited.secret);
      const row = (
        await db.query("SELECT * FROM idx.site_secret_keys WHERE id=$1", [
          key.id,
        ])
      ).rows[0];
      assert.equal(row.site_id, "site_demo_primary");
      assert.deepEqual(row.scopes, ["listings:read"]);
      assert.ok(
        row.secret_hash ===
          createHash("sha256").update(key.secret).digest("hex"),
      );
      assert.ok(!JSON.stringify(row).includes(key.secret));
    },
  );
  await t.test(
    "key files are written once; both keys work until the original is revoked",
    async () => {
      const rows = async () =>
        Number(
          (await db.query("SELECT count(*) FROM idx.site_secret_keys")).rows[0]
            .count,
        );
      const before = await rows();
      await assert.rejects(
        keyCommand(directory, "create", "site_demo_primary", "listings:read"),
      );
      assert.equal(await rows(), before);
      assert.ok((await readFile(key.path, "utf8")).trim() === key.secret);
      const replacement = await keyCommand(
        directory,
        "create",
        "site_demo_primary",
        "listings:read",
        "replacement",
      );
      secrets.push(replacement.secret);
      assert.ok(replacement.secret !== key.secret);
      await request(listing);
      await request(listing, 200, replacement.secret);
      await keyCommand(directory, "revoke", key.id);
      await request(listing, 401, key.secret);
      await request(listing, 200, replacement.secret);
      await assert.rejects(
        keyCommand(directory, "create", "site_demo_primary", "admin", "bad"),
      );
    },
  );
  await t.test("the removed rotate command is refused", async () => {
    await assert.rejects(
      keyCommand(directory, "rotate", key.id, "listings:read"),
      { stderr: /"operation":"key\.input"/ },
    );
  });
  await t.test(
    "version routing, unknown paths, all unsupported methods and unknown/oversized queries",
    async () => {
      for (const path of ["/api/listings/input-marker", "/api/filters"])
        assert.equal(
          (await request(path, 400)).body.code,
          "api_version_required",
        );
      assert.equal(
        (await request("/api/v9/listings/input-marker", 404)).body.code,
        "api_version_unsupported",
      );
      assert.equal(
        (await request("/api/v1/input-marker", 404)).body.code,
        "not_found",
      );
      await request("/api/v1/listings");
      for (const path of ["/api", "/api/v1/openapi.json", listing]) {
        for (const method of [
          "POST",
          "PUT",
          "PATCH",
          "DELETE",
          "OPTIONS",
          "HEAD",
        ]) {
          assert.equal(
            (
              await request(path, 405, key.secret, {
                method,
                ...(method === "POST" ? { body: "body-private-marker" } : {}),
              })
            ).response.headers.get("Allow"),
            "GET",
          );
        }
        for (const query of [
          "?unknown=query-private-marker",
          "?unknown=a&unknown=b",
          `?${"x".repeat(2048)}`,
          `?${"x".repeat(2049)}`,
        ]) {
          const result = await request(path + query, 400);
          assert.equal(result.body.code, "invalid_query");
          assert.ok(!result.text.includes("query-private-marker"));
        }
      }
    },
  );
  await t.test(
    "open country/currency, decimal precision and safe-integer bedroom schema controls",
    async () => {
      const good = await request(listing);
      const sample = structuredClone(good.body);
      sample.data.address.country = "CA";
      sample.data.price = { amount: "123.456", currency: "CAD" };
      sample.data.bedrooms = Number.MAX_SAFE_INTEGER;
      validateResponse(detailPath, good.response, sample);
      sample.data.bedrooms += 1;
      assert.throws(
        () => validateResponse(detailPath, good.response, sample),
        /maximum/,
      );
      valid("/components/schemas/Money", {
        amount: "0.001",
        currency: "KWD",
      });
      await db.query(
        "UPDATE idx.listings SET bedrooms=9007199254740991 WHERE id='lst_demo_0001'",
      );
      assert.equal(
        (await request(listing)).body.data.bedrooms,
        Number.MAX_SAFE_INTEGER,
      );
      await assert.rejects(
        db.query(
          "UPDATE idx.listings SET bedrooms=9007199254740992 WHERE id='lst_demo_0001'",
        ),
        { code: "23514" },
      );
    },
  );
  await t.test(
    "stderr contains exactly one redacted structured record per request",
    async () => {
      // Fetch may resolve before the stderr pipe delivers its final chunk.
      await new Promise((resolve) => setTimeout(resolve, 100));
      const text = engine.logs();
      for (const secret of [
        ...secrets,
        "query-private-marker",
        "body-private-marker",
        "input-marker",
        "invalid-secret-marker",
        "untrusted-request-id",
      ])
        assert.ok(!text.includes(secret));
      const logs = text
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter((line) => line.requestId);
      assert.equal(logs.length, requests.length);
      for (const request of requests) {
        const log = logs.find((line) => line.requestId === request.id);
        assert.ok(log);
        assert.equal(log.status, request.status);
        assert.equal(log.code, request.code);
        assert.equal(log.engineRelease, "0.1.0");
        assert.equal(typeof log.duration, "number");
        assert.ok(log.duration >= 0);
        assert.equal(new Date(log.timestamp).toISOString(), log.timestamp);
        assert.deepEqual(
          Object.keys(log)
            .filter(
              (name) =>
                ![
                  "errorType",
                  "errorCode",
                  "operation",
                  "message",
                  "stack",
                ].includes(name),
            )
            .sort(),
          [
            "method",
            "route",
            "status",
            "code",
            "duration",
            "requestId",
            "engineRelease",
            "timestamp",
            ...(log.keyId === undefined ? [] : ["keyId"]),
          ].sort(),
        );
        assert.ok(
          [
            "/api",
            "/api/*",
            "/api/v1/openapi.json",
            "/api/v1/inquiries",
            "/api/v1/listings",
            "/api/v1/filters",
            "/api/v1/pins",
            detailPath,
          ].includes(log.route),
        );
      }
    },
  );
});
