import type pg from "pg";
import { mapResoRecord } from "../connectors/reso.ts";
import type { ResoConnector } from "../connectors/reso.ts";
import { readFeedState, saveFeedWait } from "../db/feed-sync-outcomes.ts";
import type { FeedNextStep, FeedWait } from "../db/feed-sync-outcomes.ts";
import type { ListingPageDisclosures } from "../db/listings.ts";

export interface SyncFeed {
  feedId: string;
  synthetic: boolean;
  disclosures: ListingPageDisclosures;
  connector: Pick<ResoConnector, "readPage">;
}

type PageResult = Awaited<ReturnType<ResoConnector["readPage"]>>;
type Page = Extract<PageResult, { code: "page" }>;
export type StoppedRun =
  | Exclude<PageResult, Page>
  | { code: "write_failed"; status?: number }
  | { code: "page_limit" | "waiting" | "wait_save_failed" };

export function nextStepFor(
  outcome: StoppedRun,
  seconds?: number,
): FeedNextStep {
  if (outcome.code === "invalid_link" || outcome.code === "page_too_large")
    return { kind: "stop" };
  if (outcome.code === "http_error" && outcome.status !== undefined) {
    const { status } = outcome;
    if (seconds !== undefined) return { kind: "retry", afterSeconds: seconds };
    if (status !== 408 && status !== 429 && (status < 500 || status >= 600)) {
      return { kind: "stop" };
    }
  }
  return { kind: "retry" };
}

export function listingChangesFor({ synthetic }: SyncFeed) {
  // PostgreSQL supplies the ingest time when the page is written.
  const metadata = { synthetic, ingestedAt: null };
  return (records: unknown[]) =>
    records.map((record) => mapResoRecord(record, metadata));
}

type SavedHolds = { wait?: FeedWait | null; stopped?: boolean | null };
export type FeedHolds = SavedHolds & { skipRead?: boolean };

export async function withFeedHolds<T>(
  client: pg.Client,
  feedId: string,
  result: T | Promise<T>,
  known: FeedHolds,
) {
  const output = await result;
  const state = known.skipRead
    ? known
    : await readFeedState(client, feedId).catch(() => known);
  const stopped = state?.stopped;
  return {
    ...output,
    ...state?.wait,
    ...(stopped !== undefined && stopped !== false && { stopped }),
  };
}

export function waitingResult(wait: FeedWait, pagesApplied?: number) {
  return {
    code: "waiting",
    nextStep: { kind: "retry", afterSeconds: wait.secondsLeft },
    ...(pagesApplied !== undefined && { pagesApplied }),
  } as const;
}

type FeedRun = (StoppedRun | { code: "complete"; status?: number }) & {
  wait?: FeedWait | null;
  seconds?: number;
  pagesApplied?: number;
};

export async function readFeedPages(
  client: pg.Client,
  { connector, feedId }: SyncFeed,
  completedMark: string | null,
  firstLink: string | null,
  applyPage: (page: Page) => Promise<FeedWait | null>,
  rejectContinuation: () => Promise<void>,
  known: FeedHolds,
  pageLimit = 1_000,
): Promise<FeedRun> {
  let nextLink = firstLink;
  let applied = 0;
  while (true) {
    const page = await connector.readPage(completedMark, nextLink);
    if (page.code === "continuation_rejected" && nextLink !== null) {
      await rejectContinuation();
    }
    if (page.code !== "page") {
      if (page.retryAfter === undefined) return page;
      try {
        const saved = await saveFeedWait(client, feedId, page.retryAfter);
        if (saved.wait) known.wait = saved.wait;
        return { ...page, seconds: saved.seconds };
      } catch {
        return { code: "wait_save_failed" };
      }
    }
    const wait = await applyPage(page);
    known.wait = wait;
    nextLink = page.nextLink;
    if (nextLink === null) return { code: "complete" };
    applied += 1;
    if (wait) return { code: "waiting", wait, pagesApplied: applied };
    if (applied === pageLimit) return { code: "page_limit" };
  }
}
