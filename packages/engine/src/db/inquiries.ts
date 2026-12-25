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
interface PendingEmail extends ReceiptRow {
  site_id: string;
  input: ValidatedInquiry;
}

const unsentEmail = "email_requested AND email_sent_at IS NULL";
// End retries before the mail provider's 24-hour idempotency window can expire.
const emailCutoff = "now() - interval '23 hours'";

export function inquiryQueries(pool: Database) {
  return {
    pendingInquiryEmails() {
      return readQuery<PendingEmail>(
        pool,
        `SELECT id, site_id, received_at, jsonb_strip_nulls(jsonb_build_object(
          'listingId', listing_id, 'form', form, 'message', message,
          'visitor', jsonb_build_object('name', visitor_name, 'email', visitor_email, 'phone', visitor_phone),
          'context', context
        )) AS input
        FROM idx.inquiries WHERE ${unsentEmail}
          AND received_at > ${emailCutoff}
          AND received_at <= now() - interval '1 minute'
        ORDER BY received_at, id LIMIT 10`,
        [],
        "inquiry.email.pending",
      );
    },
    async inquiryEmailCounts() {
      const [counts] = await readQuery<{ waiting: number; expired: number }>(
        pool,
        `SELECT (count(*) FILTER (WHERE received_at > ${emailCutoff}))::int AS waiting,
          (count(*) FILTER (WHERE received_at <= ${emailCutoff}))::int AS expired
        FROM idx.inquiries WHERE ${unsentEmail}`,
        [],
        "inquiry.email.count",
      );
      return counts;
    },
    async markInquiryEmailed(id: string) {
      await readQuery(
        pool,
        `UPDATE idx.inquiries SET email_sent_at = clock_timestamp()
        WHERE id = $1 AND email_sent_at IS NULL`,
        [id],
        "inquiry.email.mark",
      );
    },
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
      emailRequested: boolean,
    ): Promise<InquiryRow | undefined> {
      return (
        await readQuery<InquiryRow>(
          pool,
          `INSERT INTO idx.inquiries
          (id, site_id, listing_id, form, visitor_name, visitor_email, visitor_phone, message, context, idempotency_key, body_hash, email_requested)
          SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$13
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
            emailRequested,
          ],
          "inquiry.insert",
        )
      )[0];
    },
  };
}
