import type pg from "pg";
import type { DisplayBlock } from "@idx-kit/client";
import {
  listingDisclosures,
  listingStatus,
  normalize,
  normalizeFacts,
  sourceKeySchema,
  timestampSchema,
} from "../domain/normalize.ts";
import type {
  FixtureRecord,
  NormalizedFacts,
  NormalizedListing,
  WithheldField,
} from "../domain/normalize.ts";
import {
  propertyDetails,
  publicDetailNames,
} from "../domain/property-details.ts";
import type { DetailSettings } from "../domain/property-details.ts";

export const listingPageLimit = 200;
export const clockSkewAllowanceMs = 5 * 60 * 1000;

type ListingChangeSource = Record<string, unknown>;

export type ListingChange = {
  sourceKey: string;
  revision: string;
} & (
  | { kind: "withdrawn" | "deleted" }
  | {
      kind: "upsert";
      listing: {
        synthetic: boolean;
        withheldFields?: WithheldField[];
        ingestedAt: string | null;
        source: ListingChangeSource;
      };
    }
);

// Approved separately from records. These blocks contain feed or broker
// notices and assets and never incorporate facts or photos from a property.
export interface ListingPageDisclosures {
  approvedFeedBlocks: DisplayBlock[];
  approvedListingBlocks: DisplayBlock[];
  approvedPageBlocks?: DisplayBlock[];
}

interface PageRow<Listing = NormalizedListing> {
  source_key: string;
  revision: string | null;
  candidate: string;
  listing: Listing | null;
  details?: string;
}

interface Stored {
  source_key: string;
  revision: string | null;
  withheld: WithheldField[] | null;
  held: boolean;
}

interface SelectedChange<Listing = NormalizedFacts> extends PageRow<Listing> {
  index: number;
  withdrawn?: boolean;
}

interface Candidate<Listing = NormalizedFacts> extends SelectedChange<Listing> {
  source: ListingChangeSource;
}

type IndexedChange = { change: ListingChange; index: number };

function isRemoved(source: ListingChangeSource, fixture: boolean) {
  return (
    source.InternetEntireListingDisplayYN === false ||
    listingStatus(source.StandardStatus, fixture).removed
  );
}

export async function lockListingFeeds(client: pg.Client, feedIds: string[]) {
  // Sort by the lock key so hash collisions also preserve the lock order.
  await client.query(
    `SELECT pg_advisory_xact_lock(711002, hashtext(feed_id))
    FROM unnest($1::text[]) AS feeds(feed_id)
    ORDER BY hashtext(feed_id)`,
    [feedIds],
  );
}

