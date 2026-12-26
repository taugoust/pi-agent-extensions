import { goalSessionBranch } from "../../shared/goal-session-state.ts";
import { step as lifecycleStep } from "../../shared/goal-lifecycle-machine.ts";
import type {
  ActiveGoal,
  LoadedGoalState,
  RestoreSessionEntry,
} from "../../shared/goal-restore-policy.ts";

export type {
  ActiveGoal,
  LoadedGoalState,
  RestoreSessionEntry,
  SafetyPauseCause,
} from "../../shared/goal-restore-policy.ts";

export interface GoalStateEntryData {
  goal: ActiveGoal | null;
}

export const GOAL_ACCOUNTING_ENTRY_TYPE = "goal-accounting";
export type GoalAccountingCheckpoint = Pick<
  ActiveGoal,
  "id" | "tokensUsed" | "timeUsedSeconds" | "baselineTokens"
> & {
  activeStartedAt?: number;
  updatedAt: number;
};

interface SessionContext {
  sessionManager?: {
    getSessionId?: () => string;
    getBranch?: () => RestoreSessionEntry[];
    getEntries?: () => RestoreSessionEntry[];
  };
}

export function serializeGoalState(goal: ActiveGoal | undefined): GoalStateEntryData {
  // Session managers may retain the supplied data object in memory. Accounting
  // and later mutations must never rewrite an earlier branch checkpoint.
  return { goal: goal ? structuredClone(goal) : null };
}

export function goalEntriesWithAccounting<T extends RestoreSessionEntry>(
  entries: readonly T[],
): T[] {
  let stateIndex = -1;
  let goal: ActiveGoal | null | undefined;
  let checkpoint: GoalAccountingCheckpoint | undefined;
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (entry.type === "custom" && entry.customType === "goal-state") {
      stateIndex = index;
      const data = entry.data as GoalStateEntryData | undefined;
      goal = data?.goal ?? undefined;
      checkpoint = undefined;
    } else if (
      index > stateIndex &&
      entry.type === "custom" &&
      entry.customType === GOAL_ACCOUNTING_ENTRY_TYPE
    ) {
      const value = normalizeAccountingCheckpoint(
        (entry.data as { accounting?: unknown } | undefined)?.accounting,
      );
      if (value?.id === goal?.id) checkpoint = value;
    }
  }
  if (stateIndex < 0 || !goal || !checkpoint) return [...entries];
  return entries.map((entry, index) =>
    index === stateIndex
      ? ({
          ...entry,
          data: {
            ...(entry.data as GoalStateEntryData),
            goal: {
              ...goal,
              tokensUsed: checkpoint.tokensUsed,
              timeUsedSeconds: checkpoint.timeUsedSeconds,
              baselineTokens: checkpoint.baselineTokens,
              activeStartedAt: checkpoint.activeStartedAt,
              updatedAt: checkpoint.updatedAt,
            },
          },
        } as T)
      : entry,
  );
}

export function latestPersistedGoal(entries: readonly RestoreSessionEntry[]) {
  const projected = goalEntriesWithAccounting(entries);
  for (let index = projected.length - 1; index >= 0; index--) {
    const entry = projected[index];
    if (entry.type !== "custom" || entry.customType !== "goal-state") continue;
    const goal = (entry.data as GoalStateEntryData | undefined)?.goal;
    return goal ? structuredClone(goal) : undefined;
  }
  return undefined;
}

function normalizeAccountingCheckpoint(value: unknown): GoalAccountingCheckpoint | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const checkpoint = value as Record<string, unknown>;
  if (typeof checkpoint.id !== "string" || !checkpoint.id) return undefined;
  const counters = [
    checkpoint.tokensUsed,
    checkpoint.timeUsedSeconds,
    checkpoint.baselineTokens,
    checkpoint.updatedAt,
  ];
  if (
    counters.some(
      (counter) => typeof counter !== "number" || !Number.isFinite(counter) || counter < 0,
    ) ||
    (checkpoint.activeStartedAt !== undefined &&
      (typeof checkpoint.activeStartedAt !== "number" ||
        !Number.isFinite(checkpoint.activeStartedAt) ||
        checkpoint.activeStartedAt < 0))
  )
    return undefined;
  return {
    id: checkpoint.id,
    tokensUsed: checkpoint.tokensUsed as number,
    timeUsedSeconds: checkpoint.timeUsedSeconds as number,
    baselineTokens: checkpoint.baselineTokens as number,
    activeStartedAt: checkpoint.activeStartedAt as number | undefined,
    updatedAt: checkpoint.updatedAt as number,
  };
}

export function loadGoalStateFromSession(ctx: SessionContext): LoadedGoalState {
  const branch = ctx.sessionManager ? goalSessionBranch(ctx.sessionManager) : [];
  return lifecycleStep(undefined, {
    type: "restore",
    event: { type: "load", entries: goalEntriesWithAccounting(branch), now: Date.now() },
  });
}
