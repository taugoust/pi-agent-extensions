import { step as stepGoalLifecycle } from "../../shared/goal-lifecycle-machine.ts";
import type { GoalWait, GoalWake } from "../../shared/goal-state.ts";

export interface Retry {
  goalId: string;
  resumeAt: number;
  retryAt?: number;
  exhausted: boolean;
}

export interface Attempt {
  goalId: string;
  resumeAt: number;
  retryAttempt: boolean;
}

export interface State {
  retry?: Retry;
  attempting?: Attempt;
}

export interface GoalPatch {
  waiting?: GoalWait | undefined;
  activeStartedAt?: number | undefined;
  updatedAt?: number;
  lastWake?: GoalWake | undefined;
}

export interface GoalFacts {
  id: string;
  activationId?: string;
  status: string;
  waiting?: GoalWait;
}

export type Event =
  | { type: "tool_admission"; goal?: GoalFacts; runOwnsGoal: boolean }
  | {
      type: "tool_stale_check";
      goal: GoalFacts;
      staleReason?: string;
      workflowOwned: boolean;
    }
  | {
      type: "enter_wait";
      goal?: GoalFacts;
      goalId: string;
      workflowOwned: boolean;
      waiting: GoalWait;
      now: number;
    }
  | {
      type: "consume_wait";
      goal?: GoalFacts;
      goalId: string;
      workflowOwned: boolean;
      preserveAttempt: boolean;
      now: number;
      wake: Omit<GoalWake, "at">;
    }
  | { type: "restore_timer"; goal?: GoalFacts; workflowOwned: boolean }
  | { type: "watch_wait"; goal?: GoalFacts; workflowOwned: boolean }
  | { type: "clear_timer"; preserveAttempt: boolean }
  | { type: "resume_after_deadline"; goal?: GoalFacts; previousGoal: GoalFacts }
  | {
      type: "restore_after_failure";
      goal?: GoalFacts;
      previousGoal: GoalFacts;
      resumeAt?: number;
      continuationGoalId?: string;
      now: number;
      previousWake?: GoalWake;
    }
  | {
      type: "wake_due";
      goal?: GoalFacts;
      workflowOwned: boolean;
      now: number;
      idle: boolean;
      hasPendingMessages: boolean;
    }
  | { type: "wake_sent" }
  | { type: "wake_failed"; now: number; retryDelay: number };

export type Rejection =
  | "no_active_goal"
  | "run_does_not_own_goal"
  | "stale_goal"
  | "goal_id_mismatch"
  | "goal_not_active"
  | "workflow_not_owned"
  | "no_waiting_goal"
  | "no_deadline"
  | "activation_mismatch"
  | "continuation_mismatch"
  | "retry_exhausted"
  | "not_due"
  | "not_idle"
  | "pending_messages"
  | "no_wake_attempt";

export type Result = (
  | { accepted: false; rejection: Rejection }
  | { accepted: true; rejection?: never }
) & {
  state: State;
  changed?: boolean;
  retryAttempt?: boolean;
  detail?: string;
  resumeAt?: number;
  watching?: boolean;
  goalPatch?: GoalPatch;
};

type PatchedResult = Result & ({ accepted: false } | { accepted: true; goalPatch: GoalPatch });

