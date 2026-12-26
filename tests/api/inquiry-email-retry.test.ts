import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { test } from "node:test";
import pg from "pg";
import { repository } from "@idx-kit/engine/src/db/read.ts";
import { createInquiry } from "@idx-kit/engine/src/domain/inquiry.ts";
import { registerSecret } from "../logs.ts";
import { startInquiryWorker } from "../workers/runtime.ts";
import { emailSettings, startEmailStub } from "./email-stub.ts";
import { postInquiry, withHeldListing } from "./inquiry-request.ts";
import { keyCommand, setInquiryLimit, startEngine } from "./runtime.ts";

const site = "site_demo_primary";
// Contact details are synthetic.
const input = {
  listingId: "lst_demo_0001",
  visitor: {
    name: "Synthetic Retry Visitor",
    email: "retry@example.invalid",
    phone: "202-555-0142",
  },
  context: { pagePath: "/contact" },
};

for (const runtime of ["Node", "Worker"]) {
  test(`${runtime} retries email`, { timeout: 60_000 }, async (t) => {
    const directory = await mkdtemp(`${tmpdir()}/idx-email-retry-`);
    const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
    const restricted = new pg.Client({
      connectionString: process.env.RUNTIME_DATABASE_URL,
    });
    await db.connect();
    await restricted.connect();
    const repo = repository(restricted);
    const restoreLimit = await setInquiryLimit(db, site, 100);
    const { id, secret } = await keyCommand(
      directory,
      "create",
      site,
      "inquiries:write",
    );
    const stub = await startEmailStub(t);
    Object.values(input.visitor).forEach(registerSecret);
    const ids: string[] = [];
    let stop: (() => Promise<void>) | undefined;
    t.after(async () => {
      await stop?.();
      await stub.close();
      await db.query("DELETE FROM idx.inquiries WHERE id=ANY($1)", [ids]);
      await db.query("DELETE FROM idx.site_secret_keys WHERE id=$1", [id]);
      await restoreLimit();
      await Promise.all([restricted.end(), db.end()]);
      await rm(directory, { recursive: true, force: true });
    });

    async function start(vars: Record<string, string>) {
      await stop?.();
      if (runtime === "Worker") {
        const engine = await startInquiryWorker(directory, vars, stub.baseUrl);
        stop = engine.stop;
        return engine;
      }
      const engine = await startEngine({
        ...vars,
        IDX_TEST_RESEND_URL: stub.baseUrl,
        IDX_TEST_EMAIL_CLOCK: "1",
      });
      assert.ok("advanceEmailTimer" in engine);
      stop = () => engine.stop();
      return { ...engine, tick: () => engine.advanceEmailTimer() };
    }

    async function submit() {
      const { response, content } = await postInquiry(
        secret,
        `"${randomUUID()}"`,
        input,
        201,
      );
      const id = String(content.data.id);
      ids.push(id);
      return { id, requestId: response.headers.get("Request-Id") };
    }

    async function retry(
      engine: Awaited<ReturnType<typeof start>>,
      index: number,
      attempted: number,
      sent: number,
      waiting: number,
      expired = 0,
      mode = "enabled",
    ) {
      await engine.tick();
      assert.deepEqual(await stub.retryLog(engine, index), {
        operation: "inquiry.email.retry",
        mode,
        attempted,
        sent,
        waiting,
        expired,
      });
    }

    await start({});
    const off = await submit();
    const owed: string[] = [];
    if (runtime === "Worker") {
      const partial = await start({
        INQUIRY_EMAIL_FROM: emailSettings.INQUIRY_EMAIL_FROM,
      });
      const inquiry = await submit();
      owed.push(inquiry.id);
      assert.equal(
        (await stub.emailLog(partial, inquiry.requestId)).errorType,
        "ConfigurationError",
      );
      await retry(partial, 0, 0, 0, 1, 0, "incomplete");
    }

    const engine = await start(emailSettings);
    const delivered = await submit();
    assert.equal(
      (await stub.emailLog(engine, delivered.requestId)).outcome,
      "success",
    );
    assert.equal(stub.sent[0].headers["user-agent"], "resend-node:6.17.2");
    assert.equal(stub.sent[0].headers["idempotency-key"], delivered.id);
    stub.status(500);
    const failed = await submit();
    const fresh = await submit();
    owed.push(failed.id);
    for (const inquiry of [failed, fresh])
      assert.equal(
        (await stub.emailLog(engine, inquiry.requestId)).outcome,
        "failure",
      );
    while (owed.length < 11) {
      // Save through the production path and stop before starting delivery.
      const { row } = await createInquiry(
        repo,
        site,
        `"${randomUUID()}"`,
        input,
        { enforceLimit: false, emailRequested: true },
        async () => {},
      );
      ids.push(row.id);
      owed.push(row.id);
    }
    await db.query(
      "UPDATE idx.inquiries SET received_at=now()-interval '3 minutes' WHERE id=ANY($1)",
      [[...owed, delivered.id, off.id]],
    );
    const older = owed[0];
    await db.query(
      `UPDATE idx.inquiries SET received_at=now()-interval '7 minutes',
        email_attempted_at=now()-interval '5 minutes' WHERE id=$1`,
      [older],
    );
    const readyAgain = () =>
      db.query(
        "UPDATE idx.inquiries SET email_attempted_at=email_attempted_at-interval '3 minutes' WHERE id=ANY($1)",
        [owed],
      );
    const retriedIds = (start: number) =>
      stub.sent.slice(start).map(({ headers }) => headers["idempotency-key"]);

    await retry(engine, 0, 10, 0, 12);
    const firstBatch = retriedIds(3);
    assert.equal(new Set(firstBatch).size, 10);
    assert.ok(firstBatch.every((id) => owed.includes(String(id))));
    assert.ok(firstBatch.includes(older));
    const skipped = owed.find((id) => !firstBatch.includes(id));
    assert.ok(skipped);
    const contact = stub.sent[3].body;
    assert.equal(contact.reply_to, input.visitor.email);
    for (const value of Object.values(input.visitor))
      assert.ok(String(contact.text).includes(value));
    assert.match(
      String(contact.text),
      /Listing address: 101 Imaginary Lantern Lane/,
    );

    await readyAgain();
    await retry(engine, 1, 10, 0, 12);
    assert.ok(retriedIds(13).includes(skipped));

    await readyAgain();
    await restricted.query("BEGIN");
    try {
      const held = await repo.takeInquiryEmails();
      assert.equal(held.length, 10);
      await retry(engine, 2, 1, 0, 12);
      assert.ok(owed.includes(String(retriedIds(23)[0])));
      assert.ok(held.every(({ id }) => !retriedIds(23).includes(id)));
      await restricted.query("COMMIT");
    } catch (error) {
      await restricted.query("ROLLBACK");
      throw error;
    }
    assert.deepEqual(await repo.takeInquiryEmails(), []);
    await readyAgain();

    if (runtime === "Node") {
      const sentAt = () =>
        restricted.query(
          "SELECT email_sent_at FROM idx.inquiries WHERE id=$1",
          [delivered.id],
        );
      const before = await sentAt();
      assert.ok(before.rows[0].email_sent_at);
      await repo.markInquiryEmailed(delivered.id);
      assert.deepEqual((await sentAt()).rows, before.rows);
      const writer = new pg.Client({
        connectionString: process.env.LISTING_WRITER_DATABASE_URL,
      });
      await writer.connect();
      t.after(() => writer.end());
      for (const sql of [
        "SELECT * FROM idx.take_inquiry_emails()",
        "SELECT idx.mark_inquiry_emailed('inq_synthetic')",
      ])
        await assert.rejects(writer.query(sql), { code: "42501" });
    }

    const expired = owed[owed.length - 1];
    await db.query(
      "UPDATE idx.inquiries SET received_at=now()-interval '23 hours 1 minute' WHERE id=$1",
      [expired],
    );
    stub.status(200);
    await withHeldListing(db, async (_listingId, street) => {
      await retry(engine, 3, 10, 10, 1, 1);
      for (const { body } of stub.sent.slice(24)) {
        assert.match(String(body.text), /Listing address: Unavailable/);
        assert.ok(!String(body.text).includes(street));
      }
    });
    assert.deepEqual(new Set(retriedIds(24)), new Set(owed.slice(0, -1)));
    await retry(engine, 4, 0, 0, 1, 1);
    assert.equal(stub.sent.length, 34);
    const { rows } = await db.query(
      "SELECT email_requested FROM idx.inquiries WHERE id=$1",
      [off.id],
    );
    assert.deepEqual(rows, [{ email_requested: false }]);
    await db.query("DELETE FROM idx.inquiries WHERE id=ANY($1)", [
      [fresh.id, expired],
    ]);
    await retry(engine, 5, 0, 0, 0);
  });
}
