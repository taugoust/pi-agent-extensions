import { withExtensionDefaults, readExtensionDefaults } from "../../shared/extension-defaults.js";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_GOAL_EXPERIMENTAL_SETTINGS,
  normalizeGoalExperimentalSettings,
  type GoalExperimentalSettings,
} from "./experimental-settings.ts";

export const GOAL_SETTINGS_FILE = "pi-goal.json";

export type ContinuationLimit = number | null;

export interface GoalSettings {
  rpc: {
    enabled: boolean;
  };
  experimental: GoalExperimentalSettings;
  continuationLimits: {
    automaticTurns: ContinuationLimit;
    noProgressTurns: ContinuationLimit;
  };
}

export const DEFAULT_GOAL_SETTINGS: GoalSettings = {
  rpc: { enabled: false },
  experimental: { ...DEFAULT_GOAL_EXPERIMENTAL_SETTINGS },
  continuationLimits: { automaticTurns: null, noProgressTurns: null },
};

export type GoalSettingsLoadResult =
  | { kind: "missing"; legacyExperimentalGoals: false }
  | { kind: "invalid"; reason: string }
  | { kind: "loaded"; settings: GoalSettings; legacyExperimentalGoals: boolean };

export type GoalSettingsLoadIssue = Extract<GoalSettingsLoadResult, { kind: "invalid" }>;

interface GoalSettingsSaveFileSystem {
  mkdirSync: typeof mkdirSync;
  writeFileSync: typeof writeFileSync;
  renameSync: typeof renameSync;
  rmSync: typeof rmSync;
}

export function normalizeGoalSettings(value: unknown): GoalSettings | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;

  const rpcValue = Object.hasOwn(value, "rpc") ? Reflect.get(value, "rpc") : undefined;
  if (
    rpcValue !== undefined &&
    (typeof rpcValue !== "object" || rpcValue === null || Array.isArray(rpcValue))
  ) {
    return undefined;
  }
  const rpcEnabled =
    rpcValue && Object.hasOwn(rpcValue, "enabled")
      ? Reflect.get(rpcValue, "enabled")
      : DEFAULT_GOAL_SETTINGS.rpc.enabled;
  if (typeof rpcEnabled !== "boolean") return undefined;

  const experimental = normalizeGoalExperimentalSettings(
    Object.hasOwn(value, "experimental") ? Reflect.get(value, "experimental") : undefined,
  );
  if (!experimental) return undefined;

  const continuationLimitsValue = Object.hasOwn(value, "continuationLimits")
    ? Reflect.get(value, "continuationLimits")
    : undefined;
  if (
    continuationLimitsValue !== undefined &&
    (typeof continuationLimitsValue !== "object" ||
      continuationLimitsValue === null ||
      Array.isArray(continuationLimitsValue))
  ) {
    return undefined;
  }
  const automaticTurns = continuationLimitsValue
    ? normalizeContinuationLimit(
        Reflect.get(continuationLimitsValue, "automaticTurns"),
        DEFAULT_GOAL_SETTINGS.continuationLimits.automaticTurns,
      )
    : DEFAULT_GOAL_SETTINGS.continuationLimits.automaticTurns;
  const noProgressTurns = continuationLimitsValue
    ? normalizeContinuationLimit(
        Reflect.get(continuationLimitsValue, "noProgressTurns"),
        DEFAULT_GOAL_SETTINGS.continuationLimits.noProgressTurns,
      )
    : DEFAULT_GOAL_SETTINGS.continuationLimits.noProgressTurns;
  if (automaticTurns === undefined || noProgressTurns === undefined) return undefined;

  return {
    rpc: { enabled: rpcEnabled },
    experimental,
    continuationLimits: { automaticTurns, noProgressTurns },
  };
}

