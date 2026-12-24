import type pg from "pg";
import {
  allRejectedMessage,
  emptyCounts,
  hasUnplaceableRecords,
  readFeedState,
  saveFeedOutcome,
  unplaceableOutcome,
} from "../db/feed-sync-outcomes.ts";
import type {
  FeedNextStep,
  FeedWait,
  RecordCounts,
} from "../db/feed-sync-outcomes.ts";
import {
  FeedPositionChanged,
  saveFeedCheckpoint,
} from "../db/feed-sync-positions.ts";
import type { FeedCheckpoint } from "../db/feed-sync-positions.ts";
import { applyListingPage, listingFeedTransaction } from "../db/listings.ts";
import { logLine } from "../log.ts";
import {
  addressChanged,
  listingChangesFor,
  nextStepFor,
  readFeedPages,
  waiting,
} from "./pages.ts";
import type { SyncFeed } from "./pages.ts";

export function reportSyncStep<
  T extends {
    code: string;
    counts: RecordCounts;
    nextStep?: FeedNextStep | { kind: "none" };
    outcomeSaved?: false;
  },
>(result: T) {
  const { outcomeSaved, ...output } = {
    ...result,
    nextStep: result.nextStep ?? ({ kind: "none" } as const),
  };
  console.log(
    logLine({
      operation: "listing.sync",
      ...output,
      ...(outcomeSaved === false && { outcomeSaved }),
    }),
  );
  return output;
}

function completedRun(counts: RecordCounts) {
  if (hasUnplaceableRecords(counts)) return { ...unplaceableOutcome, counts };
  return {
    code: "complete",
    counts,
    ...(counts.accepted === 0 &&
      counts.rejected > 0 && { message: allRejectedMessage }),
  } as const;
}

// Each run uses its own connected writer client.
export async function syncIncrementally(
  client: pg.Client,
  feed: SyncFeed,
  pageLimit?: number,
  start?: {
    checkpoint: FeedCheckpoint;
    wait: FeedWait | null;
    address: string | null;
  },
) {
  const invocationStartedAt = new Date().toISOString();
  if (
    pageLimit !== undefined &&
    (!Number.isInteger(pageLimit) || pageLimit < 1)
  ) {
    throw new RangeError("Page limit must be a whole number of one or more");
  }
  const { feedId, disclosures } = feed;
  let checkpoint: FeedCheckpoint | undefined;
  let counts = emptyCounts;
  let pagesApplied = 0;
  let outcome: Awaited<ReturnType<typeof readFeedPages>>;
  try {
    const initial = start ?? (await readFeedState(client, feedId));
    if (!initial) throw new Error("Missing feed");
    const current = { ...initial.checkpoint };
    checkpoint = current;
    counts = current.position.counts ?? emptyCounts;
    if (initial.address !== feed.propertyUrl.href)
      return { ...addressChanged, counts, pagesApplied };
    if (initial.wait) return { ...waiting, counts, pagesApplied };
    const startedAt = current.position.startedAt ?? invocationStartedAt;
    const mapChanges = listingChangesFor(feed);
    outcome = await readFeedPages(
      client,
      feed,
      current.position.completedMark,
      current.position.nextLink,
      async ({ records, nextLink }) => {
        const page = await applyListingPage(
          client,
          feedId,
          mapChanges(records),
          {
            initialDisclosures: disclosures,
            incremental: { checkpoint: current, nextLink, startedAt },
          },
        );
        if (!page.savedPosition) throw new Error("Missing saved feed position");
        pagesApplied += 1;
        counts = page.counts;
        current.position = page.savedPosition;
        current.version += 1n;
        return page.wait;
      },
      async () => {
        const position = {
          ...current.position,
          nextLink: null,
          pendingMark: null,
          recordState: "empty" as const,
          counts: undefined,
          startedAt: undefined,
        };
        await listingFeedTransaction(client, feedId, () =>
          saveFeedCheckpoint(client, feedId, { ...current, position }),
        );
        current.version += 1n;
      },
      pageLimit,
    );
  } catch (error) {
    if (error instanceof FeedPositionChanged) {
      return {
        code: "position_changed",
        nextStep: { kind: "none" },
        counts,
        pagesApplied,
      } as const;
    }
    outcome = { code: "write_failed" };
  }
  if (outcome.code === "waiting") return { ...waiting, counts, pagesApplied };
  if (outcome.code === "complete")
    return { ...completedRun(counts), pagesApplied };
  const result = {
    code: outcome.code,
    nextStep: nextStepFor(outcome, outcome.seconds),
    counts,
    pagesApplied,
  };
  if (outcome.code === "wait_save_failed" || outcome.code === "page_limit")
    return result;
  if (!checkpoint) return { ...result, outcomeSaved: false } as const;
  const { version } = checkpoint;
  const saveOutcome = () =>
    saveFeedOutcome(client, feedId, version, outcome, result.nextStep);
  try {
    await listingFeedTransaction(client, feedId, async () => {
      const current = await readFeedState(client, feedId);
      if (current?.checkpoint.version === version) await saveOutcome();
    });
    return result;
  } catch {
    return { ...result, outcomeSaved: false } as const;
  }
}
