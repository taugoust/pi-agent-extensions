import type { GoalRecord, GoalStatus } from "./goal-model.ts";

import { MAX_SAVED_GOAL_BRIEF_LENGTH } from "./goal-text-limits.ts";

import {
  validateGoalLimitOverrides,
  type GoalContinuationLimits,
} from "./delegated-goal-policy.ts";

import { validateProgressArguments } from "./goal-checklist.ts";
import {
  normalizeGoalWait,
  normalizeGoalWake,
  type GoalWait,
  type GoalWake,
} from "../workflows/goal/wait.ts";

import {
  normalizeGoalChecks,
  normalizeGoalPrs,
  type GoalCheck,
  type GoalPr,
} from "../workflows/goal/prs.ts";

export type SafetyPauseCause = "continuation_limit" | "no_progress";

export type ActiveGoal = GoalRecord & {
  status: GoalStatus;
  continuationLimits?: Partial<GoalContinuationLimits>;
  waiting?: GoalWait;
  lastWake?: GoalWake;
  prs?: GoalPr[];
  checks?: GoalCheck[];
};

export interface LoadedGoalState {
  goal: ActiveGoal | undefined;
}

export interface RestoreEntry {
  type?: string;
  customType?: string;
  data?: unknown;
}

export interface RestoreSessionEntry extends RestoreEntry {
  [key: string]: unknown;
}

export type StartupRestoreEvent =
  | {
      type: "startup-initial";
      restorePaused: boolean;
      reason: "startup" | "reload" | "new" | "resume" | "fork";
      goalStatus?: GoalStatus;
    }
  | { type: "startup-workflow"; acquired: boolean }
  | { type: "startup-tools"; available: boolean }
  | {
      type: "startup-pause";
      goal: ActiveGoal;
      now: number;
      metadataOnly: boolean;
      minimumTokensUsed?: number;
    };

export type StartupRestoreDecision =
  | "metadata_only"
  | "acquire_workflow"
  | "inactive"
  | "workflow_conflict"
  | "admit_active"
  | "pause_unavailable_tools"
  | "continue_active"
  | ActiveGoal;

export type Event =
  | { type: "load"; entries: readonly RestoreSessionEntry[]; now: number }
  | { type: "navigation-plan"; loaded: LoadedGoalState }
  | {
      type: "navigate";
      loaded: LoadedGoalState;
      previousGoal?: ActiveGoal;
      activationId: string;
      now: number;
    }
  | StartupRestoreEvent
  | {
      type: "stop-cause";
      stopReason?: string;
      parentInterrupt?: boolean;
      selfAborted?: boolean;
      errorMessage?: string;
      retryable: boolean;
      usageLimited: boolean;
      contextOverflow: boolean;
    };

export interface NavigationPlan {
  goal?: ActiveGoal;
}

export interface NavigationResult {
  goal: ActiveGoal | undefined;
}

export interface StopCauseResult {
  action: "continue" | "pause" | "retry" | "stop";
  status?: "paused" | "blocked" | "usage_limited";
  recoveryKind?: "compaction_retry" | "provider_retry";
}

export interface RestoreResults {
  load: LoadedGoalState;
  "navigation-plan": NavigationPlan;
  navigate: NavigationResult;
  "startup-initial": Exclude<StartupRestoreDecision, ActiveGoal>;
  "startup-workflow": "workflow_conflict" | "admit_active";
  "startup-tools": "pause_unavailable_tools" | "continue_active";
  "startup-pause": ActiveGoal;
  "stop-cause": StopCauseResult;
}

