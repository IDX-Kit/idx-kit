import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import pg from "pg";
import { repository } from "@idx-kit/engine/src/db/read.ts";
import { createInquiry } from "@idx-kit/engine/src/domain/inquiry.ts";
import { configs, readConfig } from "../../scripts/check-worker-config.mjs";
import { registerSecret } from "../logs.ts";
import { startWorker } from "../workers/runtime.ts";
import {
  emailSettings,
  startEmailStub,
  waitForEmailLog,
} from "./email-stub.ts";
import { postInquiry, withHeldListing } from "./inquiry-request.ts";
import { keyCommand, startEngine } from "./runtime.ts";

const site = "site_demo_primary";
const input = {
  listingId: "lst_demo_0001",
  visitor: { name: "Synthetic Retry Visitor", phone: "202-555-0142" },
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
    const { id, secret } = await keyCommand(
      directory,
      "create",
      site,
      "inquiries:write",
    );
    const stub = await startEmailStub();
    Object.values(input.visitor).forEach(registerSecret);
    const ids: string[] = [];
    let engine: Awaited<ReturnType<typeof startEngine>> | undefined;
    t.after(async () => {
      await engine?.stop();
      await stub.close();
      await db.query("DELETE FROM idx.inquiries WHERE id=ANY($1)", [ids]);
      await db.query("DELETE FROM idx.site_secret_keys WHERE id=$1", [id]);
      await restricted.end();
      await db.end();
      await rm(directory, { recursive: true, force: true });
    });

    const { config } = await readConfig(configs.engine);
    const workerName = config.name;
    assert.ok(typeof workerName === "string");
    async function start(enabled: boolean) {
      await engine?.stop();
      const vars: Record<string, string> = enabled ? emailSettings : {};
      if (runtime === "Node") {
        engine = await startEngine({
          ...vars,
          IDX_TEST_RESEND_URL: stub.baseUrl,
        });
        return engine;
      }
      const path = `${directory}/wrangler.json`;
      await writeFile(
        path,
        JSON.stringify({
          ...config,
          main: resolve("tests/workers/email-entry.ts"),
          define: {
            IDX_TEST_RESEND_URL: JSON.stringify(stub.baseUrl),
            IDX_TEST_TURNSTILE_URL: JSON.stringify(stub.baseUrl),
          },
          vars,
        }),
      );
      engine = await startWorker(path, 8787);
      return engine;
    }
    async function submit() {
      const { response, content } = await postInquiry(
        secret,
        `"${randomUUID()}"`,
        input,
        201,
      );
      ids.push(content.data.id);
      return {
        id: content.data.id as string,
        requestId: response.headers.get("Request-Id"),
      };
    }
    async function retry(expected: {
      attempted: number;
      sent: number;
      waiting: number;
      expired: number;
    }) {
      const running = await start(true);
      if (runtime === "Worker") {
        const explorer = "http://127.0.0.1:8787/cdn-cgi/local/explorer/api";
        const response = await fetch(
          `${explorer}/local/scheduled?worker=${workerName}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ cron: "*/5 * * * *" }),
          },
        );
        const data = await response.json();
        assert.ok(response.ok && data.success && data.result.outcome === "ok");
      }
      const operation = "inquiry.email.retry";
      for (let attempt = 0; attempt < 100; attempt++) {
        const line = running
          .logs()
          .split("\n")
          .find((line) => line.includes(`"${operation}"`));
        if (line) {
          assert.deepEqual(JSON.parse(line), { operation, ...expected });
          return;
        }
        await setTimeout(50);
      }
      assert.fail("Missing inquiry email retry report");
    }

    await start(false);
    const off = await submit();
    const running = await start(true);
    stub.status(500);
    const recovered = await submit();
    const expired = await submit();
    for (const inquiry of [recovered, expired])
      assert.equal(
        (await waitForEmailLog(running, inquiry.requestId)).outcome,
        "failure",
      );
    await running.stop();

    // Stop at the durable save, before starting any email work.
    const interrupted = await createInquiry(
      repository(restricted),
      site,
      `"${randomUUID()}"`,
      input,
      { enforceLimit: false, emailRequested: true },
      async () => {},
    );
    ids.push(interrupted.row.id);
    const age = (ids: string[], elapsed: string) =>
      db.query(
        "UPDATE idx.inquiries SET received_at=now()-$2::interval WHERE id=ANY($1)",
        [ids, elapsed],
      );
    await age(ids, "2 minutes");
    await age([interrupted.row.id], "3 minutes");
    await retry({ attempted: 3, sent: 0, waiting: 3, expired: 0 });
    await stub.waitForSends(5);
    assert.equal(stub.sent[2].headers["idempotency-key"], interrupted.row.id);

    await age([expired.id], "23 hours 1 minute");
    stub.status(200);
    await withHeldListing(db, async (_listingId, street) => {
      await retry({ attempted: 2, sent: 2, waiting: 0, expired: 1 });
      await stub.waitForSends(7);
      for (const send of stub.sent.slice(5)) {
        assert.match(String(send.body.text), /Listing address: Unavailable/);
        assert.ok(!String(send.body.text).includes(street));
      }
    });
    assert.deepEqual(
      stub.sent.slice(5).map(({ headers }) => headers["idempotency-key"]),
      [interrupted.row.id, recovered.id],
    );
    await retry({ attempted: 0, sent: 0, waiting: 0, expired: 1 });
    assert.equal(stub.sent.length, 7);
    for (const [inquiry, requested, sent] of [
      [off.id, false, false],
      [expired.id, true, false],
      [recovered.id, true, true],
      [interrupted.row.id, true, true],
    ]) {
      const { rows } = await db.query(
        "SELECT email_requested, email_sent_at IS NOT NULL AS sent FROM idx.inquiries WHERE id=$1",
        [inquiry],
      );
      assert.deepEqual(rows, [{ email_requested: requested, sent }]);
    }
  });
}
