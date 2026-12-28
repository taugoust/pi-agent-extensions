import { createHash } from "node:crypto";
import type { ActiveGoal, SafetyPauseCause } from "../../shared/goal-state.ts";
import type { GoalContinuationLimits } from "../../shared/delegated-goal-policy.ts";
import type { Recovery } from "./goal-run-machine.ts";
export type { Recovery } from "./goal-run-machine.ts";

export type State = ActiveGoal | undefined;

export type Event =
  | { type: "increment_iteration"; now: number }
  | {
      type: "edit_limits";
      tokenBudget: number | null;
      continuationLimits: Partial<GoalContinuationLimits>;
    }
  | { type: "queue_safety_reset" }
  | { type: "reset_safety_epoch" | "restore_safety_epoch" }
  | {
      type: "tool_free_repeat";
      current: Pick<ActiveGoal, "toolFreeRepeatCount" | "lastToolFreeOutputFingerprint">;
      messages: readonly unknown[];
      toolAttempted: boolean;
    }
  | {
      type: "automatic_turn";
      automatic: boolean;
      aborted: boolean;
      terminalError: boolean;
      limit: number | null;
    }
  | {
      type: "automatic_progress";
      goalId: string;
      messages: readonly unknown[];
      toolAttempted: boolean;
      limit: number | null;
    }
  | {
      type: "limit";
      kind: "token_budget" | "automatic_turns" | "no_progress";
      limit: number | null;
      pendingBoundary?: boolean;
      abortTurn?: boolean;
    }
  | { type: "limit_boundary"; pendingGoalId?: string }
  | { type: "safety_pause" }
  | {
      type: "finalize_recovery";
      recovery?: Recovery;
      goal?: State;
      ownsWorkflow: boolean;
    };

export type Rejection =
  | "inactive_goal"
  | "not_automatic"
  | "aborted_turn"
  | "stale_goal"
  | "limit_disabled"
  | "limit_not_reached"
  | "pending_boundary"
  | "no_recovery"
  | "stale_recovery"
  | "no_safety_reset";

export type Result =
  | {
      accepted: false;
      reason: Rejection;
      state: State;
      action?: never;
      cause?: never;
      recovery?: never;
      repeatState?: never;
      pendingGoalId?: never;
    }
  | {
      accepted: true;
      state: State;
      action: string;
      reason?: never;
      cause?: SafetyPauseCause;
      recovery?: Recovery;
      repeatState?: ReturnType<typeof nextToolFreeRepeatState>;
      pendingGoalId?: string;
    };

function accepted(state: State, action: string, cause?: SafetyPauseCause): Result {
  return { accepted: true, state, action, ...(cause ? { cause } : {}) };
}
function rejected(state: State, reason: Rejection): Result {
  return { accepted: false, state, reason };
}

