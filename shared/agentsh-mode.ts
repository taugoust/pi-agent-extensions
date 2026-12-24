export type AgentSHSupervisorProtocol = "mock-ndjson" | "rest" | "legacy-approval-ui" | "";
export type AgentSHStartupProtocol = AgentSHSupervisorProtocol | "permission-gate";
export type AgentSHStartupKind = "native" | "guard-only" | "full" | "conflict";

export type AgentSHStartupClassification = Readonly<{
  /**
   * Authority selected before extension startup. Full mode must never fall back to native side
   * effects.
   */
  kind: AgentSHStartupKind;
  /** Concrete transport selected by the startup environment, if one was supplied. */
  protocol: AgentSHStartupProtocol;
  /** True only when Pi is expected to start a local REST supervisor. */
  startSupervisor: boolean;
}>;

export type AgentSHRuntimeState = {
  configured?: unknown;
  active?: unknown;
  protocol?: unknown;
  source?: unknown;
  status?: unknown;
  lastError?: unknown;
};

export type AgentSHRuntimeDisposition = Readonly<{
  kind: "native" | "guard-only" | "full" | "unavailable";
  protocol: AgentSHStartupProtocol;
}>;

const FULL_STATUSES = new Set(["connecting", "connected", "pending"]);

function own(env: Record<string, string | undefined>, name: string): boolean {
  return Object.prototype.hasOwnProperty.call(env, name);
}

function value(env: Record<string, string | undefined>, name: string): string {
  return typeof env[name] === "string" ? env[name]!.trim() : "";
}

/**
 * Classify AgentSH once, before asynchronous extension startup.
 *
 * Permission Gate and the retired approval-only relay are deliberately limited
 * authority channels. Neither selects the full supervisor backend by itself.
 */
export function classifyAgentSHStartup(
  env: Record<string, string | undefined> = process.env,
): AgentSHStartupClassification {
  const startSupervisor = value(env, "PI_AGENTSH_ENABLE") === "1";
  const mockSupervisor = value(env, "PI_AGENTSH_MOCK_SUPERVISOR") !== "";
  const restSupervisor = value(env, "AGENTSH_SESSION_SUPERVISOR") !== "";
  const legacyApproval = value(env, "AGENTSH_APPROVAL_UI_SOCKET") !== "";
  // An empty Permission Gate marker is still a selected, malformed guard. Its
  // owner must claim it and fail closed rather than silently enabling legacy mode.
  const permissionGate = own(env, "AGENTSH_PERMISSION_GATE_SOCKET");

  const fullSelected =
    mockSupervisor ||
    restSupervisor ||
    startSupervisor ||
    value(env, "PI_SUPERVISED") === "1" ||
    value(env, "PI_AUTO") === "1" ||
    value(env, "PI_AGENTSH_REMOTE") === "ssh" ||
    value(env, "PI_AGENTSH_READ_MODE") === "supervised" ||
    value(env, "AGENTSH_CHILD_CAPABILITY") !== "";

  const protocol: AgentSHStartupProtocol = mockSupervisor
    ? "mock-ndjson"
    : restSupervisor || startSupervisor
      ? "rest"
      : legacyApproval
        ? "legacy-approval-ui"
        : permissionGate
          ? "permission-gate"
          : "";

  return {
    kind:
      fullSelected && permissionGate
        ? "conflict"
        : fullSelected
          ? "full"
          : protocol
            ? "guard-only"
            : "native",
    protocol,
    startSupervisor,
  };
}

/**
 * True in a Pi process that AgentSH started as a subagent of a supervised parent. The parent
 * owns approvals for the shared session, so the child doesn't poll them.
 */
export function isAgentSHChildProcess(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return value(env, "AGENTSH_CHILD_CAPABILITY") !== "";
}

/** Parent credentials. A native worker must never receive any of them. */
export const AGENTSH_PARENT_CREDENTIAL_ENV = [
  "AGENTSH_DETACHED_CONTROL_TOKEN",
  "AGENTSH_DETACHED_EVENT_TOKEN",
  "AGENTSH_SESSION_EVENT_TOKEN",
  "AGENTSH_APPROVAL_UI_SOCKET",
  "AGENTSH_PERMISSION_GATE_SOCKET",
  "PI_SUBAGENT_PERMISSION_TOKEN",
] as const;

/**
 * A native worker under full AgentSH must carry its supervisor identity and its own capability,
 * and no parent credential. Without them the worker would start with no guard.
 */
export function agentSHChildLaunchComplete(env: Record<string, string | undefined> = process.env) {
  return (
    AGENTSH_PARENT_CREDENTIAL_ENV.every((name) => env[name] === undefined) &&
    value(env, "AGENTSH_SESSION_SUPERVISOR") !== "" &&
    value(env, "AGENTSH_SESSION_ID") !== "" &&
    value(env, "AGENTSH_SESSION_SUPERVISOR_GENERATION") !== "" &&
    value(env, "AGENTSH_SESSION_SUPERVISOR_INCARNATION") !== "" &&
    value(env, "AGENTSH_CHILD_CAPABILITY") !== ""
  );
}

