import { step as lifecycleStep } from "../../shared/goal-lifecycle-machine.ts";
import type { ActiveGoal } from "../../shared/goal-state.ts";

export type RunOrigin = "manual" | "automatic";
export type RecoveryKind = "provider_retry" | "compaction_retry";
export interface Recovery {
  goalId: string;
  activationId?: string;
  kind: RecoveryKind;
  automaticOwner: boolean;
  errorMessage?: string;
}
export interface BudgetWrapUp {
  goalId: string;
  activationId?: string;
  delivered: boolean;
}
export interface CompletedRun {
  goalId?: string | null;
  activationId?: string;
  origin?: RunOrigin;
  toolAttempted: boolean;
}
export interface State {
  activeGoal?: ActiveGoal;
  goalRecovery?: Recovery;
  budgetWrapUp?: BudgetWrapUp;
  agentRunGoalId?: string | null;
  agentRunActivationId?: string;
  agentRunOrigin?: RunOrigin;
  agentRunToolAttempted: boolean;
  guardAbortGoalId?: string;
  staleGoalToolCallsBlocked?: boolean;
}

export type Event =
  | { type: "begin"; goalId: string | null | undefined; origin: RunOrigin | undefined }
  | { type: "begin_recovery" }
  | { type: "finish" | "clear_run" }
  | { type: "manual" | "tool_attempted" }
  | { type: "automatic_for_goal"; goalId: string }
  | {
      type: "assign_recovery";
      kind: RecoveryKind;
      automaticOwner: boolean;
      errorMessage?: string;
    }
  | { type: "clear_recovery" }
  | { type: "clear_recovery_for_goal"; goalId: string }
  | { type: "clear_budget_wrap_up" }
  | {
      type: "is_compaction_retry";
      goalId: string;
      willRetry?: unknown;
      reason?: unknown;
    }
  | { type: "has_active_recovery" }
  | { type: "has_active_budget_wrap_up" }
  | { type: "active_budget_wrap_up_message"; message: unknown }
  | { type: "keep_budget_wrap_up_message"; message: unknown }
  | { type: "queue_budget_wrap_up"; goal: ActiveGoal; ownsWorkflow: boolean }
  | { type: "budget_wrap_up_delivery_failed" }
  | { type: "paused_context_guard" }
  | { type: "tool_call_budget_guard"; toolName: string }
  | { type: "tool_call_stale_guard" }
  | { type: "tool_execution_end_wrap_up" }
  | { type: "agent_start_guard"; queuedFollowUp: boolean }
  | { type: "agent_end_wrap_up" }
  | { type: "before_prompt" }
  | { type: "budget_limited_compaction_retry"; willRetry?: unknown }
  | { type: "budget_limited_goal" }
  | { type: "continuation_start_owned"; goalId?: string; workflowOwned: boolean }
  | { type: "active_goal_waiting" }
  | { type: "clear_guard_for_active_goal" }
  | { type: "owned_goal_prompt_current"; goalId: string; workflowOwned: boolean }
  | { type: "owned_goal_prompt_baseline_required"; goalId: string }
  | { type: "non_goal_follow_up_goal" }
  | { type: "block_stale_tool_calls" }
  | { type: "clear_stale_tool_call_block" }
  | { type: "active_goal_unowned"; workflowOwned: boolean };

export type Rejection =
  | "no_active_goal"
  | "recovery_not_current"
  | "recovery_not_for_goal"
  | "not_workflow_owner";

export type Result =
  | {
      accepted: false;
      state: State;
      reason: Rejection;
      action?: never;
      value?: never;
      run?: never;
    }
  | {
      accepted: true;
      state: State;
      action: string;
      reason?: never;
      value?: boolean | CompletedRun | string | null;
      run?: CompletedRun;
    };

const BUDGET_WRAP_UP_MESSAGE_TYPE = "goal-budget-wrap-up";

function accepted(
  state: State,
  action: string,
  value?: boolean | CompletedRun | string | null,
): Result {
  return { accepted: true, state, action, ...(value === undefined ? {} : { value }) };
}
function rejected(state: State, reason: Rejection): Result {
  return { accepted: false, state, reason };
}

