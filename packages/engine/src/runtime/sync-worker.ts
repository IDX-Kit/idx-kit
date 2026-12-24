import { WorkflowEntrypoint } from "cloudflare:workers";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import pg from "pg";
import { z } from "zod";
import { ResoConnector } from "../connectors/reso.ts";
import {
  emptyCounts,
  readFeedState,
  saveFeedOutcome,
} from "../db/feed-sync-outcomes.ts";
import { listingFeedTransaction } from "../db/listings.ts";
import { reportSyncStep, syncIncrementally } from "../sync/incremental.ts";
import { feedHolds, readFeedHolds } from "../sync/pages.ts";
import {
  feedTokenSchema,
  LegacyDisclosuresError,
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
  .pipe(z.int().min(1).max(20));
const pageStep = {
  retries: { limit: 1, delay: "10 seconds", backoff: "constant" },
  timeout: "1 minute",
} as const;

function settings(env: SyncEnv) {
  try {
    const json = z.string().parse(env.IDX_SYNC_FEED_JSON);
    return {
      feed: parseFeedSettings(JSON.parse(json)),
      token: feedTokenSchema.parse(env.IDX_SYNC_FEED_TOKEN),
      pages: pageCount.parse(env.IDX_SYNC_PAGES_PER_RUN ?? "10"),
    };
  } catch (error) {
    if (error instanceof LegacyDisclosuresError) throw error;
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
      await step.do(
        "clear saved feed hold",
        { ...pageStep, retries: { ...pageStep.retries, limit: 0 } },
        () =>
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

    let last;
    let pagesApplied = 0;
    do {
      const name = `apply page ${pagesApplied + 1}`;
      last = await step.do(name, pageStep, async () => {
        const result = await withWriter(this.env, async (client) => {
          const state = await readFeedState(client, feedId);
          const first = pagesApplied === 0 && event.payload?.resume !== true;
          const mismatch = state && state.address !== feed.propertyUrl.href;
          if (!state || mismatch || state.stopped) {
            let code = state ? "stopped" : "missing_feed";
            if (mismatch) code = "address_changed";
            return {
              code,
              nextStep: { kind: "stop" },
              counts: emptyCounts,
              holds: first
                ? feedHolds(state)
                : await readFeedHolds(client, feedId),
            } as const;
          }
          const connector = new ResoConnector(
            feed.propertyUrl.href,
            token,
            undefined,
            feed.pageSize,
          );
          const result = await syncIncrementally(
            client,
            { ...feed, connector },
            1,
            state,
          );
          if (result.code === "page_limit" && pagesApplied + 1 < pages)
            return result;
          const holds =
            first && state.wait
              ? feedHolds(state)
              : await readFeedHolds(client, feedId);
          return { ...result, holds };
        });
        const output = reportSyncStep(result);
        if (result.code === "wait_save_failed")
          throw new NonRetryableError("Could not save the provider's wait");
        if ("outcomeSaved" in result && result.outcomeSaved === false)
          throw new NonRetryableError("Could not save sync outcome");
        return output;
      });
      pagesApplied +=
        last.pagesApplied ??
        Number(
          ["page_limit", "complete", "unplaceable_records"].includes(last.code),
        );
    } while (last.code === "page_limit" && pagesApplied < pages);
    return { ...last, pagesApplied };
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
