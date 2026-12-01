import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  mergeExtensionSettings,
  readExtensionDefaults,
  readPreferenceDocument,
} from "../shared/extension-defaults.js";
import { parseModelSelector } from "../shared/model-tiers.ts";

// Existing operator tunables only. Identity, capabilities, policy, enforcement,
// trusted recovery executables and model-visible authority stay environment-owned.
const fields = {
  PI_AGENTSH_CONNECT_TIMEOUT_MS: "connectTimeoutMs",
  PI_AGENTSH_START_TIMEOUT_MS: "startTimeoutMs",
  PI_AGENTSH_WATCH_RECONNECT_MS: "watchReconnectMs",
  PI_AGENTSH_RECONNECT_TIMEOUT_MS: "reconnectTimeoutMs",
  PI_AGENTSH_RECONNECT_INITIAL_MS: "reconnectInitialMs",
  PI_AGENTSH_RECOVERY_TRIGGER_MS: "recoveryTriggerMs",
  PI_AGENTSH_APPROVAL_POLL_MS: "approvalPollMs",
  PI_AGENTSH_TOOL_REQUEST_TIMEOUT_MS: "toolRequestTimeoutMs",
  PI_AGENTSH_APPROVAL_TIMEOUT_SLACK_MS: "approvalTimeoutSlackMs",
  PI_AGENTSH_COMMAND_EXECUTION_TIMEOUT_MS: "commandExecutionTimeoutMs",
  PI_AGENTSH_COMMAND_TRANSPORT_SLACK_MS: "commandTransportSlackMs",
  PI_AGENTSH_SUBAGENT_EXECUTION_TIMEOUT_MS: "subagentExecutionTimeoutMs",
  PI_AGENTSH_SUBAGENT_REQUEST_TIMEOUT_MS: "subagentRequestTimeoutMs",
  PI_AGENTSH_SUBAGENT_TRANSPORT_SLACK_MS: "subagentTransportSlackMs",
  PI_AGENTSH_SUBAGENT_TRANSPORT_TIMEOUT_MS: "subagentTransportTimeoutMs",
  PI_AGENTSH_SUBAGENT_RESULT_MAX_BYTES: "subagentResultMaxBytes",
  PI_AGENTSH_RECOVERY_TIMEOUT_MS: "recoveryTimeoutMs",
  PI_AGENTSH_APPROVAL_BELL: "approvalBell",
  PI_AGENTSH_DEBUG_REST_ERRORS: "debugRestErrors",
  // Automatic approval answers (see auto-approval.ts).
  PI_AGENTSH_AUTO_APPROVALS: "autoApprovals",
  PI_AGENTSH_CLASSIFIER_MODEL: "classifierModel",
  PI_AGENTSH_CLASSIFIER_FALLBACK_MODELS: "classifierFallbackModels",
  PI_AGENTSH_CLASSIFIER_TIMEOUT_MS: "classifierTimeoutMs",
  PI_AGENTSH_CLASSIFIER_PROMPT_FILE: "classifierPromptFile",
  PI_AGENTSH_CLASSIFIER_ENVIRONMENT_FILE: "classifierEnvironmentFile",
  PI_AGENTSH_CLASSIFIER_BLOCK_CATEGORIES_FILE: "classifierBlockCategoriesFile",
  PI_AGENTSH_CLASSIFIER_ALLOW_EXCEPTIONS_FILE: "classifierAllowExceptionsFile",
} as const;

const booleanFields = new Set(["approvalBell", "debugRestErrors", "autoApprovals"]);
// A tier, a model ID or provider/model, each with an optional :thinking suffix.
const modelSelector = (value: unknown) => {
  if (typeof value !== "string") return false;
  try {
    parseModelSelector(value);
    return true;
  } catch {
    return false;
  }
};

/**
 * Whether a sandbox.json value is valid for the field. Null classifierModel means the session
 * model. Null classifierPromptFile means the shipped prompt.
 */
export function validSandboxPreference(field: string, value: unknown): boolean {
  if (booleanFields.has(field)) return typeof value === "boolean";
  if (field === "classifierModel") return value === null || modelSelector(value);
  if (
    field === "classifierPromptFile" ||
    field === "classifierEnvironmentFile" ||
    field === "classifierBlockCategoriesFile" ||
    field === "classifierAllowExceptionsFile"
  )
    return value === null || (typeof value === "string" && value.trim() !== "");
  if (field === "classifierFallbackModels")
    return Array.isArray(value) && value.every(modelSelector);
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

let settings: Record<string, unknown> | undefined;
function preferences(): Record<string, unknown> {
  if (settings) return settings;
  const document = mergeExtensionSettings(
    readExtensionDefaults("sandbox"),
    readPreferenceDocument(join(getAgentDir(), "sandbox.json")),
  );
  for (const field of Object.values(fields)) {
    const value = document[field];
    if (value === undefined) continue;
    if (!validSandboxPreference(field, value))
      throw new Error(`Invalid sandbox ${field} preference`);
  }
  return (settings = document);
}

/** Existing environment overrides remain highest priority; no process.env mutation. */
export function sandboxSetting(name: string): string | undefined {
  const field = fields[name as keyof typeof fields];
  if (!field) return process.env[name];
  const value = preferences()[field];
  if (process.env[name] !== undefined) return process.env[name];
  return value === undefined || value === null
    ? undefined
    : typeof value === "boolean"
      ? value
        ? "1"
        : "0"
      : Array.isArray(value)
        ? value.join(",")
        : String(value);
}