/** Pure owner/run, recovery classification and budget-wrap-up state decisions. */
export function step(state: State, event: Event): Result {
  switch (event.type) {
    case "begin":
      return accepted(
        {
          ...state,
          agentRunGoalId: event.goalId,
          agentRunActivationId: lifecycleStep(undefined, {
            type: "run_activation",
            goalId: event.goalId,
            active: state.activeGoal,
          }),
          agentRunOrigin: event.origin,
          agentRunToolAttempted: false,
        },
        "run_begun",
      );
    case "begin_recovery": {
      if (state.agentRunGoalId !== undefined) return rejected(state, "recovery_not_current");
      const goal = state.activeGoal;
      const recovery = state.goalRecovery;
      if (!goal) return rejected(state, "no_active_goal");
      if (
        !recovery ||
        recovery.goalId !== goal.id ||
        recovery.activationId !== (goal.activationId ?? goal.id)
      )
        return rejected(state, "recovery_not_for_goal");
      const begun = step(state, {
        type: "begin",
        goalId: recovery.goalId,
        origin: recovery.automaticOwner ? "automatic" : "manual",
      });
      return begun;
    }
    case "finish": {
      const run: CompletedRun = {
        goalId: state.agentRunGoalId,
        activationId: state.agentRunActivationId,
        origin: state.agentRunOrigin,
        toolAttempted: state.agentRunToolAttempted,
      };
      return {
        accepted: true,
        state: {
          ...state,
          agentRunGoalId: undefined,
          agentRunActivationId: undefined,
          agentRunOrigin: undefined,
          agentRunToolAttempted: false,
        },
        action: "run_finished",
        value: run,
        run,
      };
    }
    case "clear_run":
      return accepted(
        {
          ...state,
          agentRunGoalId: undefined,
          agentRunActivationId: undefined,
          agentRunOrigin: undefined,
          agentRunToolAttempted: false,
        },
        "run_cleared",
      );
    case "manual":
      return accepted(
        {
          ...state,
          ...(state.agentRunGoalId !== undefined ? { agentRunOrigin: "manual" as const } : {}),
        },
        "run_reclassified",
      );
    case "tool_attempted":
      return accepted(
        {
          ...state,
          ...(state.agentRunGoalId !== undefined ? { agentRunToolAttempted: true } : {}),
        },
        "tool_attempt_recorded",
      );
    case "automatic_for_goal":
      return accepted(
        state,
        "automatic_for_goal",
        state.agentRunGoalId === event.goalId && state.agentRunOrigin === "automatic",
      );
    case "assign_recovery": {
      const goal = state.activeGoal;
      if (!goal || goal.status !== "active") return rejected(state, "no_active_goal");
      const recovery: Recovery = {
        goalId: goal.id,
        activationId: goal.activationId ?? goal.id,
        kind: event.kind,
        automaticOwner: event.automaticOwner,
        errorMessage: event.errorMessage,
      };
      return accepted({ ...state, goalRecovery: recovery }, "recovery_assigned");
    }
    case "clear_recovery":
      return accepted({ ...state, goalRecovery: undefined }, "recovery_cleared");
    case "clear_recovery_for_goal":
      return accepted(
        {
          ...state,
          ...(state.goalRecovery?.goalId === event.goalId ? { goalRecovery: undefined } : {}),
        },
        "recovery_cleared_for_goal",
      );
    case "clear_budget_wrap_up":
      return accepted({ ...state, budgetWrapUp: undefined }, "budget_wrap_up_cleared");
    case "is_compaction_retry": {
      const isRetry =
        event.willRetry === true ||
        (state.goalRecovery?.goalId === event.goalId &&
          state.goalRecovery.kind === "compaction_retry" &&
          (event.reason === undefined || event.reason === "overflow"));
      return accepted(state, "compaction_retry_classified", isRetry);
    }
    case "has_active_recovery": {
      const active = state.activeGoal;
      return accepted(
        state,
        "active_recovery_checked",
        Boolean(
          active &&
          state.goalRecovery?.goalId === active.id &&
          state.goalRecovery.activationId === (active.activationId ?? active.id),
        ),
      );
    }
    case "has_active_budget_wrap_up": {
      const goal = state.activeGoal;
      const wrapUp = state.budgetWrapUp;
      return accepted(
        state,
        "budget_wrap_up_checked",
        Boolean(
          goal?.status === "budget_limited" &&
          wrapUp?.goalId === goal.id &&
          wrapUp.activationId === (goal.activationId ?? goal.id) &&
          wrapUp.delivered,
        ),
      );
    }
    case "active_budget_wrap_up_message":
      return accepted(
        state,
        "budget_wrap_up_message_checked",
        isActiveBudgetWrapUpMessage(state, event.message),
      );
    case "keep_budget_wrap_up_message": {
      if (!isObject(event.message)) return accepted(state, "budget_wrap_up_message_kept", true);
      if (
        event.message.role !== "custom" ||
        event.message.customType !== BUDGET_WRAP_UP_MESSAGE_TYPE
      )
        return accepted(state, "budget_wrap_up_message_kept", true);
      return accepted(
        state,
        "budget_wrap_up_message_kept",
        isActiveBudgetWrapUpMessage(state, event.message),
      );
    }
    case "queue_budget_wrap_up": {
      if (!event.ownsWorkflow) return rejected(state, "not_workflow_owner");
      const activationId = event.goal.activationId ?? event.goal.id;
      const existing = state.budgetWrapUp;
      if (
        existing?.goalId === event.goal.id &&
        existing.activationId === activationId &&
        existing.delivered
      )
        return accepted(state, "already_delivered");
      return accepted(
        {
          ...state,
          budgetWrapUp: { goalId: event.goal.id, activationId, delivered: true },
        },
        "deliver_budget_wrap_up",
      );
    }
    case "budget_wrap_up_delivery_failed": {
      const wrapUp = state.budgetWrapUp;
      return accepted(
        {
          ...state,
          ...(wrapUp ? { budgetWrapUp: { ...wrapUp, delivered: false } } : {}),
        },
        "delivery_failed",
      );
    }
    case "paused_context_guard":
      return accepted(
        state,
        "paused_context_guard_checked",
        state.activeGoal?.status === "paused" && state.guardAbortGoalId === state.activeGoal.id,
      );
    case "tool_call_budget_guard":
      return accepted(
        state,
        "tool_call_budget_guard_checked",
        state.activeGoal?.status === "budget_limited" &&
          state.budgetWrapUp?.goalId === state.activeGoal.id &&
          event.toolName !== "goal_complete",
      );
    case "tool_call_stale_guard": {
      const blocks = new Set(["paused", "blocked", "usage_limited", "budget_limited"]);
      if (!state.staleGoalToolCallsBlocked)
        return accepted(state, "stale_tool_guard_checked", false);
      if (state.activeGoal && blocks.has(state.activeGoal.status))
        return accepted(state, "stale_tool_guard_checked", true);
      return accepted(
        { ...state, staleGoalToolCallsBlocked: false },
        "stale_tool_guard_cleared",
        false,
      );
    }
    case "tool_execution_end_wrap_up":
      return accepted(
        state,
        "tool_execution_wrap_up_checked",
        state.activeGoal?.status === "budget_limited" &&
          state.budgetWrapUp?.goalId === state.activeGoal.id &&
          !state.budgetWrapUp.delivered,
      );
    case "agent_end_wrap_up":
      return accepted(
        state,
        "agent_end_wrap_up_checked",
        state.activeGoal?.status === "budget_limited" &&
          state.budgetWrapUp?.goalId === state.activeGoal.id,
      );
    case "agent_start_guard": {
      const guarded =
        state.activeGoal?.status === "paused" && state.guardAbortGoalId === state.activeGoal.id;
      if (!guarded || !event.queuedFollowUp)
        return accepted(state, "agent_start_guard_checked", guarded);
      return accepted(
        { ...state, guardAbortGoalId: undefined, staleGoalToolCallsBlocked: false },
        "agent_start_guard_released",
        true,
      );
    }
    case "before_prompt":
      return accepted(
        {
          ...state,
          guardAbortGoalId: undefined,
          agentRunGoalId: undefined,
          agentRunActivationId: undefined,
          agentRunOrigin: undefined,
          agentRunToolAttempted: false,
        },
        "prompt_boundary_prepared",
      );
    case "budget_limited_compaction_retry":
      return accepted(
        state,
        "budget_limited_compaction_retry_checked",
        state.activeGoal?.status === "budget_limited" && event.willRetry === true,
      );
    case "budget_limited_goal":
      return accepted(
        state,
        "budget_limited_goal_checked",
        state.activeGoal?.status === "budget_limited",
      );
    case "continuation_start_owned":
      return accepted(
        state,
        "continuation_start_owned_checked",
        Boolean(event.goalId && state.activeGoal?.id === event.goalId && event.workflowOwned),
      );
    case "active_goal_waiting":
      return accepted(state, "active_goal_waiting_checked", Boolean(state.activeGoal?.waiting));
    case "clear_guard_for_active_goal": {
      const clear = state.guardAbortGoalId === state.activeGoal?.id;
      return accepted(
        clear ? { ...state, guardAbortGoalId: undefined } : state,
        "active_goal_guard_clear_checked",
        clear,
      );
    }
    case "owned_goal_prompt_current":
      return accepted(
        state,
        "owned_goal_prompt_current_checked",
        state.activeGoal?.id === event.goalId && event.workflowOwned,
      );
    case "owned_goal_prompt_baseline_required":
      return accepted(
        state,
        "owned_goal_prompt_baseline_checked",
        state.agentRunGoalId !== undefined && state.agentRunGoalId !== event.goalId,
      );
    case "non_goal_follow_up_goal":
      return accepted(
        state,
        "non_goal_follow_up_goal_selected",
        state.activeGoal?.status === "active" ? state.activeGoal.id : null,
      );
    case "block_stale_tool_calls":
      return accepted({ ...state, staleGoalToolCallsBlocked: true }, "stale_tool_calls_blocked");
    case "clear_stale_tool_call_block":
      return accepted({ ...state, staleGoalToolCallsBlocked: false }, "stale_tool_calls_unblocked");
    case "active_goal_unowned":
      return accepted(
        state,
        "active_goal_ownership_checked",
        state.activeGoal?.status === "active" && !event.workflowOwned,
      );
  }
}

function isActiveBudgetWrapUpMessage(state: State, message: unknown) {
  if (!isObject(message)) return false;
  const goal = state.activeGoal;
  const wrapUp = state.budgetWrapUp;
  const details = message.details;
  return Boolean(
    message.role === "custom" &&
    message.customType === BUDGET_WRAP_UP_MESSAGE_TYPE &&
    typeof details?.goalId === "string" &&
    details.goalId === wrapUp?.goalId &&
    details.goalId === goal?.id &&
    details.activationId === wrapUp?.activationId &&
    details.activationId === (goal?.activationId ?? goal?.id),
  );
}

function isObject(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null;
}
