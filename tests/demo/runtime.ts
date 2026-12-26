import { startWorkerSite, workerRuntime } from "../workers/runtime.ts";
import { captureLog } from "../logs.ts";
import { spawn } from "node:child_process";
import type { SpawnOptions } from "node:child_process";
import { once } from "node:events";
import { setTimeout } from "node:timers/promises";

export async function startSite(
  secret: string,
  base = "http://127.0.0.1:8787",
  port = 4321,
) {
  if (workerRuntime) return startWorkerSite(secret, base, port);
  return startNodeSite(port, process.execPath, ["start.mjs"], {
    cwd: "examples/demo-site",
    env: {
      ...process.env,
      IDX_ENGINE_URL: base,
      IDX_SECRET_KEY: secret,
      HOST: "127.0.0.1",
      PORT: String(port),
    },
  });
}

export async function startNodeSite(
  port: number,
  command: string,
  args: string[],
  options: Pick<SpawnOptions, "cwd" | "env"> = {},
) {
  const child = spawn(command, args, {
    ...options,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  child.stdout.on("data", (chunk) => {
    logs += chunk;
    captureLog("site", String(chunk));
  });
  child.stderr.on("data", (chunk) => {
    logs += chunk;
    captureLog("site", String(chunk));
  });
  const closed = once(child, "close");
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) break;
    if (
      await fetch(`http://127.0.0.1:${port}/`).then(
        (r) => r.ok,
        () => false,
      )
    ) {
      return {
        logs: () => logs,
        async stop() {
          child.kill("SIGTERM");
          await closed;
        },
      };
    }
    await setTimeout(100);
  }
  if (child.exitCode === null) {
    child.kill("SIGTERM");
    await closed;
  }
  throw new Error("Site did not start: " + logs);
}
