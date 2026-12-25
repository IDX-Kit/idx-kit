import { randomUUID } from "node:crypto";
import type { ValidatedInquiry } from "../domain/inquiry.ts";
import { readQuery } from "./read.ts";
import type { Database } from "./read.ts";

export interface ReceiptRow {
  id: string;
  received_at: Date;
}
export interface InquiryRow extends ReceiptRow {
  body_hash: string;
}
export function inquiryQueries(pool: Database) {
  return {
    async inquiryByKey(
      site: string,
      key: string,
    ): Promise<InquiryRow | undefined> {
      return (
        await readQuery<InquiryRow>(
          pool,
          "SELECT id, received_at, body_hash FROM idx.inquiries WHERE site_id=$1 AND idempotency_key=$2",
          [site, key],
          "inquiry.replay",
        )
      )[0];
    },
    async inquiryReceipt(
      site: string,
      id: string,
    ): Promise<ReceiptRow | undefined> {
      return (
        await readQuery<ReceiptRow>(
          pool,
          "SELECT id, received_at FROM idx.inquiries WHERE site_id=$1 AND id=$2",
          [site, id],
          "inquiry.receipt",
        )
      )[0];
    },
    async insertInquiry(
      site: string,
      key: string,
      hash: string,
      input: ValidatedInquiry,
      enforceLimit: boolean,
    ): Promise<InquiryRow | undefined> {
      return (
        await readQuery<InquiryRow>(
          pool,
          `INSERT INTO idx.inquiries
          (id, site_id, listing_id, form, visitor_name, visitor_email, visitor_phone, message, context, idempotency_key, body_hash)
          SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11
          WHERE CASE WHEN $12::boolean THEN idx.can_save_inquiry($2) ELSE true END
          ON CONFLICT (site_id, idempotency_key) DO NOTHING
          RETURNING id, received_at, body_hash`,
          [
            `inq_${randomUUID()}`,
            site,
            input.listingId ?? null,
            input.form ?? null,
            input.visitor.name,
            input.visitor.email ?? null,
            input.visitor.phone ?? null,
            input.message ?? null,
            JSON.stringify(input.context),
            key,
            hash,
            enforceLimit,
          ],
          "inquiry.insert",
        )
      )[0];
    },
  };
}
