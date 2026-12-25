import { runWithWriter } from "./sync-writer.ts";
import { FeedSettingsError, parseFeedSettings } from "./sync-feed-settings.ts";

interface SyncEnv {
  IDX_SYNC_FEED_JSON?: string;
  IDX_SYNC_FEED_TOKEN?: string;
  LISTING_WRITER_HYPERDRIVE: { connectionString: string };
}

export default {
  async scheduled(_event: unknown, env: SyncEnv) {
    let feed;
    try {
      feed = parseFeedSettings(JSON.parse(env.IDX_SYNC_FEED_JSON ?? ""));
    } catch (error) {
      if (error instanceof FeedSettingsError) throw error;
      throw new Error("Invalid sync feed settings");
    }
    await runWithWriter(
      env.LISTING_WRITER_HYPERDRIVE.connectionString,
      feed,
      env.IDX_SYNC_FEED_TOKEN,
    );
  },
};
