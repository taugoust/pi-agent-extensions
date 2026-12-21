import { createHash } from "node:crypto";
import { goalSessionBranch } from "../../shared/goal-session-state.ts";
import { readScopedProgress } from "../../progress/progress-state.js";
import { step as lifecycleStep } from "../../shared/goal-lifecycle-machine.ts";
import type {
  ActiveGoal,
  LoadedGoalState,
  RestoreSessionEntry,
} from "../../shared/goal-restore-policy.ts";

export type {
  ActiveGoal,
  LegacyQueueState,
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
  const entries = goalEntriesWithAccounting(branch);
  const now = Date.now();
  const loaded = lifecycleStep(undefined, {
    type: "restore",
    event: { type: "load", entries, now },
  });
  const migration = lifecycleStep(undefined, {
    type: "restore",
    event: { type: "migration-scope", loaded },
  });
  if (!migration) return loaded;

  // Progress history is a separate session projection. Keep its I/O and stable legacy IDs in the
  // adapter, then give the observed steps to the pure policy for the state update.
  const { goal, scope } = migration;
  const steps = readScopedProgress(entries as any, scope).map((step, index) => ({
    ...step,
    id:
      step.id ??
      `legacy-${createHash("sha256")
        .update(JSON.stringify([scope, index, step]))
        .digest("hex")
        .slice(0, 32)}`,
  }));
  return {
    ...loaded,
    goal: lifecycleStep(undefined, {
      type: "restore",
      event: { type: "migrate-tasks", goal, steps },
    }),
  };
}

export function clearLegacyPersistedGoal(_cwd: string) {
  // The Paseo adaptation owns session entries only. Leave legacy global files
  // untouched rather than rewriting potentially corrupt or concurrently edited data.
}
