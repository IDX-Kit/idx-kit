import pg from "pg";
import { z } from "zod";
import { ResoConnector } from "../connectors/reso.ts";
import { allRejectedMessage, readFeedState } from "../db/feed-sync-outcomes.ts";
import { logLine } from "../log.ts";
import { syncScheduled } from "../sync/scheduled.ts";
import {
  feedTokenSchema,
  FeedSettingsError,
  parseFeedSettings,
} from "./sync-feed-settings.ts";

interface SyncEnv {
  IDX_SYNC_FEED_JSON?: string;
  IDX_SYNC_FEED_TOKEN?: string;
  LISTING_WRITER_HYPERDRIVE: { connectionString: string };
}

const pageLimit = 500;

function failureMessage({
  code,
  kind,
  counts,
}: Awaited<ReturnType<typeof syncScheduled>>) {
  switch (code) {
    case "complete":
      if (kind === "scan" && counts.accepted === 0 && counts.rejected > 0)
        return allRejectedMessage;
      return;
    case "not_due":
    case "page_limit":
    case "waiting":
    case "position_changed":
      return;
    default:
      return `Listing sync failed (${code}).`;
  }
}

function settings(env: SyncEnv) {
  try {
    const json = z.string().parse(env.IDX_SYNC_FEED_JSON);
    return {
      feed: parseFeedSettings(JSON.parse(json)),
      token: feedTokenSchema.parse(env.IDX_SYNC_FEED_TOKEN),
    };
  } catch (error) {
    if (error instanceof FeedSettingsError) throw error;
    throw new Error("Invalid sync settings");
  }
}

async function withWriter<T>(
  env: SyncEnv,
  operation: (client: pg.Client) => Promise<T>,
): Promise<T> {
  try {
    const client = new pg.Client({
      connectionString: env.LISTING_WRITER_HYPERDRIVE.connectionString,
      connectionTimeoutMillis: 5000,
    });
    client.on("error", () => {});
    try {
      await client.connect();
      return await operation(client);
    } finally {
      await client.end();
    }
  } catch {
    throw new Error("Sync database operation failed");
  }
}

export default {
  async scheduled(_event: unknown, env: SyncEnv) {
    const { feed, token } = settings(env);
    const connector = new ResoConnector(
      feed.propertyUrl.href,
      token,
      undefined,
      feed.pageSize,
    );
    const result = await withWriter(env, async (client) =>
      syncScheduled(
        client,
        { ...feed, connector },
        await readFeedState(client, feed.feedId),
        pageLimit,
      ),
    );
    const { status, ...report } = result;
    const nextStep = ("nextStep" in report ? report.nextStep : undefined) ?? {
      kind: "none" as const,
    };
    console.log(
      logLine({
        operation: "listing.sync",
        ...report,
        nextStep,
        status: status && { ...status, feedId: undefined },
      }),
    );
    const failure = failureMessage(result);
    if (failure) throw new Error(failure);
  },
};