const CHILD_RUN_FAILURE_KEY = "__paeAgentSHChildRunFailureV1";

/**
 * Take the cause of the current run's AgentSH failure once. The worker reports it with the run, so
 * the parent shows a failed child and its cause instead of a cancelled one.
 */
export function takeAgentSHChildRunFailure(): string | undefined {
  const cause = (globalThis as any)[CHILD_RUN_FAILURE_KEY];
  delete (globalThis as any)[CHILD_RUN_FAILURE_KEY];
  return typeof cause === "string" ? cause : undefined;
}

/**
 * Fail an AgentSH subagent run that cannot reach the parent's supervisor. A clean exit would let
 * the parent report the child's tool refusals as a normal result, so record a failing exit code
 * and the cause, and stop the run. Returns false outside a subagent child.
 */
export function failAgentSHChildRun(
  reason: string,
  abort?: () => void,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!isAgentSHChildProcess(env)) return false;
  process.exitCode = 1;
  const detail =
    reason
      .trim()
      .slice(0, 500)
      .replace(/[.:;\s]+$/, "") || "its supervisor is unavailable";
  (globalThis as any)[CHILD_RUN_FAILURE_KEY] =
    `The subagent could not reach its AgentSH supervisor. ` +
    `${detail.charAt(0).toUpperCase()}${detail.slice(1)}.`;
  try {
    process.stderr.write(`AgentSH subagent cannot reach its supervisor: ${reason}\n`);
  } catch {
    // The exit code still fails the run.
  }
  try {
    abort?.();
  } catch {
    // Nothing is running to abort.
  }
  return true;
}

/** Return the protocol implemented by the sandbox supervisor client. */
export function agentSHSupervisorProtocol(
  startup: AgentSHStartupClassification,
): AgentSHSupervisorProtocol {
  return startup.protocol === "permission-gate" ? "" : startup.protocol;
}

function publishedProtocol(
  state: AgentSHRuntimeState | null | undefined,
): AgentSHStartupProtocol | "invalid" {
  if (!state) return "";
  if (state.protocol !== undefined) {
    if (
      state.protocol === "" ||
      state.protocol === "rest" ||
      state.protocol === "mock-ndjson" ||
      state.protocol === "legacy-approval-ui" ||
      state.protocol === "permission-gate"
    )
      return state.protocol;
    return "invalid";
  }

  // Compatibility with sandbox versions that predate the protocol field.
  if (state.source === "mock") return "mock-ndjson";
  if (state.source === "agentsh-env" || state.source === "agentsh-started") return "rest";
  if (state.source === "agentsh-approval-ui") return "legacy-approval-ui";
  return "";
}

function runtimeReady(state: AgentSHRuntimeState | null | undefined): boolean {
  if (state?.active !== true) return false;
  return typeof state.status !== "string" || FULL_STATUSES.has(state.status);
}

/**
 * Combine immutable startup intent with the sandbox's live state.
 *
 * `unavailable` is sticky for every selected full mode: callers must fail
 * closed instead of using a native backend. Limited guard-only protocols never
 * imply that commands, files, HTTP, direnv, SSH, PDF, or subagents are supervised.
 */
export function agentSHRuntimeDisposition(
  startup: AgentSHStartupClassification,
  state?: AgentSHRuntimeState | null,
): AgentSHRuntimeDisposition {
  if (state !== undefined && state !== null) {
    if (typeof state !== "object" || Array.isArray(state))
      return { kind: "unavailable", protocol: startup.protocol };
    if (state.configured !== undefined && typeof state.configured !== "boolean")
      return { kind: "unavailable", protocol: startup.protocol };
    if (state.active !== undefined && typeof state.active !== "boolean")
      return { kind: "unavailable", protocol: startup.protocol };
    if (state.status !== undefined && typeof state.status !== "string")
      return { kind: "unavailable", protocol: startup.protocol };
  }
  const published = publishedProtocol(state);
  if (published === "invalid") return { kind: "unavailable", protocol: "" };
  const protocolPublished = Boolean(
    state && Object.prototype.hasOwnProperty.call(state, "protocol"),
  );
  const protocol = published || (!protocolPublished ? startup.protocol : "");

  const fullProtocol = protocol === "rest" || protocol === "mock-ndjson";
  const limitedProtocol = protocol === "permission-gate" || protocol === "legacy-approval-ui";
  // configured/active without a protocol is an older full sandbox publication.
  const untypedFullState =
    published === "" && (state?.configured === true || state?.active === true);
  const legacyFullState = !protocolPublished && startup.protocol === "" && untypedFullState;
  const fullSelected =
    startup.kind === "full" || startup.kind === "conflict" || fullProtocol || untypedFullState;

  if (fullSelected) {
    if (limitedProtocol || (!fullProtocol && !legacyFullState) || !runtimeReady(state)) {
      return { kind: "unavailable", protocol };
    }
    return { kind: "full", protocol };
  }

  if (limitedProtocol || startup.kind === "guard-only") {
    return { kind: "guard-only", protocol: protocol || startup.protocol };
  }
  return { kind: "native", protocol: "" };
}
