import type { TaskOutcome } from "./outcome.ts";

/** Undefined is a retained legacy budget, not permission to replenish one. */
export type ContinuationBudget = { used: boolean; inhibited: boolean } | undefined;
export type ContinuationBudgetEvent =
  | { type: "prompt"; initial: boolean }
  | { type: "deliberate_input" | "cancellation" | "reload" }
  | {
      type: "continue";
      runnable: boolean;
      outcome: Pick<TaskOutcome, "state" | "continuation"> | undefined;
    };
export type ContinuationBudgetResult =
  | { accepted: true; state: ContinuationBudget }
  | {
      accepted: false;
      state: ContinuationBudget;
      reason: "unavailable" | "consumed" | "inhibited" | "not_routine";
    };

export function stepContinuationBudget(
  state: ContinuationBudget,
  event: ContinuationBudgetEvent,
): ContinuationBudgetResult {
  switch (event.type) {
    case "reload":
      return { accepted: true, state };
    case "prompt":
      if (event.initial && state === undefined)
        return { accepted: true, state: { used: false, inhibited: false } };
      return { accepted: true, state: { used: state?.used ?? false, inhibited: true } };
    case "deliberate_input":
    case "cancellation":
      return { accepted: true, state: { used: state?.used ?? false, inhibited: true } };
    case "continue":
      if (!event.runnable) return { accepted: false, state, reason: "unavailable" };
      if (state?.used) return { accepted: false, state, reason: "consumed" };
      if (state?.inhibited) return { accepted: false, state, reason: "inhibited" };
      if (event.outcome?.state !== "partial" || event.outcome.continuation !== "routine")
        return { accepted: false, state, reason: "not_routine" };
      return { accepted: true, state: { used: true, inhibited: false } };
  }
}
