import type pg from "pg";
import {
  allRejectedMessage,
  emptyCounts,
  hasUnplaceableRecords,
  readFeedState,
  saveFeedOutcome,
  unplaceableOutcome,
} from "../db/feed-sync-outcomes.ts";
import type { FeedNextStep, RecordCounts } from "../db/feed-sync-outcomes.ts";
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
import type { FeedHolds, SyncFeed } from "./pages.ts";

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

type FeedStart = FeedHolds & { checkpoint: FeedCheckpoint; more?: boolean };

// Each run uses its own connected writer client.
export function syncIncrementally(
  ...args: [pg.Client, SyncFeed, number?, FeedStart?]
) {
  const [client, feed] = args;
  const known: FeedHolds = { stopped: null };
  const result = runIncrementally(known, ...args);
  return withFeedHolds(client, feed.feedId, result, known);
}

async function runIncrementally(
  known: FeedHolds,
  client: pg.Client,
  feed: SyncFeed,
  pageLimit?: number,
  start?: FeedStart,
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
    Object.assign(known, initial, { skipRead: Boolean(initial.wait) });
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
        known.stopped = false;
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
        known.stopped = false;
      },
      known,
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
  if (outcome.code === "page_limit") known.skipRead = start?.more;
  if (outcome.code === "wait_save_failed" || outcome.code === "page_limit")
    return result;
  if (!checkpoint) return { ...result, outcomeSaved: false } as const;
  const { version } = checkpoint;
  const saveOutcome = () =>
    saveFeedOutcome(client, feedId, version, outcome, result.nextStep);
  try {
    if (result.nextStep.kind !== "stop") await saveOutcome();
    else
      known.stopped = await listingFeedTransaction(client, feedId, async () => {
        const current = await readFeedState(client, feedId);
        Object.assign(known, current);
        if (current?.checkpoint.version !== version) return current?.stopped;
        await saveOutcome();
        return true;
      });
    return result;
  } catch {
    return { ...result, outcomeSaved: false } as const;
  }
}
