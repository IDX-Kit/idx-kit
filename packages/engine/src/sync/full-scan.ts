import type pg from "pg";
import {
  readScanCheckpoint,
  saveScanCheckpoint,
} from "../db/feed-scan-positions.ts";
import {
  allRejectedMessage,
  emptyCounts,
  hasUnplaceableRecords,
  readFeedState,
  unplaceableOutcome,
} from "../db/feed-sync-outcomes.ts";
import type {
  FeedNextStep,
  FeedWait,
  RecordCounts,
} from "../db/feed-sync-outcomes.ts";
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
  waitDetails,
  waitingResult,
} from "./pages.ts";
import type { StoppedRun, SyncFeed } from "./pages.ts";

type ScanOutcome =
  | typeof unplaceableOutcome
  | { code: "complete" | "position_changed"; nextStep: { kind: "none" } }
  | { code: StoppedRun["code"] | "stopped"; nextStep: FeedNextStep }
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
  waitUntil?: string;
  secondsLeft?: number;
};

// Each run uses its own connected writer client.
export async function syncFullScan(
  client: pg.Client,
  feed: SyncFeed,
): Promise<ScanResult> {
  const { feedId, disclosures } = feed;
  const progress = { pagesRead: 0, recordsSeen: 0, listingsRemoved: 0 };
  let counts = emptyCounts;
  let wait: FeedWait | null | undefined;
  function finish(outcome: ScanOutcome, traversed = false): ScanResult {
    return {
      ...progress,
      ...outcome,
      ...waitDetails(wait),
      counts,
      ...(traversed &&
        counts.accepted === 0 &&
        counts.rejected > 0 && {
          message: allRejectedMessage,
        }),
    };
  }

  try {
    let checkpoint = await listingFeedTransaction(client, feedId, async () => {
      const start = await readScanCheckpoint(client, feedId, true);
      if (start.wait) return start;
      if (!start.active) {
        start.scanNumber += 1n;
        start.active = true;
        start.recordsSeen = 0;
        start.unreadableRecords = 0;
        start.counts = emptyCounts;
        await saveScanCheckpoint(client, feedId, start);
        start.version += 1n;
      }
      await applyScanDisclosures(client, feedId, disclosures);
      return start;
    });
    counts = checkpoint.counts ?? emptyCounts;
    wait = checkpoint.wait;
    if (wait) return finish(waitingResult(wait));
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
    );
    wait = outcome.wait;
    if (outcome.code === "waiting" && wait) return finish(waitingResult(wait));
    if (outcome.code !== "complete") {
      if (
        outcome.code !== "page_limit" &&
        outcome.code !== "wait_save_failed" &&
        !wait
      )
        wait = (await readFeedState(client, feedId))?.wait;
      const nextStep = nextStepFor(outcome, outcome.seconds);
      if (wait?.stopped && nextStep.kind === "retry")
        return finish(waitingResult(wait));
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
