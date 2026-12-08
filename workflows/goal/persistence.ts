import { createHash } from "node:crypto";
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

interface SessionContext {
  sessionManager?: {
    getBranch?: () => RestoreSessionEntry[];
    getEntries?: () => RestoreSessionEntry[];
  };
}

export function serializeGoalState(goal: ActiveGoal | undefined): GoalStateEntryData {
  // Session managers may retain the supplied data object in memory. Accounting
  // and later mutations must never rewrite an earlier branch checkpoint.
  return { goal: goal ? structuredClone(goal) : null };
}

export function loadGoalStateFromSession(ctx: SessionContext): LoadedGoalState {
  const entries = ctx.sessionManager?.getBranch?.() ?? ctx.sessionManager?.getEntries?.() ?? [];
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
