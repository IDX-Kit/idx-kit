import pg from "pg";
import { logLine } from "../log.ts";
import { runSync, syncFailure } from "../sync/run.ts";
import { feedTokenSchema } from "./sync-feed-settings.ts";

export async function runWithWriter(
  connectionString: string | undefined,
  feed: Parameters<typeof runSync>[1],
  token: string | undefined,
) {
  const parsed = feedTokenSchema.safeParse(token);
  if (!parsed.success) throw new Error("Invalid sync feed token");
  if (!connectionString || !/^postgres(?:ql)?:\/\/\S+$/.test(connectionString))
    throw new Error("Invalid sync database settings");
  let result;
  try {
    const client = new pg.Client({
      connectionString,
      connectionTimeoutMillis: 5000,
    });
    client.on("error", () => {});
    try {
      await client.connect();
      result = await runSync(client, feed, parsed.data);
    } finally {
      await client.end();
    }
  } catch {
    throw new Error("Sync database operation failed");
  }
  console.log(logLine({ operation: "listing.sync", ...result }));
  const failure = syncFailure(result);
  if (failure) throw new Error(failure);
}
