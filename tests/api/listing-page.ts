import type pg from "pg";
import {
  applyDisclosures,
  listingFeedTransaction,
  updateListingFreshness,
  writeListingPage,
} from "@idx-kit/engine/src/db/listings.ts";
import type { Fixtures } from "@idx-kit/engine/src/connectors/fixture.ts";
import { listingDisclosures } from "@idx-kit/engine/src/domain/normalize.ts";
import type {
  ListingChange,
  ListingPageDisclosures,
} from "@idx-kit/engine/src/db/listings.ts";

export function fixtureDisclosures(
  fixtures: Fixtures,
  id: string,
): ListingPageDisclosures {
  const feed = fixtures.feeds.find((feed) => feed.id === id)!;
  return listingDisclosures.parse({
    approvedFeedBlocks: feed.blocks,
    approvedListingBlocks: fixtures.listings[0].blocks,
  });
}

export async function applyListingPage(
  client: pg.Client,
  feedId: string,
  changes: readonly ListingChange[],
  { initialDisclosures }: { initialDisclosures?: ListingPageDisclosures } = {},
) {
  return listingFeedTransaction(client, feedId, async () => {
    if (initialDisclosures) {
      const {
        rows: [feed],
      } = await client.query(
        "SELECT applied_disclosures FROM idx.feeds WHERE id = $1",
        [feedId],
      );
      if (!feed?.applied_disclosures)
        await applyDisclosures(client, feedId, initialDisclosures);
    }
    const result = await writeListingPage(client, feedId, changes);
    await updateListingFreshness(client, [feedId]);
    return result;
  });
}
