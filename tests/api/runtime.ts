import { startWorker, workerRuntime } from "../workers/runtime.ts";
import { captureLog, registerSecret } from "../logs.ts";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, stat } from "node:fs/promises";
import { promisify } from "node:util";
import type pg from "pg";

export const execute = promisify(execFile);
export async function setListingRequestLimit(
  db: pg.Client,
  id: string,
  limit: number,
) {
  await db.query(
    "UPDATE idx.site_secret_keys SET listing_request_limit = $2 WHERE id = $1",
    [id, limit],
  );
}

export async function setInquiryLimit(
  db: pg.Client,
  site: string,
  limit: number,
) {
  const { rows } = await db.query<{ inquiry_limit: number }>(
    "SELECT inquiry_limit FROM idx.sites WHERE id=$1",
    [site],
  );
  const update = "UPDATE idx.sites SET inquiry_limit=$2 WHERE id=$1";
  await db.query(update, [site, limit]);
  return async () => {
    await db.query(update, [site, rows[0].inquiry_limit]);
  };
}

export async function preserveKeys(db: pg.Client) {
  const { rows } = await db.query(
    "SELECT id, revoked_at FROM idx.site_secret_keys",
  );
  return async () => {
    await db.query(
      "DELETE FROM idx.site_secret_keys WHERE NOT (id = ANY($1))",
      [rows.map((row) => row.id)],
    );
    for (const row of rows) {
      await db.query(
        "UPDATE idx.site_secret_keys SET revoked_at=$2 WHERE id=$1",
        [row.id, row.revoked_at],
      );
    }
  };
}
export async function keyCommand(
  directory: string,
  action: string,
  subject: string,
  scopes?: string,
  name = action,
) {
  const path = `${directory}/${name}.secret`;
  const args = [
    "run",
    "--silent",
    "key",
    "--",
    action,
    subject,
    ...(scopes ? [scopes, path] : []),
  ];
  const { stdout, stderr } = await execute("npm", args).catch((error) => {
    captureLog("key", error.stderr ?? "");
    throw error;
  });
  assert.equal(stderr, "");
  const id = stdout.trim();
  if (!scopes) return { id, secret: "", path };
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const secret = (await readFile(path, "utf8")).trim();
  registerSecret(secret);
  assert.ok(/^idx_secret_[A-Za-z0-9_-]{43}$/.test(secret));
  assert.equal(
    Buffer.from(secret.slice("idx_secret_".length), "base64url").length,
    32,
  );
  assert.ok(!stdout.includes(secret) && !stderr.includes(secret));
  return { id, secret, path };
}
export async function startEngine(vars: Record<string, string> = {}) {
  if (workerRuntime) return startWorker("packages/engine/wrangler.jsonc", 8787);
  const emailClock = `
    import { mock } from "node:test";
    mock.timers.enable({ apis: ["setInterval"] });
    process.on("SIGUSR2", () => mock.timers.tick(300_000));
  `;
  return startNodeEngine(
    process.execPath,
    [
      ...(vars.IDX_TEST_EMAIL_CLOCK
        ? [
            "--import",
            "data:text/javascript," + encodeURIComponent(emailClock),
          ]
        : []),
      ...(vars.IDX_TEST_RESEND_URL
        ? ["--import", "./tests/api/email-fetch.ts"]
        : []),
      ...(vars.IDX_TEST_TURNSTILE_URL
        ? ["--import", "./tests/api/turnstile-fetch.ts"]
        : []),
      "packages/engine/src/runtime/node.ts",
    ],
    vars,
  );
}

export async function startNodeEngine(
  command: string,
  args: string[],
  vars: Record<string, string> = {},
) {
  const child = spawn(command, args, {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...vars },
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
    captureLog("engine", String(chunk));
  });
  const exited = once(child, "exit");
  const timeout = setTimeout(() => child.kill("SIGTERM"), 10_000);
  try {
    await Promise.race([
      once(child.stdout, "data").then(([chunk]) =>
        assert.match(chunk.toString(), /Engine ready/),
      ),
      exited.then(() => {
        throw new Error("Engine exited before readiness");
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
  return {
    logs: () => stderr,
    advanceEmailTimer() {
      assert.ok(child.kill("SIGUSR2"));
    },
    async stop() {
      child.kill("SIGTERM");
      await exited;
    },
  };
}
