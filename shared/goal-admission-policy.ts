import type { GoalRecord, GoalStatus } from "./goal-state.ts";
import { MAX_GOAL_OBJECTIVE_LENGTH } from "./goal-text-limits.ts";

export type GoalAdmissionEvent =
  | { type: "command.objective"; objective: string }
  | { type: "command.request"; current: boolean }
  | { type: "command.confirmation"; confirmed: boolean }
  | { type: "command.start-plan"; existingStatus?: GoalStatus }
  | { type: "command.pause"; status?: GoalStatus }
  | { type: "command.status"; status: GoalStatus }
  | { type: "command.prerequisite"; stage: "tools" | "workflow"; available: boolean }
  | { type: "command.clear"; status?: GoalStatus }
  | {
      type: "command.start-rollback";
      current?: { id: string; activationId?: string };
      started: { id: string; activationId?: string };
      sent: boolean;
      currentStatus?: GoalStatus;
      existingStatus?: GoalStatus;
      existingWaiting: boolean;
    }
  | { type: "mutation.request-owner"; requestSession: unknown; activeSession: unknown }
  | { type: "mutation.busy"; busy: boolean }
  | {
      type: "mutation.replace-tasks";
      currentGoalId?: string;
      requestedGoalId: string;
      currentStatus?: GoalStatus;
    }
  | { type: "mutation.create-effects"; status: GoalStatus }
  | {
      type: "command.start";
      objective: string;
      existingStatus?: GoalStatus;
      confirmation: "not-needed" | "accepted" | "declined";
      requestCurrent: boolean;
      activationCurrent: boolean;
      workflowAvailable: boolean;
      toolsAvailable: boolean;
    }
  | {
      type: "command.resume";
      status: GoalStatus;
      waiting: boolean;
      tokensUsed: number;
      tokenBudget?: number;
      workflowAvailable: boolean;
      toolsAvailable: boolean;
    }
  | {
      type: "command.edit";
      objective: string;
      currentGoalExists: boolean;
      currentStatus?: GoalStatus;
      effectiveTokenBudget?: number;
      tokensUsed: number;
      workflowAvailable: boolean;
      toolsAvailable: boolean;
    }
  | {
      type: "mutation.create-admission";
      child: boolean;
      automaticRun: boolean;
      existingGoal: boolean;
    }
  | { type: "mutation.create-status"; start?: boolean }
  | {
      type: "mutation.create-prerequisite";
      stage: "model" | "pending" | "tools";
      available: boolean;
    }
  | {
      type: "mutation.budget";
      action: "create" | "update";
      budgetProvided: boolean;
      budget?: number;
    }
  | {
      type: "mutation.create";
      child: boolean;
      automaticRun: boolean;
      existingGoal: boolean;
      status: "active" | "paused";
      modelAvailable: boolean;
      pendingMessages: boolean;
      toolsAvailable: boolean;
      workflowAvailable: boolean;
    }
  | {
      type: "mutation.update";
      currentGoalExists: boolean;
      currentStatus?: GoalStatus;
      goal?: {
        id: string;
        activationId?: string;
        revision?: number;
        text: string;
        status: GoalStatus;
      };
      seen?: { id: string; activationId: string; revision: number };
      child: boolean;
      removeTaskIds: readonly string[];
    };

export type GoalAdmissionRejection =
  | "request-stale"
  | "objective-invalid"
  | "confirmation-declined"
  | "goal-changed"
  | "workflow-busy"
  | "tools-unavailable"
  | "goal-not-resumable"
  | "token-budget-reached"
  | "no-current-goal"
  | "budget-still-reached"
  | "child-create-forbidden"
  | "automatic-create-forbidden"
  | "goal-already-exists"
  | "model-required"
  | "pending-messages"
  | "stale-goal"
  | "child-removal-forbidden"
  | "invalid-initial-token-budget"
  | "goal-not-active"
  | "request-session-mismatch";

