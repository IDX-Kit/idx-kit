import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { test } from "node:test";
import pg from "pg";
import type { InquiryInput } from "@idx-kit/client";
import { registerSecret } from "../logs.ts";
import { valid } from "./contract.ts";
import { emailSettings, startEmailStub } from "./email-stub.ts";
import { checkInquiryForms } from "./inquiry-forms.ts";
import { postInquiry, withHeldListing } from "./inquiry-request.ts";
import {
  execute,
  keyCommand,
  setInquiryLimit,
  startEngine,
} from "./runtime.ts";

const path = "/api/v1/inquiries";
const origin = "http://127.0.0.1:8787";
// The visitor, addresses and message are invented test data.
const listingAddress =
  "101 Imaginary Lantern Lane, Example Springs, NC, 00000, US";
const input = {
  listingId: "lst_demo_0001",
  visitor: { name: "Invented Email Visitor", email: "lead@example.invalid" },
  message: "Synthetic email test. Is a showing available?",
  context: {
    pagePath: "/properties/lst_demo_0001",
    landingPagePath: "/guides/example-springs",
  },
} satisfies InquiryInput;

test("inquiry email through Resend", { timeout: 60_000 }, async (t) => {
  const directory = await mkdtemp(`${tmpdir()}/idx-inquiry-email-`);
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  const { id: keyId, secret } = await keyCommand(
    directory,
    "create",
    "site_demo_primary",
    "listings:read,inquiries:write,inquiries:read",
  );
  const stub = await startEmailStub(t);
  const enabled = {
    ...emailSettings,
    IDX_TEST_RESEND_URL: stub.baseUrl,
    RESEND_BASE_URL: stub.baseUrl + "/wrong",
  };
  const privateValues = [
    ...Object.values(emailSettings),
    input.visitor.name,
    input.visitor.email,
    input.message,
  ];
  privateValues.forEach(registerSecret);
  const logs: string[] = [];
  const keys = new Set<string>();
  let engine: Awaited<ReturnType<typeof startEngine>>;
  const restoreLimit = await setInquiryLimit(db, "site_demo_primary", 100);
  t.after(async () => {
    await engine?.stop();
    await stub.close();
    await db.query(
      "DELETE FROM idx.inquiries WHERE site_id='site_demo_primary' AND idempotency_key=ANY($1)",
      [[...keys]],
    );
    await db.query("DELETE FROM idx.site_secret_keys WHERE id=$1", [keyId]);
    await restoreLimit();
    await db.end();
    await rm(directory, { recursive: true, force: true });
  });
  engine = await startEngine(enabled);

  async function create(
    key = `"${randomUUID()}"`,
    body: InquiryInput = input,
    status = 201,
    signal?: AbortSignal,
  ) {
    keys.add(key);
    const { response, content } = await postInquiry(secret, key, body, status, {
      signal,
    });
    return {
      receipt: content,
      requestId: response.headers.get("Request-Id"),
      location: response.headers.get("Location"),
    };
  }

  async function readKept(created: Awaited<ReturnType<typeof create>>) {
    const { id, receivedAt } = created.receipt.data;
    assert.deepEqual(created.receipt, { data: { id, receivedAt }, meta: {} });
    assert.equal(created.location, `${path}/${id}`);
    const response = await fetch(origin + created.location, {
      headers: { Authorization: `Bearer ${secret}` },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), created.receipt);
    const { rows } = await db.query(
      "SELECT received_at FROM idx.inquiries WHERE id=$1",
      [id],
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].received_at.toISOString(), receivedAt);
  }

  async function expectEmail(
    created: Awaited<ReturnType<typeof create>>,
    errorType?: string,
    upstreamStatus: number | null = null,
  ) {
    assert.deepEqual(await stub.emailLog(engine, created.requestId), {
      operation: "inquiry.email",
      inquiryId: created.receipt.data.id,
      requestId: created.requestId,
      ...(errorType
        ? { outcome: "failure", errorType, upstreamStatus }
        : { outcome: "success" }),
    });
  }

  function waitForBlocked(table: string, count: number) {
    return t.waitFor(async () => {
      const { rowCount } = await db.query(
        "SELECT 1 FROM pg_locks WHERE relation=$1::regclass AND NOT granted",
        [table],
      );
      assert.equal(rowCount, count);
    });
  }

  const key = `"${randomUUID()}"`;
  await t.test(
    "the receipt and row are available while Resend holds its response",
    async () => {
      const release = stub.hold();
      let created;
      try {
        created = await create(key, input, 201, AbortSignal.timeout(2000));
        await readKept(created);
        await stub.waitForSends(1);
        assert.ok(!engine.logs().includes('"inquiry.email"'));
      } finally {
        release();
      }
      await expectEmail(created);
      assert.equal(stub.sent.length, 1);
      const [send] = stub.sent;
      const { id, receivedAt } = created.receipt.data;
      assert.equal(send.method, "POST");
      assert.equal(send.path, "/emails");
      assert.ok(
        send.headers.authorization === `Bearer ${emailSettings.RESEND_API_KEY}`,
      );
      assert.equal(send.headers["user-agent"], "resend-node:6.17.2");
      assert.equal(send.headers["idempotency-key"], id);
      assert.equal(send.headers["content-type"], "application/json");
      assert.deepEqual(send.body, {
        from: emailSettings.INQUIRY_EMAIL_FROM,
        to: emailSettings.INQUIRY_EMAIL_TO,
        reply_to: input.visitor.email,
        subject: `New inquiry for ${listingAddress}`,
        text: [
          `Name: ${input.visitor.name}`,
          `Email: ${input.visitor.email}`,
          `Listing ID: ${input.listingId}`,
          `Listing address: ${listingAddress}`,
          `Page path: ${input.context.pagePath}`,
          `Landing page path: ${input.context.landingPagePath}`,
          `Received at: ${receivedAt}`,
          `Inquiry ID: ${id}`,
          "",
          "Message:",
          input.message,
        ].join("\n"),
      });
      assert.deepEqual((await create(key)).receipt, created.receipt);
      await create(
        key,
        { ...input, message: "Changed synthetic message" },
        422,
      );
      await db.query("REVOKE INSERT ON idx.inquiries FROM idx_runtime");
      try {
        await create(undefined, input, 503);
      } finally {
        await db.query("GRANT INSERT ON idx.inquiries TO idx_runtime");
      }
      assert.equal(stub.sent.length, 1);
    },
  );

  await t.test(
    "concurrent duplicates send once and withhold a restricted address",
    async () => {
      const listingId = "lst_demo_0002";
      const body = {
        ...input,
        listingId,
        context: { pagePath: `/properties/${listingId}` },
      };
      const duplicate = `"${randomUUID()}"`;
      await db.query("BEGIN");
      await db.query("LOCK TABLE idx.inquiries IN SHARE MODE");
      const pending = Promise.all(
        Array.from({ length: 4 }, () => create(duplicate, body)),
      );
      void pending.catch(() => {});
      try {
        await waitForBlocked("idx.inquiries", 2);
        assert.equal(stub.sent.length, 1);
      } finally {
        await db.query("ROLLBACK");
      }
      const results = await pending;
      for (const result of results)
        assert.deepEqual(result.receipt, results[0].receipt);
      const { rowCount } = await db.query(
        "SELECT 1 FROM idx.inquiries WHERE site_id='site_demo_primary' AND idempotency_key=$1",
        [duplicate],
      );
      assert.equal(rowCount, 1);
      await stub.waitForSends(2);
      const send = stub.sent[1];
      assert.equal(send.headers["idempotency-key"], results[0].receipt.data.id);
      assert.equal(send.body.subject, `New inquiry for ${listingId}`);
      assert.match(String(send.body.text), /Listing address: Unavailable/);
      assert.doesNotMatch(
        String(send.body.text),
        /Hidden Stardust|Landing page path/,
      );
      const log = await stub.emailLog(engine, results[0].receipt.data.id);
      assert.equal(log.outcome, "success");
    },
  );

  await t.test(
    "an old feed still supplies a visible address for inquiry email",
    async () => {
      const {
        rows: [feed],
      } = await db.query(
        "SELECT refreshed_at FROM idx.feeds WHERE id = 'feed_demo_primary'",
      );
      try {
        await db.query("BEGIN");
        await db.query("LOCK TABLE idx.inquiries IN SHARE MODE");
        const pending = create();
        void pending.catch(() => {});
        try {
          await waitForBlocked("idx.inquiries", 1);
          const expired = await db.query(`
            UPDATE idx.feeds SET refreshed_at = '2000-01-01'
            WHERE id = 'feed_demo_primary'
          `);
          assert.equal(expired.rowCount, 1);
        } finally {
          await db.query("COMMIT");
        }
        const created = await pending;
        await readKept(created);
        await expectEmail(created);
        await stub.waitForSends(3);
        const { body } = stub.sent[2];
        assert.equal(body.subject, `New inquiry for ${listingAddress}`);
        assert.ok(
          String(body.text).includes(`Listing address: ${listingAddress}`),
        );
        const alreadyOld = await create();
        await readKept(alreadyOld);
        await expectEmail(alreadyOld);
        await stub.waitForSends(4);
        assert.equal(stub.sent[3].body.subject, body.subject);
      } finally {
        await db.query(
          "UPDATE idx.feeds SET refreshed_at = $1 WHERE id = 'feed_demo_primary'",
          [feed.refreshed_at],
        );
      }
    },
  );

  await t.test("unavailable listings still get saved and emailed", async () => {
    for (const listingId of ["lst_demo_0006", "lst_demo_0024"]) {
      const sent = stub.sent.length;
      const created = await create(undefined, { ...input, listingId });
      await readKept(created);
      await expectEmail(created);
      await stub.waitForSends(sent + 1);
      const { body } = stub.sent[sent];
      assert.equal(body.subject, `New inquiry for ${listingId}`);
      assert.match(String(body.text), /Listing address: Unavailable/);
      assert.ok(String(body.text).includes(input.context.pagePath));
    }
    await db.query("REVOKE SELECT (address) ON idx.listings FROM idx_runtime");
    try {
      const created = await create();
      await readKept(created);
      await expectEmail(created);
      await stub.waitForSends(7);
      const { text } = stub.sent[6].body;
      assert.match(String(text), /Listing address: Unavailable/);
    } finally {
      await db.query("GRANT SELECT (address) ON idx.listings TO idx_runtime");
    }
  });

  await t.test("keeps and replays long listing IDs", async () => {
    const longKey = `"${randomUUID()}"`;
    const body = { ...input, listingId: `lst_${"x".repeat(1024)}` };
    valid("/components/schemas/InquiryInput", body);
    const created = await create(longKey, body);
    await readKept(created);
    await expectEmail(created);
    assert.deepEqual((await create(longKey, body)).receipt, created.receipt);
    await stub.waitForSends(8);
    const send = stub.sent[7];
    assert.equal(send.body.subject, "New property inquiry");
    assert.ok(String(send.body.text).includes(`Listing ID: ${body.listingId}`));
  });

  await t.test("held listings keep their addresses out of email", async () => {
    await withHeldListing(db, async (listingId, street) => {
      const created = await create();
      await expectEmail(created);
      await stub.waitForSends(9);
      const { body } = stub.sent[8];
      const text = String(body.text);
      assert.equal(body.subject, `New inquiry for ${listingId}`);
      assert.ok(text.includes(`Listing ID: ${listingId}`));
      assert.ok(text.includes(`Page path: ${input.context.pagePath}`));
      assert.ok(!text.includes(street));
    });
  });

  await t.test("saves a ninth inquiry with blocked lookups", async () => {
    const burstKeys = Array.from({ length: 8 }, () => `"${randomUUID()}"`);
    await db.query("BEGIN");
    try {
      await db.query("LOCK TABLE idx.listings IN ACCESS EXCLUSIVE MODE");
      const burst = Promise.all(
        burstKeys.map((key, index) =>
          create(key, { ...input, message: `Synthetic burst ${index}` }),
        ),
      );
      void burst.catch(() => {});
      // Wait for all saves while the address lookups are still blocked.
      await t.waitFor(async () => {
        const { rowCount } = await db.query(
          "SELECT 1 FROM idx.inquiries WHERE site_id=$1 AND idempotency_key=ANY($2)",
          ["site_demo_primary", burstKeys],
        );
        assert.equal(rowCount, burstKeys.length);
      });
      const ninth = await create();
      await readKept(ninth);
      const saved = [...(await burst), ninth];
      await stub.waitForSends(18);
      for (const inquiry of saved) {
        await expectEmail(inquiry);
        const send = stub.sent.find(
          ({ headers }) =>
            headers["idempotency-key"] === inquiry.receipt.data.id,
        );
        assert.equal(send?.body.subject, `New inquiry for ${input.listingId}`);
        const text = String(send?.body.text);
        assert.ok(text.includes(`Listing ID: ${input.listingId}`));
        assert.ok(text.includes(`Page path: ${input.context.pagePath}`));
        assert.match(text, /Listing address: Unavailable/);
        assert.doesNotMatch(text, /Imaginary Lantern Lane/);
      }
    } finally {
      await db.query("ROLLBACK");
    }
  });

  await t.test("saves an inquiry during blocked listing reads", async () => {
    await db.query("BEGIN");
    let listingReads;
    try {
      await db.query("LOCK TABLE idx.listings IN ACCESS EXCLUSIVE MODE");
      const url = `${origin}/api/v1/listings/${input.listingId}`;
      listingReads = Promise.allSettled(
        Array.from({ length: 5 }, () =>
          fetch(url, { headers: { Authorization: `Bearer ${secret}` } }),
        ),
      );
      await waitForBlocked("idx.listings", 4);
      const created = await create();
      await readKept(created);
      await expectEmail(created);
    } finally {
      await db.query("ROLLBACK");
      await listingReads;
    }
    await stub.waitForSends(19);
  });

  await t.test(
    "general and property inquiries save and email the supplied contact fields",
    () => checkInquiryForms(db, engine, stub, secret),
  );

  await t.test(
    "upstream HTTP errors, timeout and refused connection leave readable receipts",
    async () => {
      for (const status of [500, 502]) {
        stub.status(status);
        const rejected = await create();
        await expectEmail(rejected, "EmailServiceError", status);
        await readKept(rejected);
      }
      const release = stub.hold();
      try {
        const timedOut = await create();
        await expectEmail(timedOut, "TimeoutError");
        await readKept(timedOut);
      } finally {
        release();
      }
      assert.equal(stub.sent.length, 26);
      await engine.stop();
      logs.push(engine.logs());
      const closedStub = await startEmailStub(t);
      await closedStub.close();
      engine = await startEngine({
        ...enabled,
        IDX_TEST_RESEND_URL: closedStub.baseUrl,
      });
      const refused = await create();
      await expectEmail(refused, "NetworkError");
      await readKept(refused);
    },
  );

  await t.test("a newline in the mail key causes a send error", async () => {
    await engine.stop();
    logs.push(engine.logs());
    engine = await startEngine({
      ...enabled,
      RESEND_API_KEY: `${enabled.RESEND_API_KEY}\nextra`,
    });
    const created = await create();
    await expectEmail(created, "EmailSendError");
    await readKept(created);
  });

  await t.test(
    "no email settings stay quiet and partial settings stop Node at startup",
    async () => {
      await engine.stop();
      logs.push(engine.logs());
      engine = await startEngine({ IDX_TEST_RESEND_URL: stub.baseUrl });
      await readKept(await create());
      assert.ok(!engine.logs().includes('"inquiry.email"'));
      assert.equal(stub.sent.length, 26);
      await assert.rejects(
        execute(process.execPath, ["packages/engine/src/runtime/node.ts"], {
          env: { ...process.env, RESEND_API_KEY: enabled.RESEND_API_KEY },
          timeout: 5000,
        }),
        (error: { code: number; stderr: string }) => {
          assert.equal(error.code, 1);
          assert.match(
            error.stderr,
            /Set all three inquiry email settings together/,
          );
          logs.push(error.stderr);
          return true;
        },
      );
      for (const value of privateValues) {
        assert.ok(![...logs, engine.logs()].some((log) => log.includes(value)));
      }
    },
  );
});
