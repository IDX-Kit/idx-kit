import type pg from "pg";
import {
  allRejectedMessage,
  emptyCounts,
  hasUnplaceableRecords,
  saveFeedOutcome,
  unplaceableOutcome,
} from "../db/feed-sync-outcomes.ts";
import type { FeedNextStep, RecordCounts } from "../db/feed-sync-outcomes.ts";
import {
  FeedPositionChanged,
  readFeedCheckpoint,
  saveFeedCheckpoint,
} from "../db/feed-sync-positions.ts";
import type { FeedCheckpoint } from "../db/feed-sync-positions.ts";
import { applyListingPage, listingFeedTransaction } from "../db/listings.ts";
import { logLine } from "../log.ts";
import { listingChangesFor, nextStepFor, readFeedPages } from "./pages.ts";
import type { SyncFeed } from "./pages.ts";

export function reportSyncStep(result: {
  code: string;
  counts: RecordCounts;
  nextStep?: FeedNextStep | { kind: "none" };
  message?: string;
  outcomeSaved?: false;
}) {
  const output = {
    code: result.code,
    nextStep: result.nextStep ?? { kind: "none" },
    counts: result.counts,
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
  start?: FeedCheckpoint,
) {
  const invocationStartedAt = new Date().toISOString();
  if (
    pageLimit !== undefined &&
    (!Number.isInteger(pageLimit) || pageLimit < 1)
  ) {
    throw new RangeError("Page limit must be a whole number of one or more");
  }
  const { feedId, disclosures, connector } = feed;
  let checkpoint: FeedCheckpoint | undefined;
  let counts = emptyCounts;
  let outcome: Awaited<ReturnType<typeof readFeedPages>>;
  try {
    const current = {
      ...(start ?? (await readFeedCheckpoint(client, feedId))),
    };
    checkpoint = current;
    counts = current.position.counts ?? emptyCounts;
    const startedAt = current.position.startedAt ?? invocationStartedAt;
    const mapChanges = listingChangesFor(feed);
    outcome = await readFeedPages(
      connector,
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
  if (outcome.code === "page_limit") {
    const nextStep: FeedNextStep = { kind: "retry" };
    return { code: "page_limit", nextStep, counts } as const;
  }
  if (outcome.code === "complete") return completedRun(counts);
  const result = { code: outcome.code, nextStep: nextStepFor(outcome), counts };
  if (!checkpoint) return { ...result, outcomeSaved: false } as const;
  const { version } = checkpoint;
  const { nextStep } = result;
  const saveOutcome = (savedAgainst: bigint) =>
    saveFeedOutcome(client, feedId, savedAgainst, outcome, nextStep);
  try {
    if (nextStep.kind === "stop" || nextStep.afterSeconds !== undefined) {
      await listingFeedTransaction(client, feedId, async () => {
        const current = await readFeedCheckpoint(client, feedId);
        if (nextStep.kind === "retry" || current.version === version) {
          await saveOutcome(current.version);
        }
      });
    } else {
      await saveOutcome(version);
    }
  } catch {
    return { ...result, outcomeSaved: false } as const;
  }
  return result;
}
