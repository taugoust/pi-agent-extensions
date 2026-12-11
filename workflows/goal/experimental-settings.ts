export interface GoalExperimentalSettings {
  piAutoCoordinator: boolean;
}

export const DEFAULT_GOAL_EXPERIMENTAL_SETTINGS: GoalExperimentalSettings = {
  piAutoCoordinator: false,
};

export function normalizeGoalExperimentalSettings(
  value: unknown,
): GoalExperimentalSettings | undefined {
  if (value === undefined) return { ...DEFAULT_GOAL_EXPERIMENTAL_SETTINGS };
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const piAutoCoordinator = Object.hasOwn(value, "piAutoCoordinator")
    ? Reflect.get(value, "piAutoCoordinator")
    : DEFAULT_GOAL_EXPERIMENTAL_SETTINGS.piAutoCoordinator;
  return typeof piAutoCoordinator === "boolean" ? { piAutoCoordinator } : undefined;
}
