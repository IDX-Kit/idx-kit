import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import pg from "pg";
import { SmartRouter } from "hono/router/smart-router";
import { configs, readConfig } from "../../scripts/check-worker-config.mjs";
import { keyCommand, preserveKeys, setInquiryLimit } from "../api/runtime.ts";
import { validateResponse } from "../api/contract.ts";
import { checkInquiryForms } from "../api/inquiry-forms.ts";
import { postInquiry, withHeldListing } from "../api/inquiry-request.ts";
import {
  emailSettings,
  startEmailStub,
  waitForEmailLog,
} from "../api/email-stub.ts";
import {
  expectSpamLog,
  startTurnstileStub,
  tokens,
  turnstileSettings,
} from "../api/turnstile-stub.ts";
import { startWorker } from "./runtime.ts";

test("the HTTP Worker reuses routes and creates no database client for discovery", async (t) => {
  const registrations = t.mock.method(SmartRouter.prototype, "add");
  const { default: worker } =
    await import("@idx-kit/engine/src/runtime/worker.ts");
  const env = {
    get HYPERDRIVE(): never {
      throw new Error("Discovery must skip the database client");
    },
  };
  const context = { waitUntil() {} };
  const request = async (path: string) => {
    const response = await worker.fetch(
      new Request(`https://engine.example.invalid${path}`),
      env,
      context,
    );
    assert.equal(response.status, 200);
    validateResponse(path, response, await response.json());
  };
  await request("/api");
  const routeCount = registrations.mock.callCount();
  assert.ok(routeCount > 0);
  await request("/api/v1/openapi.json");
  assert.equal(registrations.mock.callCount(), routeCount);
});

