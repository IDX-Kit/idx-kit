import type pg from "pg";
import { emptyCounts, readFeedState } from "../db/feed-sync-outcomes.ts";
import { syncFullScan } from "./full-scan.ts";
import { syncIncrementally } from "./incremental.ts";
import { addressChanged, feedHolds, waiting } from "./pages.ts";
import type { SyncFeed } from "./pages.ts";

type FeedState = Awaited<ReturnType<typeof readFeedState>>;
export type ScheduledRead = "scan" | "incremental";

export async function syncScheduled(
  client: pg.Client,
  feed: SyncFeed,
  state: FeedState,
  pageLimit = 1_000,
  previousRead: ScheduledRead | null = null,
) {
  const limit = Math.min(1_000, pageLimit);
  const { feedId } = feed;
  const scan = state?.status.scanInProgress || state?.scanDue;
  const mark = state?.checkpoint.position.completedMark;
  const kind = previousRead ?? (scan ? "scan" : mark ? "incremental" : null);
  function report<T extends object>(result: T, current: FeedState | null) {
    return {
      pagesApplied: 0,
      ...result,
      kind,
      status: current?.status ?? null,
      holds: feedHolds(current),
    };
  }

  const counts = emptyCounts;
  if (!state)
    return report(
      { code: "missing_feed", nextStep: { kind: "stop" }, counts } as const,
      state,
    );
  if (state.address !== feed.propertyUrl.href)
    return report({ ...addressChanged, counts }, state);
  if (state.wait) return report({ ...waiting, counts }, state);
  if (kind !== "scan" && !mark)
    return report({ code: "not_due", counts } as const, state);
  if (kind === "incremental" && state.stopped)
    return report(
      { code: "stopped", nextStep: { kind: "stop" }, counts } as const,
      state,
    );

  const result =
    kind === "scan"
      ? await syncFullScan(client, feed, { scheduled: true, pageLimit: limit })
      : await syncIncrementally(client, feed, limit, state);
  const current = await readFeedState(client, feedId).catch(() => null);
  return report(result, current);
}