export type GoalAdmissionDecision =
  | {
      accepted: true;
      status?: GoalStatus;
      action?:
        | "resume-waiting"
        | "resume-stopped"
        | "pause"
        | "clear-active"
        | "clear-none"
        | "rollback-none"
        | "restore-waiting"
        | "restore-active"
        | "restore-stopped"
        | "clear-created";
      confirmationNeeded?: boolean;
      existingGoal?: boolean;
      startAgentRun?: boolean;
      needsModel?: boolean;
      needsPendingProbe?: boolean;
      needsTools?: boolean;
      isActive?: boolean;
      blocksStaleCalls?: boolean;
      shouldRollback?: boolean;
    }
  | { accepted: false; reason: GoalAdmissionRejection; detail?: string };

export type GoalAdmissionDecisionFor<E extends GoalAdmissionEvent> = E extends {
  type: "mutation.create-status";
}
  ? Extract<GoalAdmissionDecision, { accepted: true }> & {
      status: Extract<GoalStatus, "active" | "paused">;
    }
  : E extends { type: "command.edit" }
    ?
        | (Extract<GoalAdmissionDecision, { accepted: true }> & {
            status: ReturnType<typeof editedStatus>;
          })
        | Extract<GoalAdmissionDecision, { accepted: false }>
    : GoalAdmissionDecision;