/** Pure safety, progress, limit and settled-recovery decisions for the Goal runtime shell. */
export function step(state: State, event: Event): Result {
  switch (event.type) {
    case "edit_limits":
      if (!state) return rejected(state, "inactive_goal");
      return {
        accepted: true,
        action: "limits_edited",
        pendingGoalId: state.id,
        state: {
          ...state,
          tokenBudget: event.tokenBudget ?? undefined,
          tokenBudgetExplicit: event.tokenBudget !== null,
          continuationLimits: structuredClone(event.continuationLimits),
        },
      };
    case "increment_iteration":
      if (!state) return rejected(state, "inactive_goal");
      return accepted(
        { ...state, iteration: state.iteration + 1, updatedAt: event.now },
        "iteration_incremented",
      );
    case "queue_safety_reset":
      if (!state || state.status !== "active") return rejected(state, "inactive_goal");
      return accepted({ ...state, safetyResetPending: true }, "safety_reset_queued");
    case "restore_safety_epoch":
      if (!state) return rejected(state, "inactive_goal");
      if (!state.safetyResetPending) return rejected(state, "no_safety_reset");
      return step(state, { type: "reset_safety_epoch" });
    case "reset_safety_epoch":
      if (!state) return rejected(state, "inactive_goal");
      return accepted(
        {
          ...state,
          automaticModelTurns: 0,
          toolFreeRepeatCount: 0,
          lastToolFreeOutputFingerprint: undefined,
          safetyPauseCause: undefined,
          safetyResetPending: undefined,
        },
        "safety_epoch_reset",
      );
    case "tool_free_repeat":
      return {
        accepted: true,
        state,
        action: "repeat_counted",
        repeatState: nextToolFreeRepeatState(event.current, event.messages, event.toolAttempted),
      };
    case "automatic_turn": {
      if (!state || state.status !== "active") return rejected(state, "inactive_goal");
      if (!event.automatic) return rejected(state, "not_automatic");
      if (event.aborted) return rejected(state, "aborted_turn");
      const nextState = {
        ...state,
        automaticModelTurns: Math.min(Number.MAX_SAFE_INTEGER, state.automaticModelTurns + 1),
      };
      if (event.terminalError) return accepted(nextState, "recorded_terminal_error");
      const limitReached = event.limit !== null && nextState.automaticModelTurns >= event.limit;
      return accepted(
        nextState,
        limitReached ? "limit_reached" : "turn_recorded",
        limitReached ? "continuation_limit" : undefined,
      );
    }
    case "automatic_progress": {
      if (!state || state.status !== "active") return rejected(state, "inactive_goal");
      if (state.id !== event.goalId) return rejected(state, "stale_goal");
      const progress = nextToolFreeRepeatState(state, event.messages, event.toolAttempted);
      const nextState = {
        ...state,
        ...progress,
        lastToolFreeOutputFingerprint: progress.lastToolFreeOutputFingerprint,
      };
      const limitReached = event.limit !== null && progress.toolFreeRepeatCount >= event.limit;
      return accepted(
        nextState,
        limitReached ? "limit_reached" : "progress_recorded",
        limitReached ? "no_progress" : undefined,
      );
    }
    case "limit_boundary":
      if (!state) return rejected(state, "inactive_goal");
      if (event.pendingGoalId !== state.id) return rejected(state, "pending_boundary");
      return accepted(state, "boundary_admitted");
    case "safety_pause":
      if (!state || state.status !== "active") return rejected(state, "inactive_goal");
      return accepted(state, "safety_pause_admitted");
    case "limit": {
      if (!state || state.status !== "active") return rejected(state, "inactive_goal");
      if (event.kind === "token_budget" && event.pendingBoundary)
        return rejected(state, "pending_boundary");
      if (event.kind !== "token_budget" && event.limit === null)
        return rejected(state, "limit_disabled");
      const reached =
        event.kind === "token_budget"
          ? state.tokenBudget !== undefined && state.tokensUsed >= state.tokenBudget
          : event.kind === "automatic_turns"
            ? state.automaticModelTurns >= event.limit!
            : state.toolFreeRepeatCount >= event.limit!;
      if (!reached) return rejected(state, "limit_not_reached");
      const cause =
        event.kind === "automatic_turns"
          ? "continuation_limit"
          : event.kind === "no_progress"
            ? "no_progress"
            : undefined;
      return { accepted: true, state, action: event.kind, ...(cause ? { cause } : {}) };
    }
    case "finalize_recovery": {
      if (!event.recovery) return rejected(state, "no_recovery");
      const recovery = event.recovery;
      const goal = event.goal;
      if (
        !goal ||
        goal.id !== recovery.goalId ||
        goal.status !== "active" ||
        (goal.activationId ?? goal.id) !== recovery.activationId ||
        !event.ownsWorkflow
      )
        return rejected(state, "stale_recovery");
      if (recovery.kind === "provider_retry") return accepted(state, "provider_wait");
      return accepted(state, "retry_exhausted");
    }
  }
}

export function nextToolFreeRepeatState(
  current: Pick<ActiveGoal, "toolFreeRepeatCount" | "lastToolFreeOutputFingerprint">,
  messages: readonly unknown[],
  toolAttempted: boolean,
) {
  if (toolAttempted) {
    return { toolFreeRepeatCount: 0, lastToolFreeOutputFingerprint: undefined };
  }
  const fingerprint = fingerprintVisibleAssistantOutput(messages);
  return {
    toolFreeRepeatCount:
      fingerprint === current.lastToolFreeOutputFingerprint
        ? Math.min(Number.MAX_SAFE_INTEGER, current.toolFreeRepeatCount + 1)
        : 1,
    lastToolFreeOutputFingerprint: fingerprint,
  };
}

export function fingerprintVisibleAssistantOutput(messages: readonly unknown[]) {
  return createHash("sha256")
    .update(normalizeVisibleAssistantOutput(messages), "utf8")
    .digest("hex");
}

export function normalizeVisibleAssistantOutput(messages: readonly unknown[]) {
  const text: string[] = [];
  for (const message of messages) {
    if (!isRecord(message) || message.role !== "assistant" || !Array.isArray(message.content)) {
      continue;
    }
    for (const block of message.content) {
      if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
      text.push(block.text);
    }
  }
  const normalized = text
    .join("\n")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .trim();
  return normalized === "" || /^[\p{P}\s]+$/u.test(normalized) ? "" : normalized;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
