import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ActiveGoal } from "./goal-state.ts";
import {
  cloneProgressSteps,
  readScopedProgress,
  type ProgressMutation,
  type ProgressStep,
} from "../progress/progress-state.js";

import { goalSessionBranch } from "./goal-session-state.ts";

export const GOAL_PROGRESS_EVENT = "pi:goal-progress";
export const GOAL_MUTATION_EVENT = "pi:goal-mutation";
type Context = Pick<ExtensionContext, "sessionManager">;
type Goal = Pick<ActiveGoal, "id" | "progressId"> & Partial<Pick<ActiveGoal, "tasks">>;
export interface ProgressMutationResult {
  steps: ProgressStep[];
  goalId: string;
  revision: number;
  activationId: string;
  status: string;
}
export interface GoalMutationRequest {
  ctx: Context;
  mutation:
    | ProgressMutation
    | {
        action: "replace_tasks";
        goal_id: string;
        steps: readonly ProgressStep[];
        initialize: boolean;
      };
  initialTokenBudget?: number;
  result?: ProgressMutationResult;
  error?: unknown;
}

export function readGoalTasks(ctx: Context, goal: Goal): ProgressStep[] {
  return goal.tasks !== undefined
    ? cloneProgressSteps(goal.tasks)
    : readScopedProgress(goalSessionBranch(ctx.sessionManager), goal.progressId ?? goal.id);
}

/** Synchronous request to the session-owned workflow service; never a second store. */
export function mutateProgress(
  pi: ExtensionAPI,
  ctx: Context,
  mutation: ProgressMutation,
  initialTokenBudget?: number,
): ProgressMutationResult {
  return requestMutation(pi, { ctx, mutation, initialTokenBudget });
}

function requestMutation(pi: ExtensionAPI, request: GoalMutationRequest): ProgressMutationResult {
  pi.events.emit(GOAL_MUTATION_EVENT, request);
  if (request.error) throw request.error;
  if (!request.result)
    throw new Error(
      "Goal mutation service unavailable. Standalone checklist writes are not supported",
    );
  return request.result;
}

/**
 * Trusted UI/parent controls only. Model writes must use mutateProgress with a revision and
 * request ID.
 */
export function writeProgress(
  pi: ExtensionAPI,
  ctx: Context,
  steps: readonly ProgressStep[],
  goalId?: string | null,
  initialize = false,
  _notify = true,
) {
  if (!goalId)
    throw new Error(
      "An explicit goal ID is required. Standalone historical checklists are read-only",
    );
  return requestMutation(pi, {
    ctx,
    mutation: { action: "replace_tasks", goal_id: goalId, steps, initialize },
  });
}

export function addGoalTask(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  goal: ActiveGoal,
  expectedGoalId: string,
  text: string,
) {
  if (goal.id !== expectedGoalId || goal.status === "complete")
    throw new Error("There is no current goal to add a task to");
  const steps = readGoalTasks(ctx, goal);
  const normalized = text.trim();
  if (steps.some((step) => step.text === normalized))
    throw new Error("That task is already in this goal");
  const result = writeProgress(
    pi,
    ctx,
    [...steps, { text: normalized, status: "pending" }],
    expectedGoalId,
  );
  if (goal.status === "active")
    pi.sendMessage(
      {
        customType: "goal-task-added",
        content: `Heads up. A task has been added to your goal.\n- ${normalized}`,
        display: true,
      },
      { deliverAs: "followUp", triggerTurn: true },
    );
  return result;
}
