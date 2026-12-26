import { readFile } from "node:fs/promises";
import pg from "pg";
import { parse } from "yaml";
import {
  applyDetailSettings,
  applyDisclosures,
  listingFeedTransaction,
} from "../db/listings.ts";
import { migrate } from "../db/migrate.ts";
import { FeedSettingsError, parseFeedSettings } from "./sync-feed-settings.ts";

class PrepareError extends Error {}

async function prepareRole(
  db: pg.Client,
  name: "idx_runtime" | "idx_listing_writer",
) {
  const { rows } = await db.query(
    `SELECT rolinherit,
       rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls OR rolreplication
         OR EXISTS (SELECT 1 FROM pg_auth_members WHERE member=pg_roles.oid) AS unsafe
     FROM pg_roles WHERE rolname=$1`,
    [name],
  );
  const role = rows[0];
  if (!role) {
    await db.query(
      `CREATE ROLE ${name} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION`,
    );
  } else if (
    role.unsafe ||
    (name === "idx_listing_writer" && role.rolinherit)
  ) {
    throw new PrepareError(
      `${name} must be a restricted login with no role memberships.`,
    );
  }
}

export async function prepareDatabase(
  db: pg.Client,
  feed: ReturnType<typeof parseFeedSettings>,
) {
  // Hold the lock across migrations and feed registration.
  await db.query("SELECT pg_advisory_lock(711003)");
  try {
    await prepareRole(db, "idx_runtime");
    await prepareRole(db, "idx_listing_writer");
    await migrate(db);
    await db.query(
      await readFile(
        new URL("../../setup/listing-writer.sql", import.meta.url),
        "utf8",
      ),
    );
    const { feedId, propertyUrl, disclosures, details } = feed;
    await listingFeedTransaction(db, feedId, async () => {
      const { rows } = await db.query<{ added: boolean; moved: boolean }>(
        `INSERT INTO idx.feeds (id, refreshed_at, display_blocks, rules_version, property_url, keep_listing_history)
         VALUES ($1, '1899-12-31T00:00:00Z', $2, '1', $3, $4)
         ON CONFLICT (id) DO UPDATE SET property_url = EXCLUDED.property_url,
           keep_listing_history = EXCLUDED.keep_listing_history
         WHERE idx.feeds.property_url IS DISTINCT FROM EXCLUDED.property_url
            OR idx.feeds.keep_listing_history IS DISTINCT FROM EXCLUDED.keep_listing_history
         RETURNING old.id IS NULL AS added,
           old.property_url IS DISTINCT FROM new.property_url AS moved`,
        [
          feedId,
          JSON.stringify(disclosures.approvedFeedBlocks),
          propertyUrl.href,
          feed.keepListingHistory ?? false,
        ],
      );
      await applyDetailSettings(db, feedId, details);
      if (rows[0]?.added) return applyDisclosures(db, feedId, disclosures);
      if (!rows[0]?.moved) return;
      await db.query(
        `INSERT INTO idx.feed_sync_positions AS p (feed_id, version)
         VALUES ($1, 1)
         ON CONFLICT (feed_id) DO UPDATE SET version = p.version + 1,
           change_time = NULL, ids_checked_at = NULL`,
        [feedId],
      );
    });
  } finally {
    await db.query("SELECT pg_advisory_unlock(711003)");
  }
}

async function prepare(fromFile: boolean) {
  const owner = fromFile ? "DATABASE_URL" : "MIGRATION_DATABASE_URL";
  const connectionString = process.env[owner];
  if (
    !connectionString ||
    !/^postgres(?:ql)?:\/\//.test(connectionString) ||
    !URL.canParse(connectionString)
  )
    throw new PrepareError(`${owner} must be a PostgreSQL URL.`);

  const input = fromFile ? "IDX_SYNC_FEED_FILE" : "IDX_SYNC_FEED_JSON";
  let feed;
  try {
    const value = process.env[input] ?? "";
    feed = parseFeedSettings(
      fromFile ? parse(await readFile(value, "utf8")) : JSON.parse(value),
    );
  } catch (error) {
    throw new PrepareError(
      error instanceof FeedSettingsError
        ? error.message
        : `Check the feed settings in ${input}.`,
    );
  }

  const db = new pg.Client({ connectionString, connectionTimeoutMillis: 5000 });
  db.on("error", () => {});
  try {
    await db.connect();
    await prepareDatabase(db, feed);
  } finally {
    await db.end();
  }
  console.log("Database migrations and writer grants are current.");
  console.log("Feed registered with its approved address.");
  console.log(
    "For new logins, use psql \\password for idx_runtime and idx_listing_writer.",
  );
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  try {
    if (args.length && !(args.length === 1 && args[0] === "file"))
      throw new PrepareError("Set the setup inputs in the environment.");
    await prepare(args[0] === "file");
  } catch (error) {
    console.error(
      error instanceof PrepareError
        ? error.message
        : "Database setup failed. Check the database connection and permissions.",
    );
    process.exitCode = 1;
  }
}
