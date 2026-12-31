import {
  agentSHRuntimeDisposition,
  classifyAgentSHStartup,
  isAgentSHChildProcess,
  type AgentSHRuntimeState,
  type AgentSHStartupClassification,
} from "../shared/agentsh-mode.js";

export type AdaptiveSupervisorState = AgentSHRuntimeState & {
  configured: boolean;
  active: boolean;
  status?: string;
  lastError?: string;
};

import type { AgentSHPiAPI } from "../sandbox/api.ts";
export type AdaptiveSubagentBridge = Pick<
  AgentSHPiAPI,
  "getSupervisorState" | "subagentAdapter" | "prepareNativeChild"
>;

export type AdaptiveSubagentBackend =
  | { kind: "native" }
  | { kind: "agentsh" }
  | { kind: "unavailable"; message: string };

/** Select once at tool execution time. Never bypass a selected full AgentSH boundary. */
export function selectSubagentBackend(
  bridge: AdaptiveSubagentBridge | undefined,
  startup: AgentSHStartupClassification = classifyAgentSHStartup(process.env),
  params: Record<string, unknown> = {},
  env: NodeJS.ProcessEnv = process.env,
): AdaptiveSubagentBackend {
  let state: AdaptiveSupervisorState | undefined;
  try {
    state =
      bridge && typeof bridge.getSupervisorState !== "function"
        ? { configured: true, active: false }
        : bridge?.getSupervisorState?.();
  } catch {
    state = { configured: true, active: false };
  }
  const disposition = agentSHRuntimeDisposition(startup, state);
  const nativeChildRequest =
    startup.kind === "full" &&
    disposition.protocol === "rest" &&
    Boolean(env.PI_TUI_AGENTSH_CHILD_LAUNCHER) &&
    env.PI_AUTO !== "1" &&
    !isAgentSHChildProcess(env) &&
    env.PI_AGENTSH_REMOTE !== "ssh" &&
    env.PI_AGENTSH_TARGET_KIND !== "ssh" &&
    !env.PI_AGENTSH_REMOTE_TARGET?.trim() &&
    nativeSubagentRequestSupported(params);
  if (disposition.kind === "full") {
    if (nativeChildRequest && bridge?.prepareNativeChild) return { kind: "native" };
    if (!nativeChildRequest && bridge?.subagentAdapter) return { kind: "agentsh" };
  }
  if (disposition.kind === "native" || disposition.kind === "guard-only") return { kind: "native" };

  const detail = state?.lastError
    ? `: ${state.lastError}`
    : state?.status
      ? ` (${state.status})`
      : "";
  return {
    kind: "unavailable",
    message:
      `AgentSH is configured but its subagent supervisor is unavailable${detail}. ` +
      `Native fallback is disabled`,
  };
}

export function adaptiveDispositionError(params: Record<string, unknown>): string | undefined {
  const hasAction = typeof params.action === "string" && params.action.trim() !== "";
  const hasDraftID = typeof params.draft_id === "string" && params.draft_id.trim() !== "";
  if (hasAction !== hasDraftID) return "Draft disposition requires both action and draft_id";
  if ((hasAction || hasDraftID) && params.mode !== "draft")
    return "Draft disposition requires mode=draft";
  return undefined;
}

export function nativeSubagentRequestSupported(params: Record<string, unknown>): boolean {
  return (!params.mode || params.mode === "shared") && !params.action && !params.draft_id;
}
