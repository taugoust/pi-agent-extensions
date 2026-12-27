import type { ProgressStep } from "./goal-checklist.ts";
import type { GoalContinuationLimits } from "./delegated-goal-policy.ts";

export type GoalStatus =
  | "active"
  | "paused"
  | "blocked"
  | "usage_limited"
  | "budget_limited"
  | "complete"
  | "cleared";
export type ActiveGoalStatus = Exclude<GoalStatus, "cleared">;
export type SafetyPauseCause = "continuation_limit" | "no_progress";

export interface GoalWait {
  reason: string;
  resumeAt?: number;
}
export type GoalWakeReason = "deadline" | "custom_message" | "user_input" | "explicit_resume";
export interface GoalWake {
  at: number;
  reason: GoalWakeReason;
  customType?: string;
}

export interface GoalPr {
  ref: string;
  url: string;
  title?: string;
  branch?: string;
  head?: string;
  headSha?: string;
  state: "open" | "merged" | "closed";
  ci: "green" | "pending" | "failed" | null;
  checkedAt: number;
}
export interface GoalCheck {
  command: string;
  verdict: PrCheck["verdict"];
  detail?: string;
  at: number;
}
export interface PrCheck {
  verdict: "ok" | "pending" | "failed" | "closed";
  pr: string;
  state: GoalPr["state"];
  title?: string;
  branch?: string;
  head?: string;
  headSha?: string;
  head_sha?: string;
  ci?: GoalPr["ci"];
  checks?: Record<string, string>;
}
export interface PrEvent {
  event: string;
  pr?: string;
  watchEventId?: string;
  [key: string]: unknown;
}

export interface GoalRecord {
  id: string;
  activationId?: string;
  revision?: number;
  tasks?: ProgressStep[];
  requests?: Record<
    string,
    {
      fingerprint: string;
      result: {
        goalId: string;
        activationId: string;
        revision: number;
        status: string;
        steps: ProgressStep[];
      };
    }
  >;
  progressId?: string;
  text: string;
  brief?: string;
  status: GoalStatus;
  startedAt: number;
  updatedAt: number;
  lastTaskUpdateAt?: number;
  iteration: number;
  tokenBudget?: number;
  continuationLimits?: Partial<GoalContinuationLimits>;
  tokenBudgetExplicit?: boolean;
  tokensUsed: number;
  timeUsedSeconds: number;
  baselineTokens: number;
  activeStartedAt?: number;
  automaticModelTurns: number;
  toolFreeRepeatCount: number;
  lastToolFreeOutputFingerprint?: string;
  safetyPauseCause?: SafetyPauseCause;
  safetyResetPending?: boolean;
  waiting?: GoalWait;
  lastWake?: GoalWake;
  lastBlocker?: { at: number; reason: string; evidence: string; repeatedTurns: number };
}
export type ActiveGoal = GoalRecord & {
  status: ActiveGoalStatus;
  prs?: GoalPr[];
  checks?: GoalCheck[];
};
export interface GoalAccountingRecord {
  status: string;
  baselineTokens: number;
  tokensUsed: number;
  timeUsedSeconds: number;
  activeStartedAt?: number;
  updatedAt: number;
}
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

export type GoalStopRequest =
  | { kind: "explicit_pause"; expectedGoalId: string }
  | { kind: "budget_limit"; expectedGoalId: string; reason: string }
  | {
      kind: "safety_pause";
      expectedGoalId: string;
      cause: SafetyPauseCause;
      abortTurn: boolean;
      reason: string;
    }
  | { kind: "retry_exhausted"; expectedGoalId: string; reason: string }
  | {
      kind: "tools_unavailable";
      expectedGoalId: string;
      abortTurn: boolean;
      recordUsage: boolean;
    }
  | {
      kind: "blocker_report";
      expectedGoalId: string;
      reason: string;
      evidence?: string;
      repeatedTurns?: number;
    }
  | {
      kind: "agent_interruption";
      expectedGoalId: string;
      status: "paused" | "blocked" | "usage_limited";
      reason: string;
    }
  | {
      kind: "activation_rollback";
      expectedGoalId: string;
      restoreGoal: ActiveGoal;
      abortTurn: boolean;
    };

/** Control revisions exclude accounting observations and execution counters. */
export function goalControlFingerprint(
  goal: Pick<GoalRecord, "id" | "text" | "status" | "tokensUsed"> & Partial<GoalRecord>,
): string {
  return JSON.stringify([
    goal.id,
    goal.activationId ?? goal.id,
    goal.progressId ?? goal.id,
    goal.text,
    goal.brief,
    goal.status,
    goal.tasks?.map((task) => [task.id, task.text, task.status]),
    goal.tokenBudget,
    goal.tokenBudgetExplicit,
    goal.continuationLimits?.automaticTurns,
    goal.continuationLimits?.noProgressTurns,
    goal.waiting ? [goal.waiting.reason, goal.waiting.resumeAt] : undefined,
    goal.safetyPauseCause,
    goal.safetyResetPending,
    Object.entries(goal.requests ?? {}).map(([id, receipt]) => [id, receipt.fingerprint]),
  ]);
}
