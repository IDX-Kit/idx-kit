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
import type { FeedNextStep, RecordCounts } from "../db/feed-sync-outcomes.ts";
import { FeedPositionChanged } from "../db/feed-sync-positions.ts";
import {
  applyListingPage,
  applyScanDisclosures,
  listingFeedTransaction,
} from "../db/listings.ts";
import {
  addressChanged,
  listingChangesFor,
  nextStepFor,
  readFeedPages,
  waiting,
} from "./pages.ts";
import type { StoppedRun, SyncFeed } from "./pages.ts";

type ScanOutcome =
  | typeof unplaceableOutcome
  | typeof addressChanged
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
  pagesApplied: number;
  recordsSeen: number;
  listingsRemoved: number;
  counts: RecordCounts;
  message?: string;
};

// Each run uses its own connected writer client.
export async function syncFullScan(
  client: pg.Client,
  feed: SyncFeed,
  {
    scheduled = false,
    pageLimit,
  }: { scheduled?: boolean; pageLimit?: number } = {},
): Promise<ScanResult> {
  const { feedId, disclosures } = feed;
  const progress = { pagesRead: 0, recordsSeen: 0, listingsRemoved: 0 };
  let pagesApplied = 0;
  let counts = emptyCounts;
  function finish(outcome: ScanOutcome, traversed = false): ScanResult {
    return {
      ...progress,
      pagesApplied,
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
      if (state.address !== feed.propertyUrl.href) return;
      const start = state.checkpoint;
      if (!state.wait && !start.active) {
        if (scheduled && !(await readFeedState(client, feedId))?.scanDue)
          throw new FeedPositionChanged();
        start.scanNumber += 1n;
        start.active = true;
        start.recordsSeen = 0;
        start.unreadableRecords = 0;
        start.counts = emptyCounts;
        await saveScanCheckpoint(client, feedId, start);
        start.version += 1n;
      }
      if (!scheduled) await applyScanDisclosures(client, feedId, disclosures);
      return state;
    });
    if (!state) return finish(addressChanged);
    let checkpoint = state.checkpoint;
    counts = checkpoint.counts ?? emptyCounts;
    if (state.wait) return finish(waiting);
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
          initialDisclosures: disclosures,
          scan: next,
        });
        if (!page.scanCheckpoint)
          throw new Error("Missing saved scan checkpoint");
        pagesApplied += 1;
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
      pageLimit,
    );
    if (outcome.code === "waiting") return finish(waiting);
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
