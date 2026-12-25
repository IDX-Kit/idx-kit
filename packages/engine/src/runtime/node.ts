import { readFile } from "node:fs/promises";
import { serve } from "@hono/node-server";
import pg from "pg";
import { parse } from "yaml";
import { repository } from "../db/read.ts";
import {
  inquiryEmailSettings,
  retryInquiryEmails,
} from "../domain/inquiry-email.ts";
import { createApp } from "../http/app.ts";
import { failureFields, logLine } from "../log.ts";

if (!process.env.RUNTIME_DATABASE_URL)
  throw new Error("RUNTIME_DATABASE_URL is required");
const emailSettings = inquiryEmailSettings({
  RESEND_API_KEY: process.env.RESEND_API_KEY,
  INQUIRY_EMAIL_FROM: process.env.INQUIRY_EMAIL_FROM,
  INQUIRY_EMAIL_TO: process.env.INQUIRY_EMAIL_TO,
});
if (emailSettings.mode === "incomplete")
  throw new Error(
    "Set all three inquiry email settings together: RESEND_API_KEY, INQUIRY_EMAIL_FROM, and INQUIRY_EMAIL_TO.",
  );
function createPool(max: number) {
  const pool = new pg.Pool({
    connectionString: process.env.RUNTIME_DATABASE_URL,
    max,
    connectionTimeoutMillis: 1500,
    query_timeout: 2000,
    statement_timeout: 2000,
  });
  pool.on("connect", (client) => {
    // Keep an error listener across checkout. Queries and the idle pool report failures.
    client.on("error", () => {});
  });
  pool.on("error", (error) => {
    console.error(
      logLine({ operation: "database.idle", ...failureFields(error) }),
    );
  });
  return pool;
}
const contract = parse(
  await readFile(
    new URL("../../../../openapi/v1/openapi.yaml", import.meta.url),
    "utf8",
  ),
);
const { version } = JSON.parse(
  await readFile(new URL("../../package.json", import.meta.url), "utf8"),
);
function pooledRepository(pool: pg.Pool) {
  return repository(pool, () => pool.connect());
}
const listingPool = createPool(4);
const inquiryPool = createPool(2);
const listings = pooledRepository(listingPool);
const inquiries = {
  ...pooledRepository(inquiryPool),
  listing: listings.listing,
};
const options = {
  email: { settings: emailSettings },
  turnstileSecret: process.env.TURNSTILE_SECRET_KEY,
};
const app = createApp(undefined, contract, version);
const inquiryPath = "/api/v1/inquiries";
const server = serve(
  {
    fetch(request) {
      const path = app.getPath(request);
      const isInquiry =
        path === inquiryPath || path.startsWith(inquiryPath + "/");
      return app.fetch(request, {
        db: isInquiry ? inquiries : listings,
        inquiryOptions: () => options,
      });
    },
    hostname: "127.0.0.1",
    port: 8787,
  },
  () => process.stdout.write("Engine ready\n"),
);
const emailTimer =
  emailSettings.mode === "enabled"
    ? setInterval(
        () => void retryInquiryEmails(inquiries, emailSettings),
        300_000,
      )
    : undefined;
void retryInquiryEmails(inquiries, emailSettings);
for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.once(signal, () => {
    clearInterval(emailTimer);
    server.close(() => {
      void Promise.all([listingPool.end(), inquiryPool.end()]);
    });
  });