function normalizeContinuationLimit(
  value: unknown,
  fallback: ContinuationLimit,
): ContinuationLimit | undefined {
  if (value === undefined) return fallback;
  if (value === null) return null;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function saveGoalSettings(
  settings: GoalSettings,
  settingsPath = join(getAgentDir(), GOAL_SETTINGS_FILE),
  overrides: Partial<GoalSettingsSaveFileSystem> = {},
) {
  const normalized = normalizeGoalSettings(settings);
  if (!normalized) throw new Error("Refusing to save invalid pi-goal settings.");

  let raw: Record<string, unknown> = {};
  try {
    const contents = readFileSync(settingsPath, "utf8");
    const parsed = JSON.parse(contents) as unknown;
    if (!normalizeGoalSettings(parsed)) {
      throw new Error(`${settingsPath}: invalid settings shape`);
    }
    raw = ownRecord(parsed) ?? {};
  } catch (error) {
    if (!isNodeError(error) || error.code !== "ENOENT") {
      throw new Error(`Cannot save invalid settings file: ${formatError(error)}`);
    }
  }

  const rpc = ownRecord(raw.rpc) ?? {};
  const experimental = ownRecord(raw.experimental) ?? {};
  const continuationLimits = ownRecord(raw.continuationLimits) ?? {};
  const document = `${JSON.stringify(
    {
      ...raw,
      rpc: { ...rpc, enabled: normalized.rpc.enabled },
      experimental: {
        ...experimental,
        piAutoCoordinator: normalized.experimental.piAutoCoordinator,
      },
      continuationLimits: {
        ...continuationLimits,
        automaticTurns: normalized.continuationLimits.automaticTurns,
        noProgressTurns: normalized.continuationLimits.noProgressTurns,
      },
    },
    null,
    2,
  )}\n`;
  const fs = { mkdirSync, writeFileSync, renameSync, rmSync, ...overrides };
  const temporaryPath = join(
    dirname(settingsPath),
    `.${basename(settingsPath)}.${randomUUID()}.tmp`,
  );
  try {
    fs.mkdirSync(dirname(settingsPath), { recursive: true });
    fs.writeFileSync(temporaryPath, document, { encoding: "utf8", flag: "wx" });
    fs.renameSync(temporaryPath, settingsPath);
  } finally {
    try {
      fs.rmSync(temporaryPath, { force: true });
    } catch {
      // Best-effort cleanup must not replace the save result.
    }
  }
}

export function readGoalSettings(
  settingsPath = join(getAgentDir(), GOAL_SETTINGS_FILE),
): GoalSettingsLoadResult {
  let contents: string;
  try {
    contents = readFileSync(settingsPath, "utf8");
  } catch (error: unknown) {
    if (isNodeError(error) && error.code === "ENOENT") {
      try {
        if (readExtensionDefaults("workflows").goal !== undefined) {
          const settings = normalizeGoalSettings(withExtensionDefaults("workflows", {}, "goal"));
          return settings
            ? { kind: "loaded", settings, legacyExperimentalGoals: false }
            : { kind: "invalid", reason: "Invalid defaults/workflows.json goal settings" };
        }
        return { kind: "missing", legacyExperimentalGoals: false };
      } catch (error) {
        return { kind: "invalid", reason: `defaults/workflows.json: ${formatError(error)}` };
      }
    }
    return { kind: "invalid", reason: `${settingsPath}: ${formatError(error)}` };
  }

  try {
    const parsed = JSON.parse(contents) as unknown;
    const settings = normalizeGoalSettings(withExtensionDefaults("workflows", parsed, "goal"));
    return settings
      ? { kind: "loaded", settings, legacyExperimentalGoals: hasLegacyExperimentalGoals(parsed) }
      : { kind: "invalid", reason: `${settingsPath}: invalid settings shape` };
  } catch (error: unknown) {
    return { kind: "invalid", reason: `${settingsPath}: ${formatError(error)}` };
  }
}

function hasLegacyExperimentalGoals(value: unknown) {
  const experimental = ownRecord(ownRecord(value)?.experimental);
  return experimental?.goals === true;
}

function ownRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function formatError(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
