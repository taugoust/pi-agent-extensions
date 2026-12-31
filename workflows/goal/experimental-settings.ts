import { currentDelegatedGoalExecutor } from "../goal-execution.ts";

export interface GoalExperimentalSettings {
  piAutoCoordinator?: boolean;
}

export const DEFAULT_GOAL_EXPERIMENTAL_SETTINGS: GoalExperimentalSettings = {};

export function piAutoCoordinatorEnabled(settings: GoalExperimentalSettings | undefined) {
  return (
    settings?.piAutoCoordinator ??
    currentDelegatedGoalExecutor()?.hasLocalAuthenticatedFullBridge?.() ??
    false
  );
}

export function normalizeGoalExperimentalSettings(
  value: unknown,
): GoalExperimentalSettings | undefined {
  if (value === undefined) return { ...DEFAULT_GOAL_EXPERIMENTAL_SETTINGS };
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  if (!Object.hasOwn(value, "piAutoCoordinator")) return {};
  const piAutoCoordinator = Reflect.get(value, "piAutoCoordinator");
  return typeof piAutoCoordinator === "boolean" ? { piAutoCoordinator } : undefined;
}
