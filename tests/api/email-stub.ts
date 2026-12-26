import assert from "node:assert/strict";
import type { IncomingHttpHeaders } from "node:http";
import { json } from "node:stream/consumers";
import type { TestContext } from "node:test";
import { registerSecret } from "../logs.ts";
import { listenOnLoopback } from "./loopback-server.ts";

// These addresses and the API key are synthetic and used only on loopback.
export const emailSettings = {
  RESEND_API_KEY: "re_synthetic_inquiry_test_key",
  INQUIRY_EMAIL_FROM: "sender@example.invalid",
  INQUIRY_EMAIL_TO: "recipient@example.invalid",
};

type Engine = { logs: () => string };

export async function startEmailStub(t: TestContext) {
  const sent: {
    method: string | undefined;
    path: string | undefined;
    headers: IncomingHttpHeaders;
    body: Record<string, unknown>;
  }[] = [];
  let gate: Promise<void> | undefined;
  let status = 200;
  const server = await listenOnLoopback(async (request, response) => {
    const body = (await json(request)) as Record<string, unknown>;
    sent.push({
      method: request.method,
      path: request.url,
      headers: request.headers,
      body,
    });
    await gate;
    if (response.destroyed) return;
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(
      JSON.stringify(
        status === 200
          ? { id: "synthetic-email-id" }
          : {
              ...(status === 500 ? { statusCode: 500 } : {}),
              name: "application_error",
              // Deliberately echo private fields to exercise log redaction.
              message: JSON.stringify({
                body,
                key: request.headers.authorization,
              }),
            },
      ),
    );
  });
  Object.values(emailSettings).forEach(registerSecret);
  function waitForLog(
    engine: Engine,
    operation: string,
    match: string,
    index: number,
  ) {
    return t.waitFor(
      () => {
        const line = engine
          .logs()
          .split("\n")
          .filter(
            (line) => line.includes(`"${operation}"`) && line.includes(match),
          )[index];
        assert.ok(line, `Missing ${operation} log`);
        return JSON.parse(line);
      },
      { timeout: 5000 },
    );
  }
  return {
    sent,
    ...server,
    hold() {
      const { promise, resolve } = Promise.withResolvers<void>();
      gate = promise;
      return resolve;
    },
    status(value: number) {
      status = value;
    },
    waitForSends(count: number) {
      return t.waitFor(() => assert.equal(sent.length, count), {
        timeout: 5000,
      });
    },
    emailLog(engine: Engine, id: string | null) {
      assert.ok(id);
      return waitForLog(engine, "inquiry.email", id, 0);
    },
    retryLog(engine: Engine, index: number) {
      return waitForLog(engine, "inquiry.email.retry", "", index);
    },
  };
}
