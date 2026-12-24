import assert from "node:assert/strict";
import { text } from "node:stream/consumers";
import { registerSecret } from "../logs.ts";
import { listenOnLoopback } from "./loopback-server.ts";

// These settings and tokens are invented and only used on loopback.
export const turnstileSettings = {
  TURNSTILE_SECRET_KEY: "synthetic-turnstile-secret",
};
export const tokens = {
  valid: "synthetic-turnstile-valid",
  invalid: "synthetic-turnstile-invalid",
  rejectedUpstream: "synthetic-turnstile-rejected-upstream",
  slow: "synthetic-turnstile-slow",
  upstreamError: "synthetic-turnstile-upstream-error",
  internalError: "synthetic-turnstile-internal-error",
  unusable: "synthetic-turnstile-unusable-result",
};

export function expectSpamLog(
  engine: { logs: () => string },
  requestId: string | null,
  errorType: string,
  upstreamStatus: number | null,
  turnstileErrorCodes: readonly string[] = [],
  outcome = "skipped",
) {
  const operation = "inquiry.spam_check";
  const records = engine
    .logs()
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter(
      (record) =>
        record.operation === operation && record.requestId === requestId,
    );
  assert.deepEqual(records, [
    {
      operation,
      outcome,
      requestId,
      errorType,
      upstreamStatus,
      turnstileErrorCodes,
    },
  ]);
}

export async function startTurnstileStub(privateValues: string[]) {
  const checks: {
    method: string | undefined;
    path: string | undefined;
    body: Record<string, string>;
  }[] = [];
  const accepted = new Set<string>();
  const server = await listenOnLoopback(async (request, response) => {
    const body = Object.fromEntries(new URLSearchParams(await text(request)));
    checks.push({ method: request.method, path: request.url, body });
    const token = body.response;
    if (token === tokens.upstreamError) {
      response.writeHead(502);
      response.end("Synthetic upstream failure");
      return;
    }
    response.writeHead(token === tokens.rejectedUpstream ? 502 : 200, {
      "Content-Type": "application/json",
    });
    if (token === tokens.slow) {
      response.flushHeaders();
      return;
    }
    if (token === tokens.unusable) {
      response.end(JSON.stringify({ success: false }));
      return;
    }
    let code: string | undefined;
    if (body.secret !== turnstileSettings.TURNSTILE_SECRET_KEY)
      code = "invalid-input-secret";
    else if (token === tokens.internalError) code = "internal-error";
    else if (accepted.has(token)) code = "timeout-or-duplicate";
    else if (token !== tokens.valid) code = "invalid-input-response";
    if (!code) accepted.add(token);
    response.end(
      JSON.stringify({
        success: !code,
        // Echo submitted values to exercise log redaction.
        "error-codes": code ? [code, ...privateValues] : [],
      }),
    );
  });
  privateValues.forEach(registerSecret);
  return { checks, ...server };
}
