import type pg from "pg";
import { mapResoRecord } from "../connectors/reso.ts";
import type { ResoConnector } from "../connectors/reso.ts";
import { readFeedState, saveFeedWait } from "../db/feed-sync-outcomes.ts";
import type { FeedNextStep, FeedWait } from "../db/feed-sync-outcomes.ts";
import type { ListingPageDisclosures } from "../db/listings.ts";

export interface SyncFeed {
  feedId: string;
  propertyUrl: URL;
  synthetic: boolean;
  disclosures: ListingPageDisclosures;
  connector: Pick<ResoConnector, "readPage">;
}

type PageResult = Awaited<ReturnType<ResoConnector["readPage"]>>;
type Page = Extract<PageResult, { code: "page" }>;
export type StoppedRun =
  | Exclude<PageResult, Page>
  | { code: "write_failed"; status?: number }
  | { code: "address_changed" | "page_limit" | "waiting" | "wait_save_failed" };

export function nextStepFor(
  outcome: StoppedRun,
  seconds?: number,
): FeedNextStep {
  if (
    outcome.code === "address_changed" ||
    outcome.code === "invalid_link" ||
    outcome.code === "page_too_large"
  )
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

export function feedHolds(
  state: { stopped: boolean; wait: FeedWait | null } | null | undefined,
) {
  return {
    known: state !== null,
    stopped: state === null ? null : (state?.stopped ?? false),
    wait: state?.wait ?? null,
    ...(state === null && { check: "status" as const }),
  };
}

export async function readFeedHolds(client: pg.Client, feedId: string) {
  return feedHolds(await readFeedState(client, feedId).catch(() => null));
}

export async function withFeedHolds<T extends Promise<object>>(
  client: pg.Client,
  feedId: string,
  run: T,
) {
  return { ...(await run), holds: await readFeedHolds(client, feedId) };
}

export const waiting = {
  code: "waiting",
  nextStep: { kind: "retry" },
} as const;

export const addressChanged = {
  code: "address_changed",
  nextStep: { kind: "stop" },
} as const;

type FeedRun = (StoppedRun | { code: "complete"; status?: number }) & {
  seconds?: number;
  pagesApplied?: number;
};

export async function readFeedPages(
  client: pg.Client,
  { connector, feedId, propertyUrl }: SyncFeed,
  completedMark: string | null,
  firstLink: string | null,
  applyPage: (page: Page) => Promise<{
    wait: FeedWait | null;
    address: string | null;
  }>,
  rejectContinuation: () => Promise<void>,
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
        const seconds = await saveFeedWait(client, feedId, page.retryAfter);
        return { ...page, seconds };
      } catch {
        return { code: "wait_save_failed" };
      }
    }
    const { wait, address } = await applyPage(page);
    nextLink = page.nextLink;
    if (nextLink === null) return { code: "complete" };
    applied += 1;
    // The page transaction read the address while holding the feed lock.
    if (address !== propertyUrl.href) return addressChanged;
    if (wait) return { code: "waiting", pagesApplied: applied };
    if (applied === pageLimit) return { code: "page_limit" };
  }
}
