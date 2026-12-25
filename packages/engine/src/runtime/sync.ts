import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import { FeedSettingsError, parseFeedSettings } from "./sync-feed-settings.ts";
import { runWithWriter } from "./sync-writer.ts";

try {
  if (process.argv.length > 2) throw new Error("Usage: npm run sync");
  let feed;
  try {
    feed = parseFeedSettings(
      parse(await readFile(process.env.IDX_SYNC_FEED_FILE ?? "", "utf8")),
    );
  } catch (error) {
    if (error instanceof FeedSettingsError) throw error;
    throw new Error("Invalid sync feed settings");
  }
  await runWithWriter(
    process.env.LISTING_WRITER_DATABASE_URL,
    feed,
    process.env.IDX_SYNC_FEED_TOKEN,
  );
} catch (error) {
  console.error(
    error instanceof Error ? error.message : "Listing sync failed.",
  );
  process.exitCode = 1;
}
