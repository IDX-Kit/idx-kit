import pg from "pg";
import contract from "../../../../.generated/openapi.json" with { type: "json" };
import metadata from "../../package.json" with { type: "json" };
import { repository } from "../db/read.ts";
import type { Database } from "../db/read.ts";
import {
  inquiryEmailSettings,
  retryInquiryEmails,
} from "../domain/inquiry-email.ts";
import type { InquiryEmailEnv } from "../domain/inquiry-email.ts";
import { createApp } from "../http/app.ts";
import { failureFields, logLine } from "../log.ts";

const app = createApp(undefined, contract, metadata.version);

interface Env extends InquiryEmailEnv {
  HYPERDRIVE: { connectionString: string };
  TURNSTILE_SECRET_KEY?: unknown;
}

function openRepository(env: Env) {
  let client: pg.Client | undefined;
  let connection: Promise<void> | undefined;
  // Only create a client when this request or scheduled run needs the database.
  const db: Database = {
    async query(text, values) {
      client ??= new pg.Client({
        connectionString: env.HYPERDRIVE.connectionString,
        connectionTimeoutMillis: 1500,
        query_timeout: 2000,
        statement_timeout: 2000,
      });
      connection ??= client.connect();
      await connection;
      return client.query(text, values);
    },
  };
  return {
    repo: repository(db),
    async close(this: void, requestId?: string | null) {
      await client?.end().catch((error: unknown) => {
        console.error(
          logLine({
            operation: "database.close",
            requestId,
            ...failureFields(error),
          }),
        );
      });
    },
  };
}

export default {
  async fetch(
    request: Request,
    env: Env,
    context: { waitUntil(task: Promise<void>): void },
  ) {
    const { repo, close } = openRepository(env);
    let response: Response | undefined;
    let emailTask: Promise<void> | undefined;
    try {
      response = await app.fetch(request, {
        db: repo,
        inquiryOptions: () => ({
          email: {
            settings: inquiryEmailSettings(env),
            waitUntil(task) {
              emailTask = task;
              context.waitUntil(task);
            },
          },
          turnstileSecret: env.TURNSTILE_SECRET_KEY,
        }),
      });
      return response;
    } finally {
      const finish = () => close(response?.headers.get("Request-Id"));
      if (emailTask) context.waitUntil(emailTask.then(finish, finish));
      else await finish();
    }
  },
  async scheduled(this: void, _event: unknown, env: Env) {
    const { repo, close } = openRepository(env);
    try {
      await retryInquiryEmails(repo, inquiryEmailSettings(env));
    } finally {
      await close();
    }
  },
};