/** Decide command and mutation admission from observed facts without performing effects. */
export function decideGoalAdmission<E extends GoalAdmissionEvent>(
  event: E,
): GoalAdmissionDecisionFor<E>;
export function decideGoalAdmission(event: GoalAdmissionEvent): GoalAdmissionDecision {
  switch (event.type) {
    case "command.objective": {
      const validation = objectiveError(event.objective);
      return validation ? reject("objective-invalid", validation) : { accepted: true };
    }
    case "command.confirmation":
      return event.confirmed ? { accepted: true } : reject("confirmation-declined");
    case "command.request":
      return event.current ? { accepted: true } : reject("request-stale");
    case "command.start-plan": {
      const existingGoal =
        event.existingStatus !== undefined && event.existingStatus !== "complete";
      return { accepted: true, existingGoal, confirmationNeeded: existingGoal };
    }
    case "command.prerequisite":
      return event.available
        ? { accepted: true }
        : reject(event.stage === "workflow" ? "workflow-busy" : "tools-unavailable");
    case "command.status":
      return {
        accepted: true,
        isActive: event.status === "active",
        blocksStaleCalls:
          event.status === "paused" ||
          event.status === "blocked" ||
          event.status === "usage_limited" ||
          event.status === "budget_limited",
      };
    case "command.pause":
      if (event.status === undefined) return reject("no-current-goal");
      if (event.status !== "active") return reject("goal-not-active");
      return { accepted: true, action: "pause" };
    case "command.clear":
      return {
        accepted: true,
        action: event.status !== undefined ? "clear-active" : "clear-none",
      };
    case "command.start-rollback": {
      const same =
        event.current?.id === event.started.id &&
        (event.current?.activationId ?? event.current?.id) ===
          (event.started.activationId ?? event.started.id);
      if (!same) return { accepted: true, action: "rollback-none", shouldRollback: false };
      if (event.sent) {
        return {
          accepted: true,
          action: "rollback-none",
          shouldRollback: false,
        };
      }
      if (event.existingStatus !== undefined) {
        return {
          accepted: true,
          action:
            event.existingStatus === "active"
              ? event.existingWaiting
                ? "restore-waiting"
                : "restore-active"
              : "restore-stopped",
          shouldRollback: true,
        };
      }
      return {
        accepted: true,
        action: "clear-created",
        shouldRollback: true,
      };
    }
    case "mutation.request-owner":
      return event.requestSession === event.activeSession
        ? { accepted: true }
        : reject("request-session-mismatch");
    case "mutation.busy":
      return event.busy ? reject("workflow-busy") : { accepted: true };
    case "mutation.replace-tasks":
      return event.currentGoalId === event.requestedGoalId &&
        event.currentStatus !== undefined &&
        event.currentStatus !== "complete"
        ? { accepted: true }
        : reject("goal-changed");
    case "mutation.create-effects":
      return { accepted: true, startAgentRun: event.status === "active" };
    case "command.start": {
      if (!event.requestCurrent) return reject("request-stale");
      const validation = objectiveError(event.objective);
      if (validation) return reject("objective-invalid", validation);
      if (event.existingStatus !== undefined && event.existingStatus !== "complete") {
        if (event.confirmation === "declined") return reject("confirmation-declined");
        if (!event.requestCurrent) return reject("request-stale");
        if (!event.activationCurrent) return reject("goal-changed");
      }
      if (!event.requestCurrent) return reject("request-stale");
      if (!event.workflowAvailable) return reject("workflow-busy");
      if (!event.toolsAvailable) return reject("tools-unavailable");
      return { accepted: true };
    }
    case "command.resume": {
      if (event.status === "active" && event.waiting) {
        return { accepted: true, action: "resume-waiting" };
      }
      if (!isResumableStatus(event.status)) return reject("goal-not-resumable");
      if (event.tokenBudget !== undefined && event.tokensUsed >= event.tokenBudget) {
        return reject("token-budget-reached");
      }
      if (!event.workflowAvailable) return reject("workflow-busy");
      if (!event.toolsAvailable) return reject("tools-unavailable");
      return { accepted: true, action: "resume-stopped" };
    }
    case "command.edit": {
      const validation = objectiveError(event.objective);
      if (validation) return reject("objective-invalid", validation);
      if (!event.currentGoalExists || event.currentStatus === undefined) {
        return reject("no-current-goal");
      }
      if (
        event.currentStatus === "budget_limited" &&
        event.effectiveTokenBudget !== undefined &&
        event.effectiveTokenBudget <= event.tokensUsed
      ) {
        return reject("budget-still-reached");
      }
      const status = editedStatus(event.currentStatus);
      if (status === "active") {
        if (!event.workflowAvailable) return reject("workflow-busy");
        if (!event.toolsAvailable) return reject("tools-unavailable");
      }
      return { accepted: true, status };
    }
    case "mutation.create-admission":
      if (event.child) return reject("child-create-forbidden");
      if (event.automaticRun) return reject("automatic-create-forbidden");
      if (event.existingGoal) return reject("goal-already-exists");
      return { accepted: true };
    case "mutation.create-status": {
      const status = event.start === false ? "paused" : "active";
      const active = status === "active";
      return {
        accepted: true,
        status,
        needsModel: active,
        needsPendingProbe: active,
        needsTools: active,
      };
    }
    case "mutation.create-prerequisite":
      if (!event.available) {
        return reject(
          event.stage === "model"
            ? "model-required"
            : event.stage === "pending"
              ? "pending-messages"
              : "tools-unavailable",
        );
      }
      return { accepted: true };
    case "mutation.budget":
      if (
        event.budgetProvided &&
        (event.action !== "create" ||
          !Number.isSafeInteger(event.budget) ||
          event.budget! < 1 ||
          event.budget! > 1_000_000)
      ) {
        return reject("invalid-initial-token-budget");
      }
      return { accepted: true };
    case "mutation.create":
      if (event.child) return reject("child-create-forbidden");
      if (event.automaticRun) return reject("automatic-create-forbidden");
      if (event.existingGoal) return reject("goal-already-exists");
      if (event.status === "active") {
        if (!event.modelAvailable) return reject("model-required");
        if (event.pendingMessages) return reject("pending-messages");
        if (!event.toolsAvailable) return reject("tools-unavailable");
      }
      if (!event.workflowAvailable) return reject("workflow-busy");
      return { accepted: true };
    case "mutation.update":
      if (!event.currentGoalExists || event.currentStatus === "complete") {
        return reject("no-current-goal");
      }
      const staleReason = goalStaleReason(event.goal, event.seen);
      if (staleReason) return reject("stale-goal", staleReason);
      if (event.child && event.removeTaskIds.length > 0) {
        return reject("child-removal-forbidden");
      }
      return { accepted: true };
  }
}

export function goalMutationRevisionPlan(currentRevision?: number, previousRevision?: number) {
  const baseRevision = Math.max(currentRevision ?? 0, previousRevision ?? 0);
  return { baseRevision, revision: baseRevision + 1 };
}

export function nextGoalMutationRevision(currentRevision?: number, previousRevision?: number) {
  return goalMutationRevisionPlan(currentRevision, previousRevision).revision;
}

export interface GoalRecordCreationInput {
  id: string;
  activationId: string;
  text: string;
  now: number;
  baselineTokens: number;
  tokenBudget?: number;
  status?: GoalStatus;
}

