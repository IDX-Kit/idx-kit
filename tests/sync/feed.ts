import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import type { TestContext } from "node:test";
import pg from "pg";
import { listenOnLoopback } from "../api/loopback-server.ts";
import { page, propertyPath } from "./stand-in-records.ts";

export { page, propertyPath };

export type Reply =
  | ReturnType<typeof page>
  | { status: number; location?: string; retryAfter?: string; body?: string }
  | { raw: string }
  | { send: (response: ServerResponse) => void };

export const feedToken = "synthetic-feed-token";
export async function connectWriter(t: TestContext) {
  assert.ok(process.env.LISTING_WRITER_DATABASE_URL);
  const client = new pg.Client({
    connectionString: process.env.LISTING_WRITER_DATABASE_URL,
  });
  await client.connect();
  t.after(() => client.end());
  return client;
}

export async function standIn(
  t: TestContext,
  respond: (url: URL, requestNumber: number) => Reply | Promise<Reply>,
) {
  const calls: {
    path: string;
    query: string;
    authorized: boolean;
    prefer: string | undefined;
  }[] = [];
  const server = await listenOnLoopback((request, response) => {
    const url = new URL(request.url!, "http://127.0.0.1");
    calls.push({
      path: url.pathname,
      query: url.search,
      authorized: request.headers.authorization === `Bearer ${feedToken}`,
      prefer: request.headers.prefer,
    });
    async function reply() {
      const result = await respond(url, calls.length);
      if ("send" in result) {
        result.send(response);
        return;
      }
      if ("raw" in result) {
        response.end(result.raw);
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
      response.end(JSON.stringify(result));
    }
    void reply().catch(() => response.destroy());
  });
  t.after(() => server.close());
  const propertyUrl = `${server.baseUrl}${propertyPath}`;
  return {
    propertyUrl,
    calls,
  };
}
