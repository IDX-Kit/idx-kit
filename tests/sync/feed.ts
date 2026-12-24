import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import pg from "pg";
import { ResoConnector } from "@idx-kit/engine/src/connectors/reso.ts";
import { listenOnLoopback } from "../api/loopback-server.ts";
import { page, pageRecords, propertyPath } from "./stand-in-records.ts";
import type { FeedRecords } from "./stand-in-records.ts";

export { page, propertyPath };

type Reply =
  | ReturnType<typeof page>
  | FeedRecords
  | { status: number; location?: string; retryAfter?: string; body?: string }
  | "disconnect"
  | "invalid_json"
  | "stall";

export const feedToken = "synthetic-feed-token";
export const testPropertyUrl = new URL("https://feed.example.test/Property");

export async function setTestAddress(
  db: pg.Client,
  feedId: string,
  address: URL | string | null,
) {
  await db.query("UPDATE idx.feeds SET property_url = $2 WHERE id = $1", [
    feedId,
    address?.toString() ?? null,
  ]);
}

export async function connectWriter(t: TestContext) {
  assert.ok(process.env.LISTING_WRITER_DATABASE_URL);
  const client = new pg.Client({
    connectionString: process.env.LISTING_WRITER_DATABASE_URL,
  });
  await client.connect();
  t.after(() => client.end());
  return client;
}

export function countWriterStatements(t: TestContext, client: pg.Client) {
  const query = client.query.bind(client);
  const counter = t.mock.method(
    client,
    "query",
    (sql: string, values?: unknown[]) => query(sql, values),
  );
  return () => counter.mock.callCount();
}

export async function readOldestIngest(client: pg.Client, feedId: string) {
  const { rows } = await client.query<{
    stored: string | null;
    actual: string | null;
    conservative: boolean | null;
  }>(
    `SELECT oldest_listing_ingested_at::text AS stored, oldest.ingested_at::text AS actual,
      COALESCE(oldest_listing_ingested_at, refreshed_at) <= oldest.ingested_at AS conservative
    FROM idx.feeds f CROSS JOIN LATERAL (
      SELECT min(l.ingested_at) AS ingested_at FROM idx.source_mappings m
      JOIN idx.listings l ON l.id = m.listing_id
      WHERE m.feed_id = f.id AND l.entire_listing_display
    ) oldest WHERE f.id = $1`,
    [feedId],
  );
  return rows[0];
}

export async function standIn(
  t: TestContext,
  respond: (url: URL, requestNumber: number) => Reply | Promise<Reply>,
  timeoutMs?: number,
) {
  const calls: { path: string; query: string; authorized: boolean }[] = [];
  const preferences: (string | undefined)[] = [];
  const server = await listenOnLoopback((request, response) => {
    const url = new URL(request.url!, "http://127.0.0.1");
    calls.push({
      path: url.pathname,
      query: url.search,
      authorized: request.headers.authorization === `Bearer ${feedToken}`,
    });
    const header = request.headers.prefer;
    const prefer = Array.isArray(header) ? header.join(", ") : header;
    preferences.push(prefer);
    async function reply() {
      const result = await respond(url, calls.length);
      if (result === "disconnect") {
        response.write('{"value":');
        setTimeout(() => response.destroy(), 25);
        return;
      }
      if (result === "stall") {
        response.write('{"value":');
        return;
      }
      if (result === "invalid_json") {
        response.end('{"value":');
        return;
      }
      if ("status" in result) {
        if (result.location) response.setHeader("Location", result.location);
        if (result.retryAfter !== undefined)
          response.setHeader("Retry-After", result.retryAfter);
        response.writeHead(result.status);
        response.end(result.body ?? "synthetic response detail");
        return;
      }
      response.setHeader("Content-Type", "application/json");
      const body =
        "slice" in result ? pageRecords(result, url, prefer) : result;
      response.end(JSON.stringify(body));
    }
    void reply().catch(() => response.destroy());
  });
  t.after(() => server.close());
  const propertyUrl = `${server.baseUrl}${propertyPath}`;
  return {
    connector: new ResoConnector(propertyUrl, feedToken, timeoutMs),
    propertyUrl,
    calls,
    preferences,
  };
}
