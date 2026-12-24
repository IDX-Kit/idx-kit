import { WorkflowEntrypoint } from "cloudflare:workers";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import pg from "pg";
import { z } from "zod";
import { ResoConnector } from "../connectors/reso.ts";
import { readFeedState, saveFeedOutcome } from "../db/feed-sync-outcomes.ts";
import { listingFeedTransaction } from "../db/listings.ts";
import { reportSyncStep } from "../sync/incremental.ts";
import { syncScheduled } from "../sync/scheduled.ts";
import type { ScheduledRead } from "../sync/scheduled.ts";
import {
  feedTokenSchema,
  FeedSettingsError,
  parseFeedSettings,
} from "./sync-feed-settings.ts";

interface SyncEnv {
  IDX_SYNC_FEED_JSON?: string;
  IDX_SYNC_FEED_TOKEN?: string;
  IDX_SYNC_PAGES_PER_RUN?: string;
  LISTING_WRITER_HYPERDRIVE: { connectionString: string };
  LISTING_SYNC: {
    createBatch(options: {
      instances: { id: string }[];
    }): Promise<{ errors: { code: number }[] }>;
  };
}

type SyncParams = { resume?: boolean };

const pageCount = z
  .string()
  .regex(/^\d+$/)
  .transform(Number)
  .pipe(z.int().min(1).max(1_000));
const pageStep = {
  retries: { limit: 0, delay: "10 seconds", backoff: "constant" },
  timeout: "1 minute",
} as const;

function settings(env: SyncEnv) {
  try {
    const json = z.string().parse(env.IDX_SYNC_FEED_JSON);
    return {
      feed: parseFeedSettings(JSON.parse(json)),
      token: feedTokenSchema.parse(env.IDX_SYNC_FEED_TOKEN),
      pages: pageCount.parse(env.IDX_SYNC_PAGES_PER_RUN ?? "1000"),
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

export class ListingSync extends WorkflowEntrypoint<SyncEnv, SyncParams> {
  async run(event: WorkflowEvent<SyncParams>, step: WorkflowStep) {
    const { feed, token, pages } = settings(this.env);
    const { feedId } = feed;
    if (event.payload?.resume === true) {
      await step.do("clear saved feed hold", pageStep, () =>
        withWriter(this.env, (client) =>
          listingFeedTransaction(client, feedId, async () => {
            const state = await readFeedState(client, feedId);
            if (state?.address === feed.propertyUrl.href)
              await saveFeedOutcome(
                client,
                feedId,
                state.checkpoint.version,
                { code: "resumed" },
                { kind: "retry" },
              );
          }),
        ),
      );
    }

    const connector = new ResoConnector(
      feed.propertyUrl.href,
      token,
      undefined,
      feed.pageSize,
    );
    const applyPage = (page: number, kind: ScheduledRead | null) =>
      step.do(`apply page ${page}`, pageStep, async () => {
        const { status, ...result } = await withWriter(
          this.env,
          async (client) =>
            syncScheduled(
              client,
              { ...feed, connector },
              await readFeedState(client, feedId),
              1,
              kind,
            ),
        );
        const output = reportSyncStep({
          ...result,
          status: status && { ...status, feedId: undefined },
        });
        if (result.code === "wait_save_failed")
          throw new NonRetryableError("Could not save the provider's wait");
        if ("outcomeSaved" in result && result.outcomeSaved === false)
          throw new NonRetryableError("Could not save sync outcome");
        return output;
      });
    const totals = { pagesApplied: 0, recordsSeen: 0, listingsRemoved: 0 };
    let kind: ScheduledRead | null = null;
    let output;
    do {
      output = await applyPage(totals.pagesApplied + 1, kind);
      kind = output.kind;
      totals.pagesApplied += output.pagesApplied;
      if ("recordsSeen" in output && typeof output.recordsSeen === "number")
        totals.recordsSeen += output.recordsSeen;
      if (
        "listingsRemoved" in output &&
        typeof output.listingsRemoved === "number"
      )
        totals.listingsRemoved += output.listingsRemoved;
    } while (output.code === "page_limit" && totals.pagesApplied < pages);
    return {
      ...output,
      ...(kind === "scan" ? totals : { pagesApplied: totals.pagesApplied }),
    };
  }
}

export default {
  async scheduled(event: { scheduledTime: number }, env: SyncEnv) {
    try {
      const { errors } = await env.LISTING_SYNC.createBatch({
        instances: [{ id: `scheduled-${event.scheduledTime}` }],
      });
      // The batch API reports an existing instance without throwing.
      if (errors.every(({ code }) => code === 10405)) return;
    } catch {
      // The platform's exception may include request details.
    }
    throw new Error("Could not start listing sync");
  },
};