test("Hyperdrive uses idx_runtime and logs the correlated database denial", async () => {
  const directory = await mkdtemp(`${tmpdir()}/idx-worker-db-`);
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  const restoreKeys = await preserveKeys(db);
  const inquiryIds: string[] = [];
  // The visitor and message are invented test data.
  const visitor = {
    name: "Synthetic Worker Visitor",
    email: "worker@example.invalid",
  };
  const message = "Synthetic Worker insert privilege proof.";
  const privateValues = [
    visitor.name,
    visitor.email,
    message,
    ...Object.values(tokens),
    turnstileSettings.TURNSTILE_SECRET_KEY,
  ];
  const stub = await startEmailStub();
  const turnstile = await startTurnstileStub(privateValues);
  let engine: Awaited<ReturnType<typeof startWorker>> | undefined;
  const { config } = await readConfig(configs.engine);
  async function start(vars: Record<string, unknown>) {
    const path = `${directory}/wrangler.json`;
    await writeFile(
      path,
      JSON.stringify({
        ...config,
        main: resolve("tests/workers/email-entry.ts"),
        define: {
          IDX_TEST_RESEND_URL: JSON.stringify(stub.baseUrl),
          IDX_TEST_TURNSTILE_URL: JSON.stringify(turnstile.baseUrl),
        },
        vars: { ...vars, RESEND_BASE_URL: stub.baseUrl + "/wrong" },
      }),
    );
    return startWorker(path, 8787);
  }
  const restoreLimit = await setInquiryLimit(db, "site_demo_primary", 1);
  try {
    const { secret } = await keyCommand(
      directory,
      "create",
      "site_demo_primary",
      "listings:read,inquiries:write,inquiries:read",
    );
    const other = await keyCommand(
      directory,
      "create",
      "site_demo_other",
      "inquiries:write",
      "other",
    );
    engine = await start({ ...emailSettings, ...turnstileSettings });
    const request = () =>
      fetch("http://127.0.0.1:8787/api/v1/listings/lst_demo_0001", {
        headers: { Authorization: `Bearer ${secret}` },
      });
    assert.equal((await request()).status, 200);
    const submit = async (
      token?: string,
      status = 201,
      listingId = "lst_demo_0001",
      credential = secret,
    ) => {
      const key = `"${randomUUID()}"`;
      const { response, content: receipt } = await postInquiry(
        credential,
        key,
        {
          listingId,
          visitor,
          message,
          context: { pagePath: `/properties/${listingId}` },
        },
        status,
        { headers: token ? { "Turnstile-Token": token } : undefined },
      );
      const { rows } = await db.query(
        "SELECT id FROM idx.inquiries WHERE idempotency_key=$1",
        [key],
      );
      if (status === 201) inquiryIds.push(receipt.data.id);
      assert.deepEqual(rows, status === 201 ? [{ id: receipt.data.id }] : []);
      return { response, receipt };
    };
    const release = stub.hold();
    let created;
    try {
      await db.query("BEGIN");
      await db.query("LOCK TABLE idx.inquiries IN SHARE MODE");
      const pending = submit(tokens.valid);
      void pending.catch(() => {});
      try {
        for (let attempt = 0; attempt < 100; attempt++) {
          if (engine.logs().includes('"test.waitUntil"')) break;
          assert.ok(
            attempt < 99,
            "waitUntil must register before the insert can finish",
          );
          await setTimeout(10);
        }
        assert.equal(stub.sent.length, 0);
      } finally {
        await db.query("ROLLBACK");
      }
      created = await pending;
      await stub.waitForSends(1);
      assert.ok(!engine.logs().includes('"inquiry.email"'));
    } finally {
      release();
    }
    const { response: create, receipt } = created;
    assert.equal(turnstile.checks.length, 1);
    assert.equal(turnstile.checks[0].body.response, tokens.valid);
    const requestId = create.headers.get("Request-Id");
    assert.deepEqual(await waitForEmailLog(engine, requestId), {
      operation: "inquiry.email",
      inquiryId: receipt.data.id,
      requestId,
      outcome: "success",
    });
    assert.equal(stub.sent[0].headers["idempotency-key"], receipt.data.id);
    assert.equal(stub.sent[0].path, "/emails");
    const read = await fetch(
      `http://127.0.0.1:8787${create.headers.get("Location")}`,
      {
        headers: { Authorization: `Bearer ${secret}` },
      },
    );
    const readBody = await read.json();
    assert.equal(read.status, 200);
    validateResponse("/api/v1/inquiries/{inquiryId}", read, readBody);
    assert.deepEqual(readBody, receipt);
    for (const token of [undefined, tokens.invalid]) {
      const rejected = await submit(token, 422);
      assert.equal(rejected.receipt.code, "spam_check_failed");
    }
    await stub.waitForSends(1);
    const unavailableChecks = [
      [tokens.upstreamError, "TurnstileServiceError", 502],
      [tokens.slow, "TimeoutError", 200],
    ] as const;
    await Promise.all(
      unavailableChecks.map(async ([token, errorType, upstreamStatus]) => {
        const { response } = await submit(token);
        const id = response.headers.get("Request-Id");
        await waitForEmailLog(engine!, id);
        expectSpamLog(engine!, id, errorType, upstreamStatus);
      }),
    );
    await stub.waitForSends(3);
    await db.query("REVOKE SELECT ON idx.site_secret_keys FROM idx_runtime");
    const response = await request();
    const body = await response.json();
    assert.equal(response.status, 503);
    validateResponse("/api/v1/listings/{listingId}", response, body);
    await engine.stop();
    for (const value of [...privateValues, ...Object.values(emailSettings)])
      assert.ok(!engine.logs().includes(value));
    const records = engine
      .logs()
      .split("\n")
      .map((line) => JSON.parse(line));
    const failure = records.filter(
      (record) => record.requestId === body.requestId,
    );
    assert.equal(failure.length, 1);
    assert.equal(failure[0].operation, "key.lookup");
    assert.equal(failure[0].errorCode, "42501");
    assert.equal(typeof failure[0].errorType, "string");
    await db.query("GRANT SELECT ON idx.site_secret_keys TO idx_runtime");
    await setInquiryLimit(db, "site_demo_primary", 100);
    engine = await start(emailSettings);
    const oldAddress =
      "124 Fictional Moonbeam Road, Example Springs, NC, 00000, US";
    for (const [listingId, credential, address] of [
      ["lst_demo_0024", other.secret, oldAddress],
      ["lst_demo_0006", secret],
      ["lst_missing_synthetic", secret],
      ["lst_demo_0001", other.secret],
    ]) {
      const sent: number = stub.sent.length;
      const created = await submit(undefined, 201, listingId, credential);
      await waitForEmailLog(engine, created.response.headers.get("Request-Id"));
      await stub.waitForSends(sent + 1);
      const send: Awaited<ReturnType<typeof startEmailStub>>["sent"][number] =
        stub.sent[sent];
      assert.equal(send.headers["idempotency-key"], created.receipt.data.id);
      assert.equal(
        send.body.subject,
        `New inquiry for ${address ?? listingId}`,
      );
      assert.ok(
        String(send.body.text).includes(
          `Listing address: ${address ?? "Unavailable"}`,
        ),
      );
    }
    await withHeldListing(db, async (listingId, street) => {
      const { response } = await submit();
      await waitForEmailLog(engine!, response.headers.get("Request-Id"));
      await stub.waitForSends(8);
      const { subject, text } = stub.sent[7].body;
      assert.equal(subject, `New inquiry for ${listingId}`);
      assert.ok(String(text).includes(`Listing ID: ${listingId}`));
      assert.ok(String(text).includes(`Page path: /properties/${listingId}`));
      assert.ok(!String(text).includes(street));
    });
    await checkInquiryForms(db, engine, stub, secret);
    await engine.stop();
    for (const invalid of [
      { INQUIRY_EMAIL_FROM: emailSettings.INQUIRY_EMAIL_FROM },
      { INQUIRY_EMAIL_FROM: {}, INQUIRY_EMAIL_TO: 73 },
    ]) {
      engine = await start(invalid);
      assert.equal((await request()).status, 200);
      const partial = await submit();
      const partialId = partial.response.headers.get("Request-Id");
      assert.deepEqual(await waitForEmailLog(engine, partialId), {
        operation: "inquiry.email",
        inquiryId: partial.receipt.data.id,
        requestId: partialId,
        outcome: "failure",
        errorType: "ConfigurationError",
        upstreamStatus: null,
      });
      for (const value of [...privateValues, ...Object.values(emailSettings)])
        assert.ok(!engine.logs().includes(value));
      await engine.stop();
    }
    assert.equal(stub.sent.length, 12);
    await turnstile.close();
    for (const [setting, errorType] of [
      [73, "ConfigurationError"],
      [" ", "ConfigurationError"],
      [turnstileSettings.TURNSTILE_SECRET_KEY, "NetworkError"],
    ] as const) {
      engine = await start({ TURNSTILE_SECRET_KEY: setting });
      const { response } = await submit(tokens.valid);
      await engine.stop();
      const id = response.headers.get("Request-Id");
      expectSpamLog(engine, id, errorType, null);
      for (const value of privateValues)
        assert.ok(!engine.logs().includes(value));
    }
    assert.equal(turnstile.checks.length, 4);
  } finally {
    await engine?.stop();
    await stub.close();
    await turnstile.close();
    await db.query("GRANT SELECT ON idx.site_secret_keys TO idx_runtime");
    await db.query("DELETE FROM idx.inquiries WHERE id=ANY($1)", [inquiryIds]);
    await restoreLimit();
    await restoreKeys();
    await db.end();
    await rm(directory, { recursive: true, force: true });
  }
});
