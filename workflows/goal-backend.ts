import { delegatedGoalStore } from "./delegated-goal-store.ts";
import type {
  DelegatedGoalIntent,
  DelegatedGoalRequest,
  DelegatedGoals,
} from "./delegated-goals.ts";
import { goalBackendSettings } from "../shared/goal-backend-settings.ts";
import { TaskwarriorGoalBackend } from "./taskwarrior-goal-backend.ts";

export type GoalManagement = {
  repos?: string[];
  priority?: "H" | "M" | "L" | null;
  depends?: string[];
  wait?: string | null;
  scheduled?: string | null;
  piAuto?: boolean;
  linkedIssue?: string | null;
};

/** Management owns the catalog. Execution only publishes its observed status to it. */
export interface GoalBackend {
  readonly kind: "native" | "taskwarrior";
  load(): DelegatedGoals;
  save(state: DelegatedGoals, management?: { id?: string; change: GoalManagement }): void;
  loadIntent(): DelegatedGoalIntent[];
  saveIntent(intents: DelegatedGoalIntent[] | null): void;
  management?(id: string): GoalManagement;
  details?(): Record<
    string,
    {
      management: GoalManagement;
      startState: { state: "idle" | "queued" | "claimed"; runId: string | null };
    }
  >;
  edit?(id: string, change: GoalManagement): void;
  authorize?(request: DelegatedGoalRequest, cwd: string, limits?: unknown): boolean;
  ready?(): Array<{ request: DelegatedGoalRequest; cwd: string; limits?: unknown }>;
  cancel?(id: string): void;
  importNative?(root?: string): string[];
}

export function createGoalBackend(sessionId: string): GoalBackend {
  const settings = goalBackendSettings();
  if (settings.backend === "taskwarrior") return new TaskwarriorGoalBackend(sessionId, settings);
  return { kind: "native", ...delegatedGoalStore(sessionId) };
}
