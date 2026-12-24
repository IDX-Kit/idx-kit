import { z } from "zod";
import { HttpProblem } from "../http/problem.ts";
import { logLine } from "../log.ts";

const siteverifyResult = z.object({
  success: z.boolean(),
  "error-codes": z.array(z.string()).optional(),
});
// Log only known codes. An upstream response could echo submitted values.
const knownCodes = new Set([
  "missing-input-secret",
  "invalid-input-secret",
  "missing-input-response",
  "invalid-input-response",
  "bad-request",
  "timeout-or-duplicate",
  "internal-error",
]);

export async function checkInquirySpam(
  setting: unknown,
  token: string | undefined,
  key: string,
  requestId: string,
  log: (line: string) => void,
) {
  if (setting === undefined) return;
  let response: Response | undefined;
  let turnstileErrorCodes: string[] = [];
  function logFailure(errorType: string, outcome = "accepted_without_check") {
    log(
      logLine({
        operation: "inquiry.spam_check",
        outcome,
        requestId,
        errorType,
        upstreamStatus: response?.status ?? null,
        turnstileErrorCodes,
      }),
    );
  }
  function reject(errorType: string): never {
    logFailure(errorType, "failure");
    throw new HttpProblem(
      422,
      "spam_check_failed",
      "Complete the spam check and try again.",
    );
  }
  if (!token) reject("MissingToken");
  if (token.length > 2048) reject("InvalidToken");
  if (typeof setting !== "string" || !setting.trim())
    return logFailure("ConfigurationError");

  const signal = AbortSignal.timeout(3000);
  let body: unknown;
  try {
    response = await fetch(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      {
        method: "POST",
        body: new URLSearchParams({
          secret: setting.trim(),
          response: token,
          idempotency_key: key.slice(1, -1),
        }),
        redirect: "manual",
        signal,
      },
    );
    body = await response.json();
  } catch {
    if (signal.aborted) return logFailure("TimeoutError");
    return logFailure(response ? "TurnstileServiceError" : "NetworkError");
  }

  const result = siteverifyResult.safeParse(body);
  if (!result.success) return logFailure("TurnstileServiceError");
  turnstileErrorCodes = (result.data["error-codes"] ?? []).filter((code) =>
    knownCodes.has(code),
  );
  if (
    turnstileErrorCodes.includes("missing-input-secret") ||
    turnstileErrorCodes.includes("invalid-input-secret")
  )
    return logFailure("ConfigurationError");
  if (
    !response.ok ||
    turnstileErrorCodes.includes("internal-error") ||
    turnstileErrorCodes.includes("bad-request")
  )
    return logFailure("TurnstileServiceError");
  if (result.data.success) return;
  if (
    turnstileErrorCodes.includes("missing-input-response") ||
    turnstileErrorCodes.includes("invalid-input-response") ||
    turnstileErrorCodes.includes("timeout-or-duplicate")
  )
    reject("RejectedToken");
  logFailure("TurnstileServiceError");
}
