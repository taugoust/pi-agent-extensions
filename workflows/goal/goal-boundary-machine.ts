import { extractGoalPromptMarker, extractContinuationMarker } from "./markers.ts";
import { GOAL_CONTINUATION_MESSAGE_TYPE, GOAL_PROMPT_MESSAGE_TYPE } from "./prompt-machine.ts";
import { step as runStep, type State, type RunOrigin } from "./goal-run-machine.ts";
export type { State } from "./goal-run-machine.ts";

export type Event =
  | { type: "message"; messageType: unknown; message: unknown; prompt: string }
  | {
      type: "ownership";
      customContinuation: boolean;
      continuationGoalId?: string;
      ownedGoalId?: string;
      ownedBoundary: boolean;
      prompt: string;
      workflowOwned: boolean;
    }
  | { type: "manual_queue"; ownedGoalId?: string; ownedBoundary: boolean }
  | { type: "queued_input"; behavior?: "steer" | "followUp"; resetSafetyEpoch?: boolean }
  | {
      type: "manual_boundary";
      ownedGoalId?: string;
      ownedBoundary: boolean;
      prompt: string;
      activeRecovery: boolean;
      queuedBehavior?: "steer" | "followUp";
    }
  | {
      type: "run";
      workflowOwned: boolean;
      continuationGoalId?: string;
      ownedGoalId?: string;
      activeWrapUp: boolean;
      activeRecovery: boolean;
      goalPromptGoalId?: string;
      resetSafetyEpoch: boolean;
      toolsAvailable: boolean;
    };
export interface Plan {
  action:
    | "skip"
    | "prompt"
    | "continue"
    | "abort_cancelled"
    | "abort_unknown"
    | "manual_queue"
    | "queued_input"
    | "manual_boundary"
    | "lost_workflow"
    | "budget_wrapup"
    | "foreign_owned"
    | "inactive"
    | "active";
  prompt?: string;
  customContinuation?: boolean;
  consumeManual?: boolean;
  beginFollowUp?: boolean;
  allowDeliveryFallback?: boolean;
  activeWrapUp?: boolean;
  activeRecovery?: boolean;
  clearStale?: boolean;
  wakeUserInput?: boolean;
  collide?: boolean;
  origin?: RunOrigin;
  goalId?: string;
  pauseUnavailable?: boolean;
  abortUnavailable?: boolean;
  resetSafetyEpoch?: boolean;
}
export interface Result {
  state: State;
  plan: Plan;
}
const marked = (prompt: string) =>
  Boolean(extractGoalPromptMarker(prompt) || extractContinuationMarker(prompt));
function query(state: State, type: "has_active_recovery" | "has_active_budget_wrap_up") {
  const result = runStep(state, { type });
  return result.accepted && result.value === true;
}
/** Prompt hooks observe facts between effects. Each phase decides only from those facts. */
export function step(state: State, event: Event): Result {
  const done = (plan: Plan): Result => ({ state, plan });
  const goal = state.activeGoal;
  switch (event.type) {
    case "message": {
      const message = event.message;
      const customType =
        event.messageType === "custom" && message !== null && typeof message === "object"
          ? Reflect.get(message, "customType")
          : undefined;
      const custom =
        customType === GOAL_CONTINUATION_MESSAGE_TYPE || customType === GOAL_PROMPT_MESSAGE_TYPE;
      if (event.messageType === "custom" && !custom) return done({ action: "skip" });
      const content = custom ? Reflect.get(message as object, "content") : undefined;
      return done({
        action: "prompt",
        customContinuation: customType === GOAL_CONTINUATION_MESSAGE_TYPE,
        prompt: custom ? (typeof content === "string" ? content : "") : event.prompt,
      });
    }
    case "ownership":
      if (
        event.customContinuation &&
        (!event.continuationGoalId || goal?.id !== event.continuationGoalId || !event.workflowOwned)
      )
        return done({ action: "abort_cancelled" });
      if (!event.ownedGoalId && !event.ownedBoundary && marked(event.prompt))
        return done({ action: "abort_unknown" });
      return done({ action: "continue" });
    case "manual_queue": {
      const activeWrapUp = query(state, "has_active_budget_wrap_up");
      const activeRecovery = query(state, "has_active_recovery");
      return done({
        action: "manual_queue",
        activeWrapUp,
        activeRecovery,
        consumeManual: !activeWrapUp,
        allowDeliveryFallback:
          !activeRecovery && event.ownedGoalId === undefined && !event.ownedBoundary,
      });
    }
    case "queued_input":
      return done({
        action: "queued_input",
        beginFollowUp: event.behavior === "followUp",
        resetSafetyEpoch: event.resetSafetyEpoch === true,
      });
    case "manual_boundary": {
      const fresh =
        !event.ownedGoalId &&
        !event.ownedBoundary &&
        !marked(event.prompt) &&
        !event.activeRecovery &&
        !state.budgetWrapUp &&
        event.queuedBehavior !== "steer";
      return done({
        action: "manual_boundary",
        clearStale: fresh,
        wakeUserInput: fresh && Boolean(goal?.waiting),
        collide: !event.ownedGoalId && !event.ownedBoundary,
      });
    }
    case "run": {
      if (goal?.status === "active" && !event.workflowOwned)
        return done({ action: "lost_workflow" });
      const origin: RunOrigin =
        event.continuationGoalId || (event.activeRecovery && state.goalRecovery?.automaticOwner)
          ? "automatic"
          : "manual";
      if (event.activeWrapUp && goal)
        return done({ action: "budget_wrapup", goalId: goal.id, origin: "manual" });
      if (event.ownedGoalId && event.ownedGoalId !== goal?.id)
        return done({
          action: "foreign_owned",
          goalId: event.ownedGoalId,
          origin,
          pauseUnavailable: goal?.status === "active" && !event.toolsAvailable,
          abortUnavailable: false,
        });
      if (goal?.status !== "active" || !event.workflowOwned) return done({ action: "inactive" });
      return done({
        action: "active",
        goalId: goal.id,
        origin,
        pauseUnavailable: !event.toolsAvailable,
        abortUnavailable: event.ownedGoalId !== undefined,
        resetSafetyEpoch: event.resetSafetyEpoch && event.goalPromptGoalId === goal.id,
      });
    }
  }
}