export async function listingFeedTransaction<T>(
  client: pg.Client,
  feedId: string,
  write: () => Promise<T>,
) {
  await client.query("BEGIN");
  try {
    await lockListingFeeds(client, [feedId]);
    const result = await write();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

export async function applyDisclosures(
  client: pg.Client,
  feedId: string,
  disclosures: ListingPageDisclosures,
) {
  const applied = JSON.stringify(validatedDisclosures(disclosures));
  const { rows } = await client.query<{ changed: boolean }>(
    `SELECT applied_disclosures IS DISTINCT FROM $2::jsonb AS changed
    FROM idx.feeds WHERE id = $1`,
    [feedId, applied],
  );
  if (!rows.length) throw new Error("Missing feed");
  if (rows[0].changed) await writeAppliedDisclosures(client, feedId, applied);
}

export async function applyDetailSettings(
  client: pg.Client,
  feedId: string,
  settings?: DetailSettings,
) {
  await client.query(
    `UPDATE idx.feeds SET public_detail_names = $2::text[]
    WHERE id = $1 AND public_detail_names IS DISTINCT FROM $2::text[]`,
    [feedId, publicDetailNames(settings)],
  );
}

function validatedDisclosures(disclosures: ListingPageDisclosures) {
  const { approvedPageBlocks = [], ...blocks } =
    listingDisclosures.parse(disclosures);
  return { ...blocks, approvedPageBlocks };
}
type AppliedDisclosures = ReturnType<typeof validatedDisclosures>;

// The caller holds the feed lock. Update the public copies with the configuration.
async function writeAppliedDisclosures(
  client: pg.Client,
  feedId: string,
  disclosures: string,
) {
  await client.query(
    `WITH updated AS (
      UPDATE idx.listings l SET display_blocks = $2::jsonb->'approvedListingBlocks',
        page_blocks = $2::jsonb->'approvedPageBlocks'
      FROM idx.source_mappings m
      WHERE m.feed_id = $1 AND m.listing_id = l.id
      RETURNING 1
    )
    UPDATE idx.feeds SET applied_disclosures = $2::jsonb,
      display_blocks = $2::jsonb->'approvedFeedBlocks'
    WHERE id = $1`,
    [feedId, disclosures],
  );
}

export async function updateListingFreshness(
  client: pg.Client,
  feedIds: string[],
) {
  await client.query(
    `UPDATE idx.feeds f SET oldest_listing_ingested_at = (
      SELECT min(l.ingested_at) FROM idx.source_mappings m
      JOIN idx.listings l ON l.id = m.listing_id
      WHERE m.feed_id = f.id AND l.entire_listing_display
    ), listings_changed = false
    WHERE f.id = ANY($1::text[]) AND f.listings_changed`,
    [feedIds],
  );
}

const markListingsChanged = `UPDATE idx.feeds SET listings_changed = true
  WHERE id = $1 AND NOT listings_changed`;

async function writePage(client: pg.Client, feedId: string, rows: PageRow[]) {
  if (!rows.length) return;
  // Claim identities before touching facts. The feed lock holds the selected state.
  // Carry details as text through the batch envelope to preserve their number tokens.
  await client.query(
    `WITH incoming AS MATERIALIZED (
      SELECT source_key, revision, candidate, listing, details
      FROM jsonb_to_recordset($2::jsonb)
        AS (source_key text, revision timestamptz, candidate text, listing jsonb, details text)
    ), accepted AS (
      INSERT INTO idx.source_mappings
        (feed_id, source_key, listing_id, source_revision)
      SELECT $1, source_key, candidate, revision
      FROM incoming
      ON CONFLICT (feed_id, source_key) DO UPDATE
      SET source_revision = EXCLUDED.source_revision
      RETURNING source_key, listing_id, held_at
    ), changes AS (
      SELECT accepted.listing_id, incoming.details,
        CASE WHEN accepted.held_at IS NULL THEN incoming.listing END AS listing
      FROM accepted JOIN incoming USING (source_key)
    ), removed AS (
      DELETE FROM idx.listings l USING changes c
      WHERE l.id = c.listing_id AND c.listing IS NULL
    ), stored AS (
      INSERT INTO idx.listings
        (id, synthetic, status, price, currency, address, bedrooms, images,
         withheld_fields, entire_listing_display, display_blocks, page_blocks,
         source_updated_at, ingested_at, property_details)
      SELECT listing_id, (facts->>'synthetic')::boolean, facts->>'status',
        (facts->'price'->>'amount')::numeric, facts->'price'->>'currency',
        NULLIF(facts->'address', 'null'::jsonb), (facts->>'bedrooms')::bigint,
        NULLIF(facts->'images', 'null'::jsonb),
        ARRAY(SELECT jsonb_array_elements_text(facts->'withheldFields')),
        true, listing->'blocks', listing->'pageBlocks',
        (listing->>'sourceUpdatedAt')::timestamptz,
        COALESCE((listing->>'ingestedAt')::timestamptz, statement_timestamp()),
        details::json
      FROM changes CROSS JOIN LATERAL (SELECT listing->'facts' AS facts) projected
      WHERE listing IS NOT NULL
      ON CONFLICT (id) DO UPDATE SET
        synthetic=EXCLUDED.synthetic, status=EXCLUDED.status, price=EXCLUDED.price,
        currency=EXCLUDED.currency, address=EXCLUDED.address, bedrooms=EXCLUDED.bedrooms,
        images=EXCLUDED.images, withheld_fields=EXCLUDED.withheld_fields,
        entire_listing_display=true,
        display_blocks=EXCLUDED.display_blocks, page_blocks=EXCLUDED.page_blocks,
        source_updated_at=EXCLUDED.source_updated_at, ingested_at=EXCLUDED.ingested_at,
        property_details=EXCLUDED.property_details
    ) ${markListingsChanged}`,
    [feedId, JSON.stringify(rows)],
  );
}

type HoldTarget = { source_key: string; candidate: string };

export async function holdListings(
  client: pg.Client,
  feedId: string,
  holds: HoldTarget[],
) {
  await client.query(
    `WITH held AS (
      INSERT INTO idx.source_mappings AS m (feed_id, source_key, listing_id, held_at, checked_at)
      SELECT $1, source_key, candidate, statement_timestamp(), statement_timestamp()
      FROM jsonb_to_recordset($2::jsonb) AS incoming(source_key text, candidate text)
      ON CONFLICT (feed_id, source_key) DO UPDATE SET
        held_at = EXCLUDED.held_at, checked_at = EXCLUDED.checked_at,
        source_revision = CASE WHEN m.held_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM idx.listings WHERE id = m.listing_id)
          THEN m.source_revision + interval '1 microsecond' ELSE m.source_revision END
      RETURNING listing_id
    ), removed AS (
      DELETE FROM idx.listings WHERE id IN (SELECT listing_id FROM held)
    ) ${markListingsChanged}`,
    [feedId, JSON.stringify(holds)],
  );
}

async function readExisting(client: pg.Client, feedId: string, keys: string[]) {
  const { rows } = await client.query<Stored>(
    `SELECT m.source_key, m.held_at IS NOT NULL AS held,
      CASE WHEN m.source_revision >= timestamptz '0001-01-01 00:00:00+00' THEN
        to_char(m.source_revision AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END AS revision,
      l.withheld_fields AS withheld
    FROM idx.source_mappings m LEFT JOIN idx.listings l ON l.id = m.listing_id
    WHERE m.feed_id = $1 AND m.source_key = ANY($2::text[])`,
    [feedId, keys],
  );
  return new Map(rows.map((row) => [row.source_key, row]));
}

function validateNewKey(feedId: string, sourceKey: string, stored?: Stored) {
  // Existing keys have already fit the index. Leave headroom for new composite keys.
  const bytes = Buffer.byteLength(sourceKey);
  return (
    stored !== undefined ||
    (bytes <= 1024 && Buffer.byteLength(feedId) + bytes <= 2048)
  );
}

function selectChange<Listing extends NormalizedFacts>(
  rows: Candidate<Listing>[],
  stored: Stored | undefined,
  mode: "fixture" | "stream" | "confirm",
): SelectedChange<Listing> | undefined {
  // Higher revisions win. Ties combine field restrictions, and a removal wins
  // a tie.
  const revision = rows.reduce((latest, row) => {
    return row.revision !== null && (latest === null || row.revision > latest)
      ? row.revision
      : latest;
  }, stored?.revision ?? null);
  const latest = rows.filter((row) => row.revision === revision);
  const removal =
    latest.find((row) => row.withdrawn) ??
    latest.find((row) => row.listing === null);
  const confirmedHold = mode === "confirm" && stored?.held;
  const sameRevision = stored !== undefined && stored.revision === revision;
  if (sameRevision && stored.withheld === null && !confirmedHold) return;
  if (removal) {
    const { candidate, index, source_key } = removal;
    return {
      candidate,
      index,
      source_key,
      revision,
      listing: null,
      withdrawn: removal.withdrawn,
    };
  }

  const alive = latest.flatMap((row) =>
    row.listing ? [{ row, listing: row.listing }] : [],
  );
  if (!alive.length) return;
  const fields = new Set<WithheldField>(
    sameRevision ? (stored.withheld ?? []) : [],
  );
  const before = fields.size;
  for (const { listing } of alive) {
    for (const field of listing.facts.withheldFields) fields.add(field);
  }
  if (
    sameRevision &&
    fields.size === before &&
    mode !== "fixture" &&
    !confirmedHold
  )
    return;

  let winner = alive[0];
  let winnerText: string | undefined;
  for (const candidate of alive.slice(1)) {
    const difference =
      candidate.listing.facts.withheldFields.length -
      winner.listing.facts.withheldFields.length;
    if (difference < 0) continue;
    let text: string | undefined;
    if (difference === 0) {
      text = JSON.stringify(candidate.listing);
      winnerText ??= JSON.stringify(winner.listing);
      if (text >= winnerText) continue;
    }
    winner = candidate;
    winnerText = text;
  }
  const { facts } = winner.listing;
  if (fields.has("address")) facts.images = [];
  for (const field of fields) facts[field] = null;
  facts.withheldFields = [...fields].sort();
  const { candidate, index, source_key, source } = winner.row;
  return {
    candidate,
    index,
    source_key,
    revision,
    listing: winner.listing,
    details: propertyDetails(source, fields),
    withdrawn: winner.row.withdrawn,
  };
}

// Seed already owns the transaction and locks. Equal revisions can refresh
// synthetic facts during reseeding, with tombstones still winning ties.
export async function writeFixturePages(
  client: pg.Client,
  feedId: string,
  records: FixtureRecord[],
) {
  for (let start = 0; start < records.length; start += listingPageLimit) {
    const candidates = records
      .slice(start, start + listingPageLimit)
      .map((record, index) => {
        if (
          record.synthetic !== true ||
          record.publicId.length > 128 ||
          !/^lst_[A-Za-z0-9_-]+$/.test(record.publicId)
        )
          throw new Error("Invalid fixture identity");
        const listing = normalize(record);
        return {
          index,
          source_key: record.source.ListingKey,
          source: record.source,
          revision: listing.sourceUpdatedAt,
          candidate: record.publicId,
          listing: isRemoved(record.source, true) ? null : listing,
        };
      });
    const groups = Map.groupBy(candidates, (row) => row.source_key);
    const existing = await readExisting(client, feedId, [...groups.keys()]);
    const rows: PageRow[] = [];
    for (const [key, changes] of groups) {
      const stored = existing.get(key);
      if (!validateNewKey(feedId, key, stored))
        throw new Error("Invalid source key");
      const selected = selectChange(changes, stored, "fixture");
      if (selected) rows.push(selected);
    }
    await writePage(client, feedId, rows);
  }
  await client.query("SELECT idx.refresh_search_detail_catalog($1)", [feedId]);
}

type RejectionCode =
  "invalid_key" | "invalid_change" | "invalid_revision" | "future_revision";

function selectPageChanges(
  feedId: string,
  groups: Map<string, IndexedChange[]>,
  existing: Map<string, Stored>,
  lookup: boolean,
) {
  const latestAllowed = timestampSchema.parse(
    new Date(Date.now() + clockSkewAllowanceMs).toISOString(),
  );
  const rejected: { index: number; code: RejectionCode; hold?: boolean }[] = [];
  const holds: HoldTarget[] = [];
  const rows: SelectedChange[] = [];
  const earlier: SelectedChange[][] = [];
  for (const [key, group] of groups) {
    const stored = existing.get(key);
    if (
      !sourceKeySchema.safeParse(key).success ||
      !validateNewKey(feedId, key, stored)
    ) {
      for (const { index } of group)
        rejected.push({ index, code: "invalid_key" });
      continue;
    }
    const candidates: Candidate[] = [];
    const candidate = `lst_${crypto.randomUUID()}`;
    let held = false;
    for (const { change, index } of group) {
      const upsert =
        change.kind === "upsert" && !isRemoved(change.listing.source, false)
          ? change.listing
          : null;
      const restricts =
        !upsert ||
        upsert.source.InternetAddressDisplayYN !== true ||
        upsert.source.InternetEntireListingDisplayYN !== true ||
        Boolean(upsert.withheldFields?.length);
      const timestamp = timestampSchema.safeParse(change.revision);
      const revision = timestamp.success ? timestamp.data : null;
      if (revision === null || revision > latestAllowed) {
        const code = timestamp.success ? "future_revision" : "invalid_revision";
        rejected.push({ index, code, hold: restricts });
        held ||= restricts;
        continue;
      }
      let listing: NormalizedFacts | null = null;
      if (upsert) {
        try {
          listing = normalizeFacts(upsert, revision);
        } catch {
          rejected.push({ index, code: "invalid_change" });
          if (lookup && !restricts) continue;
        }
      }
      candidates.push({
        index,
        source_key: key,
        revision,
        candidate,
        listing,
        source: upsert?.source ?? {},
        withdrawn: !upsert,
      });
    }
    if (held) holds.push({ source_key: key, candidate });
    const selected = selectChange(
      candidates,
      stored,
      lookup ? "confirm" : "stream",
    );
    if (selected) {
      rows.push(selected);
      // Keep the final selection in charge of holds and lookup releases.
      // Each earlier batch may contain at most one version per home.
      if (selected.listing && !held && !stored?.held && candidates.length > 1) {
        const versions = Map.groupBy(candidates, (row) => row.revision);
        versions.delete(selected.revision);
        let batch = 0;
        const times = [...versions.keys()].sort((a, b) =>
          (a ?? "").localeCompare(b ?? ""),
        );
        for (const revision of times) {
          const prior = selectChange(versions.get(revision)!, stored, "stream");
          if (!prior?.listing && !prior?.withdrawn) continue;
          earlier[batch] ??= [];
          earlier[batch].push(prior);
          batch++;
        }
      }
      if (!selected.listing && !selected.withdrawn && !held)
        holds.push(selected);
    }
  }
  return { rows, earlier, holds, rejected };
}

// The caller owns the transaction and feed lock.
export async function writeListingPage(
  client: pg.Client,
  feedId: string,
  changes: readonly ListingChange[],
  lookup = false,
) {
  if (changes.length > listingPageLimit)
    throw new Error("Listing page too large");
  const indexed = changes.map((change, index) => ({ change, index }));
  const groups = Map.groupBy(indexed, ({ change }) => change.sourceKey);
  const existing = changes.length
    ? await readExisting(
        client,
        feedId,
        [...groups.keys()].filter(
          (key) => sourceKeySchema.safeParse(key).success,
        ),
      )
    : new Map<string, Stored>();
  const { rows, earlier, holds, rejected } = selectPageChanges(
    feedId,
    groups,
    existing,
    lookup,
  );
  if (holds.length) await holdListings(client, feedId, holds);
  if (rows.length) {
    const {
      rows: [feed],
    } = await client.query<{
      applied_disclosures: AppliedDisclosures | null;
      keep_listing_history: boolean;
    }>(
      "SELECT applied_disclosures, keep_listing_history FROM idx.feeds WHERE id = $1",
      [feedId],
    );
    if (!feed?.applied_disclosures)
      throw new Error("Missing applied disclosures");
    const { approvedListingBlocks: blocks, approvedPageBlocks: pageBlocks } =
      feed.applied_disclosures;
    const released = lookup
      ? rows.filter((row) => row.withdrawn || row.listing)
      : [];
    if (released.length)
      await client.query(
        "UPDATE idx.source_mappings SET held_at = NULL WHERE feed_id = $1 AND source_key = ANY($2::text[])",
        [feedId, released.map((row) => row.source_key)],
      );
    // Withdrawals and restrictions still apply to previously saved history.
    const batches = feed.keep_listing_history
      ? earlier
      : earlier.map((batch) =>
          batch.filter(
            (row) =>
              row.withdrawn ||
              row.listing?.facts.withheldFields.some(
                (field) => field === "price" || field === "status",
              ),
          ),
        );
    batches.push(rows);
    for (const batch of batches) {
      await writePage(
        client,
        feedId,
        batch.map((row) => ({
          ...row,
          listing: row.listing && { ...row.listing, blocks, pageBlocks },
        })),
      );
    }
  }
  const applied = new Set(rows.map(({ index }) => index));
  return {
    counts: {
      accepted: changes.length - rejected.length,
      rejected: rejected.length,
    },
    rejected: rejected
      .sort((a, b) => a.index - b.index)
      .map(({ index, code, hold }) => ({
        index,
        code,
        hidden: hold === true || applied.has(index),
      })),
  };
}
