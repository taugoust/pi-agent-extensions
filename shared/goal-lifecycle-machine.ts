import type { GoalRecord, GoalStatus } from "./goal-model.ts";

/** Pure execution-record policy. Admission and asynchronous gates remain in adapters. */
export type State = GoalRecord;
export type Event =
  | { type: "transition"; status: GoalStatus }
  | { type: "edit" }
  | { type: "complete"; unfinishedTasks: readonly string[]; userOverride: boolean };
export type Result =
  | { accepted: true; status: GoalStatus }
  | { accepted: false; reason: "terminal" | "unfinished_tasks"; tasks?: readonly string[] };

export function step(
  state: Pick<State, "status" | "tokensUsed" | "tokenBudget">,
  event: Event,
): Result {
  if (event.type === "complete" && !event.userOverride && event.unfinishedTasks.length) {
    return { accepted: false, reason: "unfinished_tasks", tasks: event.unfinishedTasks };
  }
  const requested =
    event.type === "transition"
      ? event.status
      : event.type === "complete"
        ? "complete"
        : state.status === "paused" ||
            state.status === "blocked" ||
            state.status === "usage_limited"
          ? state.status
          : "active";
  // Edit selection is deliberately separate from transition admission. Existing adapters
  // select the edited status before they create the replacement execution instance.
  if (
    event.type !== "edit" &&
    (state.status === "complete" || state.status === "cleared") &&
    requested !== state.status
  ) {
    return { accepted: false, reason: "terminal" };
  }
  return {
    accepted: true,
    status:
      event.type !== "edit" &&
      requested === "active" &&
      state.tokenBudget !== undefined &&
      state.tokensUsed >= state.tokenBudget
        ? "budget_limited"
        : requested,
  };
}
