import {
  classifyAgentSHStartup,
  type AgentSHStartupClassification,
} from "../../shared/agentsh-mode.ts";

export interface GoalExperimentalSettings {
  piAutoCoordinator: boolean;
}

export const DEFAULT_GOAL_EXPERIMENTAL_SETTINGS: GoalExperimentalSettings = {
  piAutoCoordinator: false,
};

/**
 * New Goals run in a Pi Auto VM when the setting is on or the session is fully supervised, since
 * native Goals cannot run under full supervision. Explicit entry pins are the caller's concern.
 */
export function goalDefaultsToPiAuto(
  settings: Partial<GoalExperimentalSettings> | undefined,
  startup: AgentSHStartupClassification = classifyAgentSHStartup(process.env),
): boolean {
  return settings?.piAutoCoordinator === true || startup.kind === "full";
}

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
