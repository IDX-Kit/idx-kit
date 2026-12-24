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
  listingChangesFor,
  nextStepFor,
  readFeedPages,
  waitingResult,
  withFeedHolds,
} from "./pages.ts";
import type { SyncFeed } from "./pages.ts";

export function reportSyncStep(result: {
  code: string;
  counts: RecordCounts;
  nextStep?: FeedNextStep | { kind: "none" };
  message?: string;
  outcomeSaved?: false;
  waitUntil?: string;
  secondsLeft?: number;
  stopped?: boolean | null;
  pagesApplied?: number;
}) {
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
export function syncIncrementally(
  ...args: Parameters<typeof runIncrementally>
) {
  const [client, feed] = args;
  return withFeedHolds(client, feed.feedId, runIncrementally(...args));
}

async function runIncrementally(
  client: pg.Client,
  feed: SyncFeed,
  pageLimit?: number,
  start?: { checkpoint: FeedCheckpoint; wait: FeedWait | null },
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
  let outcome: Awaited<ReturnType<typeof readFeedPages>>;
  try {
    const initial = start ?? (await readFeedState(client, feedId));
    if (!initial) throw new Error("Missing feed");
    const current = { ...initial.checkpoint };
    checkpoint = current;
    counts = current.position.counts ?? emptyCounts;
    if (initial.wait) return { ...waitingResult(initial.wait), counts };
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
      } as const;
    }
    outcome = { code: "write_failed" };
  }
  if (outcome.code === "waiting" && outcome.wait)
    return { ...waitingResult(outcome.wait, outcome.pagesApplied), counts };
  if (outcome.code === "complete") return completedRun(counts);
  const result = {
    code: outcome.code,
    nextStep: nextStepFor(outcome, outcome.seconds),
    counts,
  };
  if (outcome.code === "wait_save_failed" || outcome.code === "page_limit")
    return result;
  if (!checkpoint) return { ...result, outcomeSaved: false } as const;
  const { version } = checkpoint;
  const saveOutcome = () =>
    saveFeedOutcome(client, feedId, version, outcome, result.nextStep);
  try {
    if (result.nextStep.kind !== "stop") await saveOutcome();
    else
      await listingFeedTransaction(client, feedId, async () => {
        const current = await readFeedState(client, feedId);
        if (current?.checkpoint.version === version) await saveOutcome();
      });
    return result;
  } catch {
    return { ...result, outcomeSaved: false } as const;
  }
}
