import pg from "pg";
import { ResoConnector } from "../connectors/reso.ts";
import { emptyCounts, readFeedState } from "../db/feed-sync-outcomes.ts";
import { syncFullScan } from "../sync/full-scan.ts";
import { syncIncrementally } from "../sync/incremental.ts";
import { LegacyDisclosuresError } from "./sync-feed-settings.ts";
import { readSyncSettings } from "./sync-settings.ts";

function fail(code: number, message: string) {
  process.stderr.write(`${message}\n`);
  return code;
}

function print(output: object) {
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

function failRun(feedId: string, code: string, message: string) {
  print({ feedId, code, counts: emptyCounts });
  return fail(1, message);
}

async function run() {
  const [command, ...args] = process.argv.slice(2);
  if (command === "scan" && args.length) {
    return fail(
      2,
      "Usage: sync scan. A clean scan always removes missing listings.",
    );
  }
  if (
    args.length ||
    (command !== "status" && command !== "incremental" && command !== "scan")
  ) {
    return fail(2, "Usage: sync incremental | scan | status");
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
      error instanceof LegacyDisclosuresError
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
      );
    }
    if (command === "status") {
      print(state.status);
      return 0;
    }
    if (command === "incremental" && state.waitingSeconds) {
      print({
        feedId,
        code: "waiting",
        secondsLeft: state.waitingSeconds,
        counts: emptyCounts,
      });
      return 3;
    }
    const options = {
      feedId,
      synthetic,
      disclosures,
      connector: new ResoConnector(
        propertyUrl.href,
        feedToken!,
        undefined,
        pageSize,
      ),
    };
    const result =
      command === "incremental"
        ? await syncIncrementally(client, options, undefined, state.checkpoint)
        : await syncFullScan(client, options);
    const step = ("nextStep" in result ? result.nextStep : undefined) ?? {
      kind: "none" as const,
    };
    const nextStep =
      step.kind === "retry"
        ? { kind: step.kind, afterSeconds: step.afterSeconds }
        : { kind: step.kind };
    print({
      feedId,
      code: result.code,
      nextStep,
      counts: result.counts,
      ...("message" in result && { message: result.message }),
      ...("outcomeSaved" in result &&
        result.outcomeSaved === false && { outcomeSaved: false }),
      ...("pagesRead" in result && {
        pagesRead: result.pagesRead,
        recordsSeen: result.recordsSeen,
        listingsRemoved: result.listingsRemoved,
      }),
      ...("unreadableRecords" in result && {
        unreadableRecords: result.unreadableRecords,
      }),
    });
    if (result.code === "position_changed" || step.kind === "retry") return 3;
    return step.kind === "stop" ? 4 : 0;
  } catch {
    return failRun(
      feedId,
      "database_failed",
      "Could not access the sync database.",
    );
  } finally {
    await client.end();
  }
}

process.exitCode = await run();
