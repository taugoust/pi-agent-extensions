import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readGoalTasks } from "../../shared/goal-progress.ts";
import { step as lifecycleStep } from "../../shared/goal-lifecycle-machine.ts";
import type {
  CompletionQueryEvent,
  CompletionQueryResultFor,
} from "../../shared/goal-completion-policy.ts";
import { notifyTerminal } from "./errors.js";
import type { ActiveGoal } from "../../shared/goal-state.ts";
import { formatFooterStatus, STATUS_KEY, transitionGoal, type GoalRuntime } from "./runtime.js";

import { completionSummaryRejection } from "./completion-summary.ts";
export { completionSummaryRejection, MAX_COMPLETION_SUMMARY_LENGTH } from "./completion-summary.ts";

function completionQuery<E extends CompletionQueryEvent>(event: E): CompletionQueryResultFor<E> {
  return lifecycleStep(undefined, {
    type: "completion_query",
    event,
  }) as CompletionQueryResultFor<E>;
}

export function sameGoalCompletionState(expected: ActiveGoal, current?: ActiveGoal): boolean {
  const result = completionQuery({ type: "same_goal_completion_state", expected, current });
  return result.type === "completion_state_result" && result.matches;
}

/** Callers must authorize the lifecycle transition before invoking shared verification/cleanup. */
export function completeVerifiedGoal(
  runtime: GoalRuntime,
  ctx: ExtensionContext,
  goal: ActiveGoal,
  summary: string,
  userOverride = false,
) {
  const rejection = completionSummaryRejection(summary);
  if (rejection) throw new Error(`Goal completion rejected: ${rejection}.`);
  // The user's override from the Work tab completes the goal with tasks still open.
  const unfinished = userOverride
    ? []
    : readGoalTasks(ctx, goal).filter((step) => step.status !== "completed");
  const decision = lifecycleStep(goal, {
    type: "complete",
    unfinishedTasks: unfinished.map((task) => task.text),
    userOverride,
  });
  if (!decision.accepted && decision.reason === "unfinished_tasks")
    throw new Error(
      `Goal completion rejected: ${unfinished.length} required tasks remain unfinished: ` +
        `${unfinished.map((step) => step.text).join(". ")}`,
    );

  runtime.clearGoalWaitTimer();
  runtime.activeGoal = transitionGoal(goal, "complete");
  runtime.setCompletionSummary(runtime.activeGoal.id, summary);
  const effects = completionQuery({ type: "completion_effects", status: goal.status });
  if (effects.type === "completion_effects_result" && effects.recordUsage)
    runtime.recordGoalUsage(runtime.activeGoal, ctx);
  runtime.persistGoal(runtime.activeGoal);

  ctx.ui.setStatus(
    STATUS_KEY,
    formatFooterStatus(runtime.activeGoal, runtime.continuationLimits.automaticTurns, ctx.ui.theme),
  );
  runtime.clearCompletedGoal(ctx);
  runtime.showCompletionStatus(ctx);
  notifyTerminal(ctx.ui, `Goal complete: ${goal.text}`, "info");
}
