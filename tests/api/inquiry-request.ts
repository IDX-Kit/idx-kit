import assert from "node:assert/strict";
import type pg from "pg";
import type { InquiryInput } from "@idx-kit/client";
import { validateResponse } from "./contract.ts";

const path = "/api/v1/inquiries";

export async function withHeldListing(
  db: pg.Client,
  check: (listingId: string, street: string) => Promise<void>,
) {
  const listingId = "lst_demo_0001";
  const setHeld = (held: boolean) =>
    db.query(
      `WITH changed AS (
       UPDATE idx.source_mappings
       SET held_at = CASE WHEN $2 THEN statement_timestamp() END
       WHERE listing_id = $1 RETURNING listing_id
     )
     UPDATE idx.listings SET entire_listing_display = NOT $2
     FROM changed WHERE id = changed.listing_id RETURNING address->>'line1' AS street`,
      [listingId, held],
    );
  try {
    const {
      rows: [listing],
    } = await setHeld(true);
    assert.ok(listing?.street);
    await check(listingId, listing.street);
  } finally {
    await setHeld(false);
  }
}

export async function postInquiry(
  secret: string,
  key: string,
  body: InquiryInput,
  status: number,
  {
    headers,
    signal,
  }: { headers?: Record<string, string>; signal?: AbortSignal } = {},
) {
  const response = await fetch(`http://127.0.0.1:8787${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secret}`,
      "Content-Type": "application/json",
      "Idempotency-Key": key,
      ...headers,
    },
    body: JSON.stringify(body),
    signal,
  });
  assert.equal(response.status, status);
  const content = await response.json();
  validateResponse(path, response, content, false, "post");
  return { response, content };
}
