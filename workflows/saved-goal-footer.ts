import type { DelegatedGoalEntry } from "./delegated-goals.ts";

export const SAVED_GOAL_STATUS_KEY = "saved-goals";
const OBJECTIVE_LIMIT = 60;

/** Footer text for saved Goals that are running, or undefined when none are. */
export function savedGoalFooterText(
  entries: readonly Pick<DelegatedGoalEntry, "status" | "text">[],
): string | undefined {
  const running = entries.filter((entry) => entry.status === "active");
  if (running.length === 0) return undefined;
  if (running.length > 1) return `${running.length} saved Goals running`;
  const line = running[0]!.text.trim().split("\n")[0] ?? "";
  const objective = line.length > OBJECTIVE_LIMIT ? `${line.slice(0, OBJECTIVE_LIMIT - 1)}…` : line;
  return `Saved Goal running (${objective})`;
}
