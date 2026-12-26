import type { ReceiptRow } from "../db/inquiries.ts";
import type { Repository } from "../db/read.ts";
import { failureFields, logLine } from "../log.ts";
import type { ValidatedInquiry } from "./inquiry.ts";

export interface InquiryEmailEnv {
  RESEND_API_KEY?: unknown;
  INQUIRY_EMAIL_FROM?: unknown;
  INQUIRY_EMAIL_TO?: unknown;
}

export function inquiryEmailSettings({
  RESEND_API_KEY: key,
  INQUIRY_EMAIL_FROM: sender,
  INQUIRY_EMAIL_TO: recipient,
}: InquiryEmailEnv) {
  if (
    [key, sender, recipient].some(
      (value) => value !== undefined && typeof value !== "string",
    )
  )
    return { mode: "incomplete" } as const;
  const apiKey = typeof key === "string" ? key.trim() : "";
  const from = typeof sender === "string" ? sender.trim() : "";
  const to = typeof recipient === "string" ? recipient.trim() : "";
  if (!apiKey && !from && !to) return { mode: "off" } as const;
  if (!apiKey || !from || !to) return { mode: "incomplete" } as const;
  return { mode: "enabled", apiKey, from, to } as const;
}

export type InquiryEmailSettings = ReturnType<typeof inquiryEmailSettings>;

export async function sendInquiryEmail(
  repo: Repository,
  settings: InquiryEmailSettings,
  input: ValidatedInquiry,
  row: ReceiptRow,
  site: string,
  report?: { requestId: string; log: (line: string) => void },
) {
  const fields = {
    operation: "inquiry.email",
    inquiryId: row.id,
    requestId: report?.requestId,
  };
  const fail = (errorType: string, upstreamStatus: number | null = null) =>
    report?.log(
      logLine({ ...fields, outcome: "failure", errorType, upstreamStatus }),
    );
  if (settings.mode === "off") return;
  if (settings.mode === "incomplete") {
    fail("ConfigurationError");
    return;
  }
  const { listingId, form, visitor, message } = input;
  const listing = listingId
    ? await repo.listing(site, listingId).catch(() => undefined)
    : undefined;
  const signal = AbortSignal.timeout(3000);
  try {
    const address =
      listing?.rules_version === "1" &&
      !listing.withheld_fields.includes("address")
        ? listing.address
        : null;
    const listingAddress = address
      ? [
          address.line1,
          address.city,
          address.region,
          address.postalCode,
          address.country,
        ].join(", ")
      : null;
    const name = visitor.name.trim().replace(/\s+/g, " ");
    const phone = visitor.phone?.trim().replace(/\s+/g, " ");
    const text = [
      `Name: ${name}`,
      ...(visitor.email ? [`Email: ${visitor.email}`] : []),
      ...(phone ? [`Phone: ${phone}`] : []),
      ...(visitor.email
        ? []
        : ["Call the visitor using the phone number above."]),
      ...(form ? [`Form: ${form}`] : []),
      ...(listingId
        ? [
            `Listing ID: ${listingId}`,
            `Listing address: ${listingAddress ?? "Unavailable"}`,
          ]
        : []),
      `Page path: ${input.context.pagePath}`,
      ...(input.context.landingPagePath
        ? [`Landing page path: ${input.context.landingPagePath}`]
        : []),
      `Received at: ${row.received_at.toISOString()}`,
      `Inquiry ID: ${row.id}`,
      "",
      ...(message ? ["Message:", message] : ["No message provided."]),
    ].join("\n");
    let subject = form ? `New inquiry from ${form}` : "New inquiry";
    if (listingId) {
      const subjectListing =
        listingAddress ?? (listingId.length <= 128 ? listingId : null);
      subject = subjectListing
        ? `New inquiry for ${subjectListing}`
        : "New property inquiry";
    }
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      signal,
      redirect: "manual",
      headers: new Headers({
        Authorization: `Bearer ${settings.apiKey}`,
        "Content-Type": "application/json",
        "User-Agent": process.env.RESEND_USER_AGENT || "resend-node:6.17.2",
        "Idempotency-Key": row.id,
      }),
      body: JSON.stringify({
        from: settings.from,
        to: settings.to,
        reply_to: visitor.email,
        subject,
        text,
      }),
    }).catch(() => null);
    if (!response)
      return fail(signal.aborted ? "TimeoutError" : "NetworkError");
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return fail("EmailServiceError", response.status);
    }
    const data = await response.json();
    if (signal.aborted) return fail("TimeoutError");
    if (typeof data?.id !== "string") return fail("EmailServiceError");
    try {
      await repo.markInquiryEmailed(row.id);
    } catch {
      return fail("EmailRecordError");
    }
    report?.log(logLine({ ...fields, outcome: "success" }));
    return true;
  } catch {
    // Provider messages and exception details can contain the email payload.
    fail(signal.aborted ? "TimeoutError" : "EmailSendError");
  }
}

export async function retryInquiryEmails(
  repo: Repository,
  settings: InquiryEmailSettings,
) {
  if (settings.mode === "off") return;
  const operation = "inquiry.email.retry";
  try {
    const rows =
      settings.mode === "enabled" ? await repo.takeInquiryEmails() : [];
    let sent = 0;
    for (const row of rows) {
      if (await sendInquiryEmail(repo, settings, row.input, row, row.site_id))
        sent++;
    }
    const { waiting, expired } = await repo.inquiryEmailCounts();
    console.error(
      logLine({
        operation,
        mode: settings.mode,
        attempted: rows.length,
        sent,
        waiting,
        expired,
      }),
    );
  } catch (error) {
    const cause = error instanceof Error && error.cause ? error.cause : error;
    console.error(logLine({ operation, ...failureFields(cause) }));
  }
}