/** Construct a canonical execution record. Identity and clock values are supplied by the shell. */
export function createGoalRecordPolicy(input: GoalRecordCreationInput): GoalRecord {
  return {
    id: input.id,
    activationId: input.activationId,
    revision: 0,
    tasks: [],
    text: input.text,
    status: input.status ?? "paused",
    startedAt: input.now,
    updatedAt: input.now,
    iteration: 0,
    tokenBudget: input.tokenBudget,
    tokenBudgetExplicit: input.tokenBudget !== undefined,
    tokensUsed: 0,
    timeUsedSeconds: 0,
    baselineTokens: input.baselineTokens,
    activeStartedAt: input.status === "active" ? input.now : undefined,
    automaticModelTurns: 0,
    toolFreeRepeatCount: 0,
  };
}

export interface GoalAccountingRecordPolicy {
  status: string;
  baselineTokens: number;
  tokensUsed: number;
  timeUsedSeconds: number;
  activeStartedAt?: number;
  updatedAt: number;
}

export function checkpointGoalTimePolicy<T extends GoalAccountingRecordPolicy>(
  goal: T,
  now: number,
  continueClock: boolean,
): T {
  const accumulated = nonNegative(goal.timeUsedSeconds);
  const elapsed =
    typeof goal.activeStartedAt === "number" && Number.isFinite(goal.activeStartedAt)
      ? Math.max(0, now - goal.activeStartedAt) / 1000
      : 0;
  return {
    ...goal,
    timeUsedSeconds: accumulated + elapsed,
    activeStartedAt: continueClock ? now : undefined,
  };
}

export function updateGoalAccountingPolicy<T extends GoalAccountingRecordPolicy>(
  goal: T,
  totalTokens: number,
  now: number,
  continueClock = goal.status === "active",
): T {
  const baseline = nonNegative(goal.baselineTokens);
  const updated = {
    ...goal,
    baselineTokens: baseline,
    tokensUsed: Math.max(0, nonNegative(totalTokens) - baseline),
    updatedAt: now,
  };
  return checkpointGoalTimePolicy(updated, now, continueClock);
}

export function goalStaleReason(
  goal:
    | { id: string; activationId?: string; revision?: number; text: string; status: GoalStatus }
    | undefined,
  seen: { id: string; activationId: string; revision: number } | undefined,
) {
  if (!goal || !seen) return undefined;
  // Only a different Goal or run is refused. A newer revision of the same run is the Goal as it
  // is now, and the call applies to it.
  const reason =
    seen.id !== goal.id
      ? "the goal was replaced"
      : seen.activationId !== (goal.activationId ?? goal.id)
        ? "the goal was resumed or its objective changed"
        : undefined;
  if (!reason) return undefined;
  const now = `now: ${goal.status}, objective "${goal.text}", revision ${goal.revision ?? 0}`;
  return `${reason} since you last saw it (${now}). Check it still applies and call again`;
}

function objectiveError(objective: string) {
  const trimmed = objective.trim();
  if (!trimmed) return "Usage: /goal <goal_to_complete>";
  if (trimmed.length > MAX_GOAL_OBJECTIVE_LENGTH) {
    return (
      `Goal objective is too long (${trimmed.length}/${MAX_GOAL_OBJECTIVE_LENGTH} characters). ` +
      "Keep it to one plain sentence. Put instructions in a goal_reference brief or tasks."
    );
  }
  return undefined;
}

function isResumableStatus(status: GoalStatus) {
  return (
    status === "paused" ||
    status === "blocked" ||
    status === "usage_limited" ||
    status === "budget_limited"
  );
}

export function transitionGoalRecordPolicy<T extends GoalRecord>(
  goal: T,
  status: GoalStatus,
  now: number,
): T {
  const next = {
    ...goal,
    status,
    updatedAt: now,
    ...(status === "active" ? {} : { waiting: undefined }),
  } as T;
  return checkpointGoalTimePolicy(next, now, status === "active" && !next.waiting);
}

function editedStatus(status: GoalStatus) {
  return status === "paused" || status === "blocked" || status === "usage_limited"
    ? status
    : "active";
}

function reject(reason: GoalAdmissionRejection, detail?: string): GoalAdmissionDecision {
  return { accepted: false, reason, ...(detail === undefined ? {} : { detail }) };
}

function nonNegative(value: number) {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}
