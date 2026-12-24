import type { FeedNextStep } from "../db/feed-sync-outcomes.ts";

export function syncExitCode(
  code: string,
  step: FeedNextStep | { kind: "none" },
) {
  if (code === "wait_save_failed") return 1;
  if (code === "position_changed" || step.kind === "retry") return 3;
  return step.kind === "stop" ? 4 : 0;
}
