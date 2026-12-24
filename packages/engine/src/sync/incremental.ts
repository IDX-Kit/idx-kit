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
  waitDetails,
  waitingResult,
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
}) {
  const output = {
    code: result.code,
    nextStep: result.nextStep ?? { kind: "none" },
    counts: result.counts,
    ...(result.waitUntil && {
      waitUntil: result.waitUntil,
      secondsLeft: result.secondsLeft,
    }),
    ...(result.message && { message: result.message }),
  };
  console.log(
    logLine({
      operation: "listing.sync",
      ...output,
      ...(result.outcomeSaved === false && { outcomeSaved: false }),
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
        // This page advanced past any stop the wait check saw.
        return page.wait && { ...page.wait, stopped: false };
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
    return { ...waitingResult(outcome.wait), counts };
  if (outcome.code === "page_limit") {
    const nextStep: FeedNextStep = { kind: "retry" };
    return {
      code: "page_limit",
      nextStep,
      counts,
      ...waitDetails(outcome.wait),
    } as const;
  }
  if (outcome.code === "complete")
    return { ...completedRun(counts), ...waitDetails(outcome.wait) };
  const result = {
    code: outcome.code,
    nextStep: nextStepFor(outcome, outcome.seconds),
    counts,
  };
  if (outcome.code === "wait_save_failed") return result;
  if (!checkpoint) return { ...result, outcomeSaved: false } as const;
  const { version } = checkpoint;
  const saveOutcome = () =>
    saveFeedOutcome(client, feedId, version, outcome, result.nextStep);
  try {
    const wait =
      result.nextStep.kind === "stop"
        ? await listingFeedTransaction(client, feedId, async () => {
            const current = await readFeedState(client, feedId);
            if (current?.checkpoint.version === version) return saveOutcome();
            return current?.wait;
          })
        : await saveOutcome();
    if (wait?.stopped && result.nextStep.kind === "retry")
      return { ...waitingResult(wait), counts };
    return { ...result, ...waitDetails(wait) };
  } catch {
    return {
      ...result,
      ...waitDetails(outcome.wait),
      outcomeSaved: false,
    } as const;
  }
}