export function step(
  state: State,
  event: Extract<Event, { type: "consume_wait" | "restore_after_failure" }>,
): PatchedResult;
export function step(state: State, event: Event): Result;
export function step(state: State, event: Event): Result {
  switch (event.type) {
    case "tool_admission": {
      if (!event.goal) return reject(state, "no_active_goal");
      if (!event.runOwnsGoal) return reject(state, "run_does_not_own_goal");
      return { state, accepted: true };
    }
    case "tool_stale_check": {
      if (event.staleReason) return { ...reject(state, "stale_goal"), detail: event.staleReason };
      if (event.goal.status !== "active") return reject(state, "goal_not_active");
      if (!event.workflowOwned) return reject(state, "workflow_not_owned");
      return { state, accepted: true };
    }
    case "enter_wait": {
      const { goal } = event;
      if (!goal) return reject(state, "no_active_goal");
      if (goal.id !== event.goalId) return reject(state, "goal_id_mismatch");
      if (goal.status !== "active") return reject(state, "goal_not_active");
      if (!event.workflowOwned) return reject(state, "workflow_not_owned");
      const changed =
        goal.waiting?.reason !== event.waiting.reason ||
        goal.waiting?.resumeAt !== event.waiting.resumeAt;
      return {
        state: changed ? {} : state,
        accepted: true,
        changed,
        ...(changed
          ? {
              goalPatch: {
                waiting: event.waiting,
                activeStartedAt: undefined,
                updatedAt: event.now,
              },
            }
          : {}),
      };
    }
    case "consume_wait": {
      const { goal } = event;
      if (!goal) return reject(state, "no_active_goal");
      if (goal.id !== event.goalId) return reject(state, "goal_id_mismatch");
      if (goal.status !== "active") return reject(state, "goal_not_active");
      if (!event.workflowOwned) return reject(state, "workflow_not_owned");
      if (!goal.waiting) return reject(state, "no_waiting_goal");
      const customType = event.wake.customType?.slice(0, 128);
      return {
        state: event.preserveAttempt && state.attempting ? { attempting: state.attempting } : {},
        accepted: true,
        goalPatch: {
          waiting: undefined,
          updatedAt: event.now,
          lastWake: {
            at: event.now,
            reason: event.wake.reason,
            ...(customType ? { customType } : {}),
          },
        },
      };
    }
    case "watch_wait": {
      const { goal } = event;
      return {
        state,
        accepted: true,
        watching: Boolean(goal?.status === "active" && goal.waiting && event.workflowOwned),
      };
    }
    case "clear_timer":
      return {
        state: event.preserveAttempt && state.attempting ? { attempting: state.attempting } : {},
        accepted: true,
      };
    case "restore_timer": {
      const { goal } = event;
      if (!goal) return reject(state, "no_active_goal");
      if (!event.workflowOwned) return reject(state, "workflow_not_owned");
      if (goal.status !== "active") return reject(state, "goal_not_active");
      if (goal.waiting?.resumeAt === undefined) return reject(state, "no_deadline");
      return { state, accepted: true, resumeAt: goal.waiting.resumeAt };
    }
    case "resume_after_deadline": {
      const { goal } = event;
      if (!goal) return reject(state, "no_active_goal");
      if (
        !stepGoalLifecycle(undefined, {
          type: "same_activation",
          left: goal,
          right: event.previousGoal,
        })
      ) {
        return reject(state, "activation_mismatch");
      }
      if (goal.status !== "active") return reject(state, "goal_not_active");
      return { state, accepted: true };
    }
    case "restore_after_failure": {
      const { goal } = event;
      if (!goal) return reject(state, "no_active_goal");
      if (
        !stepGoalLifecycle(undefined, {
          type: "same_activation",
          left: goal,
          right: event.previousGoal,
        })
      ) {
        return reject(state, "activation_mismatch");
      }
      if (goal.status !== "active") return reject(state, "goal_not_active");
      if (
        event.resumeAt === undefined ||
        event.previousGoal.waiting?.resumeAt !== event.resumeAt ||
        state.attempting?.goalId !== event.previousGoal.id ||
        state.attempting?.resumeAt !== event.resumeAt
      ) {
        return reject(state, "no_deadline");
      }
      if (event.continuationGoalId !== event.previousGoal.id) {
        return reject(state, "continuation_mismatch");
      }
      return {
        state,
        accepted: true,
        retryAttempt: state.attempting.retryAttempt,
        goalPatch: {
          waiting: event.previousGoal.waiting,
          activeStartedAt: undefined,
          updatedAt: event.now,
          lastWake: event.previousWake,
        },
      };
    }
    case "wake_due": {
      const { goal } = event;
      if (
        !goal ||
        goal.status !== "active" ||
        !goal.waiting ||
        goal.waiting.resumeAt === undefined
      ) {
        return reject(state, "no_waiting_goal");
      }
      const { resumeAt } = goal.waiting;
      const retry =
        state.retry?.goalId === goal.id && state.retry.resumeAt === resumeAt
          ? state.retry
          : undefined;
      if (!event.workflowOwned) return reject(state, "workflow_not_owned");
      if (retry?.exhausted) return reject(state, "retry_exhausted");
      const wakeAt = retry?.retryAt ?? resumeAt;
      if (event.now < wakeAt) return reject(state, "not_due");
      if (!event.idle) return reject(state, "not_idle");
      if (event.hasPendingMessages) return reject(state, "pending_messages");
      const retryAttempt = retry?.retryAt !== undefined;
      const nextState: State = {
        ...state,
        attempting: { goalId: goal.id, resumeAt, retryAttempt },
      };
      delete nextState.retry;
      return { state: nextState, accepted: true, retryAttempt };
    }
    case "wake_sent":
      if (!state.attempting) return reject(state, "no_wake_attempt");
      return { state: {}, accepted: true };
    case "wake_failed": {
      const attempt = state.attempting;
      if (!attempt) return reject(state, "no_wake_attempt");
      const retry = attempt.retryAttempt
        ? { goalId: attempt.goalId, resumeAt: attempt.resumeAt, exhausted: true }
        : {
            goalId: attempt.goalId,
            resumeAt: attempt.resumeAt,
            retryAt: event.now + event.retryDelay,
            exhausted: false,
          };
      return { state: { retry }, accepted: true };
    }
  }
}

function reject(state: State, rejection: Rejection): Result {
  return { state, accepted: false, rejection };
}
