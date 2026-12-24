import pg from "pg";
import { ResoConnector } from "../connectors/reso.ts";
import { emptyCounts, readFeedState } from "../db/feed-sync-outcomes.ts";
import { syncFullScan } from "../sync/full-scan.ts";
import { syncIncrementally } from "../sync/incremental.ts";
import { feedHolds, withFeedHolds } from "../sync/pages.ts";
import { syncScheduled } from "../sync/scheduled.ts";
import { FeedSettingsError } from "./sync-feed-settings.ts";
import { readSyncSettings } from "./sync-settings.ts";

function fail(code: number, message: string) {
  process.stderr.write(`${message}\n`);
  return code;
}

function print(output: object) {
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

function failRun(
  feedId: string,
  code: string,
  message: string,
  scheduled: boolean,
) {
  const holds = feedHolds(code === "missing_feed" ? undefined : null);
  print({
    feedId,
    code,
    counts: emptyCounts,
    holds,
    ...(scheduled && { status: null }),
  });
  return fail(1, message);
}

async function run() {
  const [command, ...args] = process.argv.slice(2);
  const scheduled = command === "scheduled";
  if (command === "scan" && args.length) {
    return fail(
      2,
      "Usage: sync scan. A clean scan always removes missing listings.",
    );
  }
  if (
    args.length ||
    (!scheduled &&
      command !== "status" &&
      command !== "incremental" &&
      command !== "scan")
  ) {
    return fail(2, "Usage: sync scheduled | incremental | scan | status");
  }
  let settings;
  let client;
  try {
    settings = await readSyncSettings(command === "status");
    client = new pg.Client({
      connectionString: settings.connectionString,
      connectionTimeoutMillis: 1500,
    });
  } catch (error) {
    return fail(
      1,
      error instanceof FeedSettingsError
        ? error.message
        : "Invalid sync settings. Check the feed file, writer database URL, and token requirements.",
    );
  }
  const { feed, feedToken } = settings;
  const { feedId, propertyUrl, pageSize, synthetic, disclosures } = feed;
  // Connection loss also rejects pending queries. Keep event text out of diagnostics.
  client.on("error", () => {});
  try {
    await client.connect();
    const state = await readFeedState(client, feedId, command === "status");
    if (!state) {
      return failRun(
        feedId,
        "missing_feed",
        "The configured feed is missing from the database.",
        scheduled,
      );
    }
    if (command === "status") {
      print(state.status);
      return 0;
    }
    const options = {
      feedId,
      propertyUrl,
      synthetic,
      disclosures,
      connector: new ResoConnector(
        propertyUrl.href,
        feedToken!,
        undefined,
        pageSize,
      ),
    };
    const result = scheduled
      ? await syncScheduled(client, options, state)
      : await withFeedHolds(
          client,
          feedId,
          command === "incremental"
            ? syncIncrementally(client, options, undefined, state)
            : syncFullScan(client, options),
        );
    const step = ("nextStep" in result ? result.nextStep : undefined) ?? {
      kind: "none" as const,
    };
    print({ feedId, ...result, nextStep: step });
    if (result.code === "wait_save_failed")
      return fail(1, "Could not save the provider's wait.");
    if (result.code === "position_changed" || step.kind === "retry") return 3;
    return step.kind === "stop" ? 4 : 0;
  } catch {
    return failRun(
      feedId,
      "database_failed",
      "Could not access the sync database.",
      scheduled,
    );
  } finally {
    await client.end();
  }
}

process.exitCode = await run();
