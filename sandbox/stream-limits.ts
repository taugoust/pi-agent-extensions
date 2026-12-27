import { sandboxSetting } from "./settings.js";

function configuredPositiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export const MAX_SUBAGENT_RESULT_BYTES = configuredPositiveInteger(
  sandboxSetting("PI_AGENTSH_SUBAGENT_RESULT_MAX_BYTES"),
  50 * 1024,
);
export const MAX_SUBAGENT_LINE_BYTES = 64 * 1024;
export const MAX_SUBAGENT_RELEVANT_LINE_BYTES = 4 * 1024 * 1024;
export const MAX_RETAINED_MESSAGES = 16;
export const MAX_RETAINED_CONTENT_PARTS = 16;
export const MAX_RETAINED_TEXT_BYTES = 4 * 1024;
export const MAX_RETAINED_TOOL_RESULT_BYTES = 4 * 1024;
export const MAX_RETAINED_COMPACTION_EVENTS = 16;
export const MAX_RETAINED_TOOLS = 16;
export const MAX_RETAINED_PATHS = 32;
export const MAX_PROTOCOL_DIAGNOSTICS = 8;
export const MAX_TOOL_PREVIEW_BYTES = 512;
export const MAX_DIAGNOSTIC_BYTES = 2 * 1024;
export const MAX_METADATA_BYTES = 1024;
export const MAX_LIVE_TOOL_STATUS_BYTES = 500;
