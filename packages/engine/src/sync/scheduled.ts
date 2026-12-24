import type pg from "pg";
import { emptyCounts, readFeedState } from "../db/feed-sync-outcomes.ts";
import { syncFullScan } from "./full-scan.ts";
import { syncIncrementally } from "./incremental.ts";
import { addressChanged, feedHolds, waiting } from "./pages.ts";
import type { SyncFeed } from "./pages.ts";

export async function syncScheduled(
  client: pg.Client,
  feed: SyncFeed,
  state: NonNullable<Awaited<ReturnType<typeof readFeedState>>>,
  pageLimit = 1_000,
) {
  const limit = Math.min(1_000, pageLimit);
  const { feedId } = feed;
  function report<T extends object>(
    result: T,
    current: Awaited<ReturnType<typeof readFeedState>> | null,
  ) {
    return {
      ...result,
      status: current?.status ?? null,
      holds: feedHolds(current),
    };
  }

  const counts = emptyCounts;
  if (state.address !== feed.propertyUrl.href)
    return report({ ...addressChanged, counts }, state);
  if (state.wait) return report({ ...waiting, counts }, state);
  const scan = state.status.scanInProgress || state.scanDue;
  if (!scan && !state.checkpoint.position.completedMark)
    return report({ code: "not_due", counts } as const, state);
  if (!scan && state.stopped)
    return report(
      { code: "stopped", nextStep: { kind: "stop" }, counts } as const,
      state,
    );

  const result = scan
    ? await syncFullScan(client, feed, { scheduled: true, pageLimit: limit })
    : await syncIncrementally(client, feed, limit, state);
  return report(result, await readFeedState(client, feedId).catch(() => null));
}
