import type pg from "pg";
import {
  readScanCheckpoint,
  saveScanCheckpoint,
} from "../db/feed-scan-positions.ts";
import {
  allRejectedMessage,
  emptyCounts,
  hasUnplaceableRecords,
  unplaceableOutcome,
} from "../db/feed-sync-outcomes.ts";
import type { FeedNextStep, RecordCounts } from "../db/feed-sync-outcomes.ts";
import { FeedPositionChanged } from "../db/feed-sync-positions.ts";
import {
  applyListingPage,
  applyScanDisclosures,
  listingFeedTransaction,
} from "../db/listings.ts";
import {
  listingChangesFor,
  nextStepFor,
  readFeedPages,
  waitingResult,
  withFeedHolds,
} from "./pages.ts";
import type { FeedHolds, StoppedRun, SyncFeed } from "./pages.ts";

type ScanOutcome =
  | typeof unplaceableOutcome
  | { code: "complete" | "position_changed"; nextStep: { kind: "none" } }
  | { code: StoppedRun["code"]; nextStep: FeedNextStep }
  | { code: "empty_scan"; nextStep: { kind: "stop" } }
  | {
      code: "unreadable_keys";
      nextStep: { kind: "stop" };
      unreadableRecords: number;
    };

type ScanResult = ScanOutcome & {
  pagesRead: number;
  recordsSeen: number;
  listingsRemoved: number;
  counts: RecordCounts;
  message?: string;
};

// Each run uses its own connected writer client.
export function syncFullScan(client: pg.Client, feed: SyncFeed) {
  const known: FeedHolds = { stopped: null };
  const result = runFullScan(client, feed, known);
  return withFeedHolds(client, feed.feedId, result, known);
}

async function runFullScan(
  client: pg.Client,
  feed: SyncFeed,
  known: FeedHolds,
): Promise<ScanResult> {
  const { feedId, disclosures } = feed;
  const progress = { pagesRead: 0, recordsSeen: 0, listingsRemoved: 0 };
  let counts = emptyCounts;
  function finish(outcome: ScanOutcome, traversed = false): ScanResult {
    return {
      ...progress,
      ...outcome,
      counts,
      ...(traversed &&
        counts.accepted === 0 &&
        counts.rejected > 0 && {
          message: allRejectedMessage,
        }),
    };
  }

  try {
    const state = await listingFeedTransaction(client, feedId, async () => {
      const state = await readScanCheckpoint(client, feedId);
      Object.assign(known, state);
      const start = state.checkpoint;
      if (!state.wait && !start.active) {
        start.scanNumber += 1n;
        start.active = true;
        start.recordsSeen = 0;
        start.unreadableRecords = 0;
        start.counts = emptyCounts;
        await saveScanCheckpoint(client, feedId, start);
        start.version += 1n;
      }
      await applyScanDisclosures(client, feedId, disclosures);
      return state;
    });
    let checkpoint = state.checkpoint;
    counts = checkpoint.counts ?? emptyCounts;
    known.skipRead = Boolean(state.wait);
    if (state.wait) return finish(waitingResult(state.wait));
    const mapChanges = listingChangesFor(feed);
    const outcome = await readFeedPages(
      client,
      feed,
      null,
      checkpoint.nextLink,
      async ({ records, nextLink }) => {
        progress.pagesRead += 1;
        progress.recordsSeen += records.length;
        const changes = mapChanges(records);
        const next = { ...checkpoint, active: nextLink !== null, nextLink };
        const page = await applyListingPage(client, feedId, changes, {
          scan: next,
        });
        if (!page.scanCheckpoint)
          throw new Error("Missing saved scan checkpoint");
        checkpoint = { ...page.scanCheckpoint, version: next.version + 1n };
        counts = page.counts;
        progress.listingsRemoved = page.listingsRemoved;
        return page.wait;
      },
      async () => {
        const ended = {
          ...checkpoint,
          active: false,
          nextLink: null,
          counts: undefined,
        };
        await listingFeedTransaction(client, feedId, () =>
          saveScanCheckpoint(client, feedId, ended),
        );
      },
      known,
    );
    if (outcome.code === "waiting" && outcome.wait)
      return finish(waitingResult(outcome.wait));
    if (outcome.code !== "complete") {
      const nextStep = nextStepFor(outcome, outcome.seconds);
      return finish({ code: outcome.code, nextStep });
    }
    if (checkpoint.recordsSeen === 0) {
      return finish({
        code: "empty_scan",
        nextStep: { kind: "stop" },
      });
    }
    if (checkpoint.unreadableRecords > 0) {
      return finish(
        {
          code: "unreadable_keys",
          nextStep: { kind: "stop" },
          unreadableRecords: checkpoint.unreadableRecords,
        },
        true,
      );
    }
    if (hasUnplaceableRecords(counts)) return finish(unplaceableOutcome);
    return finish({ code: "complete", nextStep: { kind: "none" } }, true);
  } catch (error) {
    if (error instanceof FeedPositionChanged) {
      return finish({
        code: "position_changed",
        nextStep: { kind: "none" },
      });
    }
    return finish({ code: "write_failed", nextStep: { kind: "retry" } });
  }
}