export function step<E extends Event>(state: unknown, event: E): RestoreResults[E["type"]] {
  switch (event.type) {
    case "load":
      return loadGoalState(event.entries, event.now) as RestoreResults[E["type"]];
    case "navigation-plan":
      return { goal: event.loaded.goal } as RestoreResults[E["type"]];
    case "navigate":
      return navigate(event) as RestoreResults[E["type"]];
    case "startup-initial":
    case "startup-workflow":
    case "startup-tools":
    case "startup-pause":
      return startupRestore(event) as RestoreResults[E["type"]];
    case "stop-cause":
      return stopCause(event) as RestoreResults[E["type"]];
  }
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function nonNegativeFiniteNumber(value: unknown): number {
  return isNonNegativeFiniteNumber(value) ? value : 0;
}

function normalizeTokenBudget(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function loadGoalState(entries: readonly RestoreSessionEntry[], now: number): LoadedGoalState {
  const data = entries
    .filter((entry) => entry.type === "custom" && entry.customType === "goal-state")
    .at(-1)?.data;
  if (!isRecord(data) || !isStoredGoal(data.goal) || data.goal.status === "complete")
    return { goal: undefined };
  return { goal: normalizeLoadedGoal(data.goal, now) };
}

function validObjective(value: unknown): value is string {
  return typeof value === "string" && Boolean(value.trim()) && value.length <= 4_000;
}

function normalizeLoadedGoal(goal: ActiveGoal, now: number): ActiveGoal {
  const waiting = goal.status === "active" ? normalizeGoalWait(goal.waiting) : undefined;
  const tokenBudgetExplicit = goal.tokenBudgetExplicit === true;
  const prs = normalizeGoalPrs(goal.prs);
  const checks = normalizeGoalChecks(goal.checks);
  return {
    ...goal,
    prs,
    checks,
    activationId: goal.activationId ?? goal.id,
    revision: goal.revision ?? 0,
    progressId:
      typeof goal.progressId === "string" &&
      goal.progressId.length > 0 &&
      goal.progressId.length <= 128
        ? goal.progressId
        : goal.id,
    startedAt: isNonNegativeFiniteNumber(goal.startedAt) ? goal.startedAt : now,
    updatedAt: isNonNegativeFiniteNumber(goal.updatedAt) ? goal.updatedAt : now,
    iteration: Math.max(0, Math.floor(nonNegativeFiniteNumber(goal.iteration))),
    tokenBudget: tokenBudgetExplicit ? normalizeTokenBudget(goal.tokenBudget) : undefined,
    tokenBudgetExplicit,
    tokensUsed: nonNegativeFiniteNumber(goal.tokensUsed),
    timeUsedSeconds: nonNegativeFiniteNumber(goal.timeUsedSeconds),
    baselineTokens: nonNegativeFiniteNumber(goal.baselineTokens),
    activeStartedAt: goal.status === "active" && !waiting ? now : undefined,
    automaticModelTurns: normalizeSafetyCounter(goal.automaticModelTurns),
    toolFreeRepeatCount: normalizeSafetyCounter(goal.toolFreeRepeatCount),
    lastToolFreeOutputFingerprint: normalizeOutputFingerprint(goal.lastToolFreeOutputFingerprint),
    safetyPauseCause: normalizeSafetyPauseCause(goal.safetyPauseCause),
    safetyResetPending: goal.safetyResetPending === true ? true : undefined,
    waiting,
    lastTaskUpdateAt: isNonNegativeFiniteNumber(goal.lastTaskUpdateAt)
      ? goal.lastTaskUpdateAt
      : undefined,
    lastWake: normalizeGoalWake(goal.lastWake),
    lastBlocker: normalizeGoalBlocker(goal.lastBlocker),
  };
}

function normalizeGoalBlocker(value: unknown): ActiveGoal["lastBlocker"] {
  if (
    !isRecord(value) ||
    !Number.isSafeInteger(value.at) ||
    (value.at as number) < 0 ||
    typeof value.reason !== "string" ||
    typeof value.evidence !== "string" ||
    !Number.isSafeInteger(value.repeatedTurns) ||
    (value.repeatedTurns as number) < 3
  )
    return undefined;
  return {
    at: value.at as number,
    reason: value.reason.slice(0, 1_000),
    evidence: value.evidence.slice(0, 4_000),
    repeatedTurns: value.repeatedTurns as number,
  };
}

function normalizeSafetyCounter(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function normalizeOutputFingerprint(value: unknown) {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value) ? value : undefined;
}

function normalizeSafetyPauseCause(value: unknown): SafetyPauseCause | undefined {
  return value === "continuation_limit" || value === "no_progress" ? value : undefined;
}

function isStoredGoal(value: unknown): value is ActiveGoal {
  if (!isRecord(value)) return false;
  try {
    validateGoalLimitOverrides(value.continuationLimits);
    if (value.tasks !== undefined) {
      const tasks = validateProgressArguments({ steps: value.tasks }).steps;
      if (
        tasks.some((step) => !step.id) ||
        new Set(tasks.map((step) => step.id)).size !== tasks.length
      )
        return false;
    }
  } catch {
    return false;
  }
  if (
    value.activationId !== undefined &&
    (typeof value.activationId !== "string" ||
      !value.activationId ||
      value.activationId.length > 128)
  )
    return false;
  if (
    value.revision !== undefined &&
    (!Number.isSafeInteger(value.revision) || (value.revision as number) < 0)
  )
    return false;
  return (
    typeof value.id === "string" &&
    Boolean(value.id) &&
    (value.brief === undefined ||
      (typeof value.brief === "string" && value.brief.length <= MAX_SAVED_GOAL_BRIEF_LENGTH)) &&
    value.id === value.id.trim() &&
    validObjective(value.text) &&
    ["active", "paused", "blocked", "usage_limited", "budget_limited", "complete"].includes(
      String(value.status),
    ) &&
    typeof value.startedAt === "number" &&
    typeof value.updatedAt === "number" &&
    typeof value.iteration === "number" &&
    typeof value.tokensUsed === "number" &&
    typeof value.timeUsedSeconds === "number" &&
    typeof value.baselineTokens === "number" &&
    (value.activeStartedAt === undefined || typeof value.activeStartedAt === "number") &&
    (value.tokenBudgetExplicit === undefined || typeof value.tokenBudgetExplicit === "boolean") &&
    (value.safetyResetPending === undefined || typeof value.safetyResetPending === "boolean")
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function navigate(event: Extract<Event, { type: "navigate" }>): NavigationResult {
  const goal = event.loaded.goal;
  if (!goal) return { goal: undefined };
  const revision = Math.max(
    goal.revision ?? 0,
    event.previousGoal?.id === goal.id ? (event.previousGoal.revision ?? 0) : 0,
  );
  const restored: ActiveGoal = {
    ...goal,
    activationId: event.activationId,
    updatedAt: event.now,
    revision,
  };
  if (restored.status === "active") {
    const elapsed =
      typeof restored.activeStartedAt === "number" && Number.isFinite(restored.activeStartedAt)
        ? Math.max(0, event.now - restored.activeStartedAt) / 1000
        : 0;
    restored.timeUsedSeconds =
      (Number.isFinite(restored.timeUsedSeconds) && restored.timeUsedSeconds >= 0
        ? restored.timeUsedSeconds
        : 0) + elapsed;
    restored.status = "paused";
    restored.waiting = undefined;
    restored.activeStartedAt = undefined;
  }
  return { goal: restored };
}

function startupRestore(event: StartupRestoreEvent): StartupRestoreDecision {
  if (event.type === "startup-pause") {
    if (event.metadataOnly && event.goal.status !== "active") {
      return { ...event.goal, waiting: undefined };
    }
    const elapsed =
      typeof event.goal.activeStartedAt === "number" && Number.isFinite(event.goal.activeStartedAt)
        ? Math.max(0, event.now - event.goal.activeStartedAt) / 1000
        : 0;
    return {
      ...event.goal,
      status: "paused",
      tokensUsed:
        event.minimumTokensUsed === undefined
          ? event.goal.tokensUsed
          : Math.max(event.minimumTokensUsed, event.goal.tokensUsed),
      updatedAt: event.now,
      timeUsedSeconds: nonNegativeFiniteNumber(event.goal.timeUsedSeconds) + elapsed,
      activeStartedAt: undefined,
      waiting: undefined,
    };
  }
  if (event.type === "startup-initial") {
    if (event.restorePaused && event.reason !== "reload" && event.goalStatus) {
      return "metadata_only";
    }
    return event.goalStatus === "active" ? "acquire_workflow" : "inactive";
  }
  if (event.type === "startup-workflow") {
    return event.acquired ? "admit_active" : "workflow_conflict";
  }
  return event.available ? "continue_active" : "pause_unavailable_tools";
}

function stopCause(event: Extract<Event, { type: "stop-cause" }>): StopCauseResult {
  if (event.stopReason === "aborted")
    return event.parentInterrupt || event.selfAborted
      ? { action: "continue" }
      : { action: "pause", status: "paused" };
  if (event.stopReason !== "error") return { action: "continue" };
  if (event.retryable) {
    return {
      action: "retry",
      recoveryKind: event.contextOverflow ? "compaction_retry" : "provider_retry",
    };
  }
  return { action: "stop", status: event.usageLimited ? "usage_limited" : "blocked" };
}
