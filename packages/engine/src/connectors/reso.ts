import { z } from "zod";
import { sourceKeySchema } from "../domain/normalize.ts";
import { listingPageLimit } from "../db/listings.ts";
import type { ListingChange } from "../db/listings.ts";

const maxResponseBytes = 8 * 1024 * 1024;
const idPageSize = 1000;
const pageSchema = z.object({
  value: z.array(z.unknown()),
  error: z.never().optional(),
});

const recordSchema = z.object({
  StandardStatus: z.unknown().optional(),
  ListPrice: z.unknown().optional(),
  BedroomsTotal: z.unknown().optional(),
  Address: z.unknown().optional(),
  Images: z.unknown().optional(),
  InternetAddressDisplayYN: z.unknown().optional(),
  InternetEntireListingDisplayYN: z.unknown().optional(),
});

type Upsert = Extract<ListingChange, { kind: "upsert" }>;

export function listingKey(value: unknown) {
  if (
    !value ||
    typeof value !== "object" ||
    !Object.hasOwn(value, "ListingKey")
  )
    return "";
  const key = sourceKeySchema.safeParse(
    (value as { ListingKey: unknown }).ListingKey,
  );
  return key.success && key.data.trim() ? key.data : "";
}

export function mapResoRecord(
  value: unknown,
  synthetic: boolean,
  changeField: string,
): Upsert {
  const revision: unknown =
    value && typeof value === "object" && Object.hasOwn(value, changeField)
      ? (value as Record<string, unknown>)[changeField]
      : null;
  const source = recordSchema.safeParse(value);
  return {
    kind: "upsert",
    sourceKey: listingKey(value),
    revision: typeof revision === "string" ? revision : "",
    listing: {
      synthetic,
      ingestedAt: null,
      sourceUpdatedAt: null,
      // The writer checks the facts and hides records it cannot normalize.
      source: (source.data ?? {}) as Upsert["listing"]["source"],
    },
  };
}

type FetchFailure =
  | "invalid_address"
  | "fetch_failed"
  | "fetch_timeout"
  | "http_error"
  | "invalid_page"
  | "page_too_large";

type PageResult =
  | { code: "page"; records: unknown[] }
  | { code: FetchFailure; status?: number; retryAfter?: number | string };

function retryAfter(response: Response) {
  if (response.status !== 429 && response.status !== 503) return;
  const header = response.headers.get("Retry-After");
  if (!header) return;
  if (/^\d+$/.test(header)) {
    return Math.min(86_400, Math.max(1, Number(header)));
  }
  if (header.length !== 29) return;
  const date = new Date(header);
  if (Number.isFinite(date.getTime()) && date.toUTCString() === header)
    return date.toISOString();
}

async function readPageText(response: Response) {
  const length = response.headers.get("Content-Length");
  if (
    length !== null &&
    /^\d+$/.test(length) &&
    Number(length) > maxResponseBytes
  ) {
    void response.body?.cancel().catch(() => {});
    return;
  }
  if (!response.body) return "";

  const reader = response.body.getReader();
  let buffer = new Uint8Array(0);
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return new TextDecoder().decode(buffer.subarray(0, size));
      const nextSize = size + value.byteLength;
      if (nextSize > maxResponseBytes) {
        void reader.cancel().catch(() => {});
        return;
      }
      if (nextSize > buffer.byteLength) {
        const capacity = Math.max(nextSize, buffer.byteLength * 2);
        const expanded = new Uint8Array(Math.min(capacity, maxResponseBytes));
        expanded.set(buffer);
        buffer = expanded;
      }
      buffer.set(value, size);
      size = nextSize;
    }
  } finally {
    reader.releaseLock();
  }
}

export function isResoAddress(url: URL) {
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  return (
    (url.protocol === "https:" || (url.protocol === "http:" && loopback)) &&
    !url.username &&
    !url.password &&
    !url.hash &&
    !/%(?:2f|5c|25)/i.test(url.pathname)
  );
}

export class ResoConnector {
  private readonly base: URL;
  private readonly headers: Record<string, string>;
  private readonly pageSize: number;

  constructor(base: URL, token: string, pageSize = listingPageLimit) {
    this.base = new URL(base);
    this.headers = { Authorization: `Bearer ${token}` };
    this.pageSize = pageSize;
  }

  async readPage({
    changeField = "ModificationTimestamp",
    since,
    afterKey,
    ids,
    key,
  }: {
    changeField?: string;
    since?: string | null;
    afterKey?: string;
    ids?: true;
    key?: string;
  }): Promise<PageResult> {
    if (!isResoAddress(this.base)) return { code: "invalid_address" };
    const url = new URL(this.base);
    const query = url.searchParams;
    const after =
      afterKey && `ListingKey gt '${afterKey.replaceAll("'", "''")}'`;
    let condition = after;
    if (since)
      condition = after
        ? `(${changeField} gt ${since} or (${changeField} eq ${since} and ${after}))`
        : `${changeField} ge ${since}`;
    if (key !== undefined)
      condition = `ListingKey eq '${key.replaceAll("'", "''")}'`;
    const filter = query.get("$filter");
    if (condition)
      query.set("$filter", filter ? `(${filter}) and ${condition}` : condition);
    query.set("$top", String(ids ? idPageSize : this.pageSize));
    if (ids) {
      query.set("$select", "ListingKey");
      query.delete("$expand");
      query.set("$orderby", "ListingKey asc");
    } else if (key === undefined) {
      query.set("$orderby", `${changeField} asc,ListingKey asc`);
    }

    const signal = AbortSignal.timeout(30_000);
    let status: number | undefined;
    try {
      const response = await fetch(url, {
        headers: this.headers,
        redirect: "manual",
        signal,
      });
      status = response.status;
      if (status !== 200) {
        void response.body?.cancel().catch(() => {});
        return { code: "http_error", status, retryAfter: retryAfter(response) };
      }
      const body = await readPageText(response);
      if (body === undefined) return { code: "page_too_large", status };
      const parsed: unknown = JSON.parse(
        body,
        (name, value, context?: { source?: string }) => {
          if (name !== "ListingKey" || typeof value !== "number") return value;
          // Use the original digits before JavaScript can round a numeric key.
          const digits =
            context?.source ??
            (Number.isSafeInteger(value) ? String(value) : "");
          return /^\d+$/.test(digits) ? digits : null;
        },
      );
      const page = pageSchema.safeParse(parsed);
      if (
        !page.success ||
        page.data.value.length > (ids ? 5000 : listingPageLimit)
      )
        return { code: "invalid_page", status };
      return { code: "page", records: page.data.value };
    } catch (error) {
      if (signal.aborted) return { code: "fetch_timeout", status };
      if (error instanceof SyntaxError) return { code: "invalid_page", status };
      return { code: "fetch_failed", status };
    }
  }
}
