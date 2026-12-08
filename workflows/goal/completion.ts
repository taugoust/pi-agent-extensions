import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readGoalTasks } from "../../shared/goal-progress.ts";
import { step } from "../../shared/goal-lifecycle-machine.ts";
import { notifyTerminal } from "./errors.js";
import type { ActiveGoal } from "./persistence.js";
import { formatFooterStatus, STATUS_KEY, transitionGoal, type GoalRuntime } from "./runtime.js";

import { completionSummaryRejection } from "./completion-summary.ts";
export { completionSummaryRejection, MAX_COMPLETION_SUMMARY_LENGTH } from "./completion-summary.ts";

export function sameGoalCompletionState(expected: ActiveGoal, current?: ActiveGoal): boolean {
  return (
    current?.id === expected.id &&
    current.activationId === expected.activationId &&
    current.revision === expected.revision &&
    current.status === expected.status
  );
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
  const decision = step(goal, {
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
  // Paused goals already checkpointed their usage. Unrelated chat since pause is not Goal work.
  if (goal.status !== "paused") runtime.recordGoalUsage(runtime.activeGoal, ctx);
  runtime.persistGoal(runtime.activeGoal);

  ctx.ui.setStatus(
    STATUS_KEY,
    formatFooterStatus(runtime.activeGoal, runtime.continuationLimits.automaticTurns, ctx.ui.theme),
  );
  runtime.clearCompletedGoal(ctx);
  runtime.showCompletionStatus(ctx);
  notifyTerminal(ctx.ui, `Goal complete: ${goal.text}`, "info");
}
