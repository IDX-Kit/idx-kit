import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { test } from "node:test";
import pg from "pg";
import type { InquiryInput } from "@idx-kit/client";
import { emailSettings, startEmailStub } from "./email-stub.ts";
import { postInquiry } from "./inquiry-request.ts";
import { keyCommand, setInquiryLimit, startEngine } from "./runtime.ts";
import {
  expectSpamLog,
  startTurnstileStub,
  tokens,
  turnstileSettings,
} from "./turnstile-stub.ts";

const site = "site_demo_primary";
// The visitor and inquiry details are invented test data.
const input = {
  listingId: "lst_demo_0001",
  visitor: {
    name: "Synthetic Turnstile Visitor",
    email: "turnstile-visitor@example.invalid",
  },
  message: "Synthetic spam check inquiry.",
  context: { pagePath: "/properties/lst_demo_0001" },
} satisfies InquiryInput;

test("inquiry spam check through Turnstile", { timeout: 60_000 }, async (t) => {
  const directory = await mkdtemp(`${tmpdir()}/idx-inquiry-spam-`);
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  const apiKey = await keyCommand(directory, "create", site, "inquiries:write");
  const privateValues = [
    ...Object.values(turnstileSettings),
    ...Object.values(tokens),
    input.visitor.name,
    input.visitor.email,
    input.message,
  ];
  const stub = await startTurnstileStub(privateValues);
  const email = await startEmailStub(t);
  const vars = { IDX_TEST_TURNSTILE_URL: stub.baseUrl };
  const keys: string[] = [];
  let restoreLimit: (() => Promise<void>) | undefined;
  let engine: Awaited<ReturnType<typeof startEngine>> | undefined;
  t.after(async () => {
    await engine?.stop();
    await stub.close();
    await email.close();
    await db.query(
      "DELETE FROM idx.inquiries WHERE site_id=$1 AND idempotency_key=ANY($2)",
      [site, keys],
    );
    await db.query("DELETE FROM idx.site_secret_keys WHERE id=$1", [apiKey.id]);
    await restoreLimit?.();
    await db.end();
    await rm(directory, { recursive: true, force: true });
  });

  const newKey = () => `"${randomUUID()}"`;
  async function create({
    key = newKey(),
    body = input,
    token,
    status = 201,
    code,
  }: {
    key?: string;
    body?: InquiryInput;
    token?: string;
    status?: number;
    code?: string;
  } = {}) {
    keys.push(key);
    const { response, content } = await postInquiry(
      apiKey.secret,
      key,
      body,
      status,
      {
        headers: token === undefined ? undefined : { "Turnstile-Token": token },
      },
    );
    const requestId = response.headers.get("Request-Id");
    assert.ok(requestId);
    if (code) {
      assert.equal(content.code, code);
      assert.equal(content.status, status);
      assert.equal(content.requestId, requestId);
    }
    const { rowCount } = await db.query(
      "SELECT 1 FROM idx.inquiries WHERE site_id=$1 AND idempotency_key=$2",
      [site, key],
    );
    const kept = status === 201 || code === "idempotency_mismatch";
    assert.equal(rowCount, kept ? 1 : 0);
    return {
      receipt: content,
      requestId,
      location: response.headers.get("Location"),
    };
  }

  await t.test("unset secret skips the check", async () => {
    engine = await startEngine(vars);
    await create();
    await engine.stop();
    assert.equal(stub.checks.length, 0);
    assert.doesNotMatch(engine.logs(), /inquiry\.spam_check/);
  });
  restoreLimit = await setInquiryLimit(db, site, 1);
  engine = await startEngine({
    ...vars,
    ...emailSettings,
    IDX_TEST_RESEND_URL: email.baseUrl,
    ...turnstileSettings,
    TURNSTILE_SITEVERIFY_URL: stub.baseUrl + "/wrong",
  });

  await t.test("checks only new inquiries", async () => {
    const key = newKey();
    const created = await create({ key, token: tokens.valid });
    assert.deepEqual(stub.checks, [
      {
        method: "POST",
        path: "/turnstile/v0/siteverify",
        body: {
          secret: turnstileSettings.TURNSTILE_SECRET_KEY,
          response: tokens.valid,
          idempotency_key: key.slice(1, -1),
        },
      },
    ]);
    for (const token of [undefined, tokens.valid, tokens.invalid]) {
      const replay = await create({ key, token });
      assert.deepEqual(replay.receipt, created.receipt);
      assert.equal(replay.location, created.location);
      assert.notEqual(replay.requestId, created.requestId);
    }
    await create({
      key,
      body: { ...input, message: "Changed synthetic message." },
      status: 422,
      code: "idempotency_mismatch",
    });
    assert.equal(stub.checks.length, 1);
  });

  await t.test("rejects missing, invalid and reused tokens", async () => {
    const code = "spam_check_failed";
    const { requestId: id } = await create({ status: 422, code });
    expectSpamLog(engine!, id, "MissingToken", null, [], "failure");
    await create({ token: "x".repeat(2049), status: 422, code });
    assert.equal(stub.checks.length, 1);
    for (const [token, error, upstreamStatus] of [
      [tokens.invalid, "invalid-input-response", 200],
      [tokens.rejectedUpstream, "invalid-input-response", 502],
      [tokens.valid, "timeout-or-duplicate", 200],
    ] as const) {
      const { requestId: id } = await create({ token, status: 422, code });
      expectSpamLog(
        engine!,
        id,
        "RejectedToken",
        upstreamStatus,
        [error],
        "failure",
      );
      assert.equal(stub.checks.at(-1)?.body.response, token);
    }
    assert.equal(stub.checks.length, 4);
    await email.waitForSends(1);
  });

  await t.test(
    "saves concurrent inquiries above the limit when verification is unavailable",
    async () => {
      const cases = [
        [tokens.upstreamError, "TurnstileServiceError", 502, []],
        [
          tokens.internalError,
          "TurnstileServiceError",
          200,
          ["internal-error"],
        ],
        [tokens.unusable, "TurnstileServiceError", 200, []],
        [tokens.slow, "TimeoutError", 200, []],
      ] as const;
      await Promise.all(
        cases.map(async ([token, error, upstreamStatus, codes]) => {
          const { requestId } = await create({ token });
          expectSpamLog(engine!, requestId, error, upstreamStatus, codes);
        }),
      );
      assert.deepEqual(
        stub.checks
          .slice(4)
          .map(({ body }) => body.response)
          .sort(),
        cases.map(([token]) => token).sort(),
      );
      await email.waitForSends(5);
    },
  );

  await t.test("saves and logs with a wrong or blank secret", async () => {
    for (const value of privateValues)
      assert.ok(!engine!.logs().includes(value));
    for (const [secret, status, codes] of [
      ["synthetic-wrong-turnstile-secret", 200, ["invalid-input-secret"]],
      ["  ", null, []],
    ] as const) {
      await engine!.stop();
      engine = await startEngine({ ...vars, TURNSTILE_SECRET_KEY: secret });
      const { requestId: id } = await create({ token: tokens.valid });
      expectSpamLog(engine, id, "ConfigurationError", status, codes);
      for (const value of privateValues)
        assert.ok(!engine.logs().includes(value));
    }
  });

  await t.test("saves and logs when verification cannot connect", async () => {
    await engine!.stop();
    await stub.close();
    engine = await startEngine({ ...vars, ...turnstileSettings });
    const refused = await create({ token: tokens.valid });
    expectSpamLog(engine, refused.requestId, "NetworkError", null);
  });

  for (const value of privateValues) assert.ok(!engine.logs().includes(value));
});
