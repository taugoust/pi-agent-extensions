import { redactCommandLine } from "../shared/redact-command.ts";

type JsonObject = Record<string, unknown>;

export type ExecError = {
  code?: string;
  message?: string;
  policy_rule?: string;
  [key: string]: unknown;
};

export type ExecOutcome = {
  command_started?: boolean;
  dispatch_state?: string;
  failure_kind?: string;
  retryable?: boolean;
  code?: string;
  message?: string;
  queue_duration_ms?: number;
  execution_duration_ms?: number;
  [key: string]: unknown;
};

export type NormalizedExecFailure = {
  commandStarted?: boolean;
  dispatchState?: string;
  failureKind?: string;
  retryable?: boolean;
  code?: string;
  message?: string;
  policyRule?: string;
  queueDurationMs?: number;
  executionDurationMs?: number;
  source: "top-level" | "nested" | "legacy" | "transport";
};

export type ExecResult = {
  exitCode?: number | null;
  signal?: string | null;
  stdout?: string;
  stderr?: string;
  normalizedFailure?: NormalizedExecFailure;
  [key: string]: unknown;
};

const LEGACY_PRE_EXEC_CODES = new Set([
  "E_COMMAND_NOT_STARTED",
  "E_COMMAND_START_FAILED",
  "E_PRE_EXEC_FAILED",
]);
const SEMANTIC_EXEC_CODES = new RegExp(
  "^(?:E_(?:COMMAND|EXEC|QUEUE|POLICY|APPROVAL|NETHELPER|PRE_EXEC|REQUEST|CANCEL|TIMEOUT)_" +
    "[A-Z0-9_]+)$",
);

function truncate(text: string, max = 1800) {
  return text.length <= max ? text : text.slice(0, max - 1) + "…";
}

function numericField(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function objectField(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

function redactSensitiveText(value: string) {
  return redactCommandLine(value)
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/-]+=*/gi, "$1 [REDACTED]")
    .replace(
      /([?&](?:access_token|api[_-]?key|key|token|secret|signature|sig|password)=)[^&#\s]*/gi,
      "$1[REDACTED]",
    )
    .replace(
      new RegExp(
        String.raw`(["']?(?:authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|` +
          String.raw`token|secret|credential|password)["']?\s*[:=]\s*)(["'])[^"'\r\n]*\2`,
        "gi",
      ),
      "$1$2[REDACTED]$2",
    )
    .replace(
      new RegExp(
        String.raw`\b(authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|` +
          String.raw`token|secret|credential|password)\s*[:=]\s*[^\s,;}&]+`,
        "gi",
      ),
      "$1=[REDACTED]",
    )
    .replace(
      new RegExp(
        String.raw`\b(sk-(?:live|test|proj)-[A-Za-z0-9_-]+|sk-ant-[A-Za-z0-9_-]+|` +
          String.raw`gh[opusr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|` +
          String.raw`AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16})\b`,
        "g",
      ),
      "[REDACTED]",
    );
}

function safeExecText(value: unknown, max = 1000) {
  if (typeof value !== "string") return undefined;
  const text = redactSensitiveText(
    value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").trim(),
  );
  return text ? truncate(text, max) : undefined;
}

function firstDefined(...values: unknown[]) {
  return values.find((value) => value !== undefined);
}

export function normalizeExecResult(result: JsonObject): ExecResult {
  const nestedResult = objectField(objectField(result.exec_response)?.result);
  const topOutcome = objectField(result.outcome);
  const nestedOutcome = objectField(nestedResult?.outcome);
  const topError = objectField(result.error);
  const nestedError = objectField(nestedResult?.error);
  const promoted = Boolean(
    topOutcome ||
    topError ||
    result.command_started !== undefined ||
    result.error_code !== undefined ||
    result.error_message !== undefined,
  );
  const typedNested = Boolean(nestedOutcome);

  const code = safeExecText(
    firstDefined(
      topOutcome?.code,
      topError?.code,
      result.error_code,
      nestedOutcome?.code,
      nestedError?.code,
    ),
    160,
  );
  const explicitCommandStarted = firstDefined(
    topOutcome?.command_started,
    result.command_started,
    nestedOutcome?.command_started,
  );
  const commandStartedValue =
    typeof explicitCommandStarted === "boolean"
      ? explicitCommandStarted
      : code && LEGACY_PRE_EXEC_CODES.has(code)
        ? false
        : undefined;
  const failureKind = safeExecText(
    firstDefined(topOutcome?.failure_kind, result.failure_kind, nestedOutcome?.failure_kind),
    80,
  );
  const message = safeExecText(
    firstDefined(
      topOutcome?.message,
      topError?.message,
      result.error_message,
      nestedOutcome?.message,
      nestedError?.message,
    ),
  );
  const dispatchState = safeExecText(
    firstDefined(topOutcome?.dispatch_state, result.dispatch_state, nestedOutcome?.dispatch_state),
    80,
  );
  const retryableValue = firstDefined(
    topOutcome?.retryable,
    result.retryable,
    nestedOutcome?.retryable,
  );
  const policyRule = safeExecText(
    firstDefined(topError?.policy_rule, nestedError?.policy_rule),
    240,
  );
  const hasFailure = Boolean(
    message || code || (failureKind && failureKind !== "none") || commandStartedValue === false,
  );
  const normalizedFailure: NormalizedExecFailure | undefined = hasFailure
    ? {
        commandStarted: commandStartedValue,
        dispatchState,
        failureKind,
        retryable: typeof retryableValue === "boolean" ? retryableValue : undefined,
        code,
        message,
        policyRule,
        queueDurationMs: numericField(
          firstDefined(
            topOutcome?.queue_duration_ms,
            result.queue_duration_ms,
            nestedOutcome?.queue_duration_ms,
          ),
        ),
        executionDurationMs: numericField(
          firstDefined(
            topOutcome?.execution_duration_ms,
            result.execution_duration_ms,
            nestedOutcome?.execution_duration_ms,
          ),
        ),
        source: promoted ? "top-level" : typedNested ? "nested" : "legacy",
      }
    : undefined;

  const stdout = String(result.stdout ?? nestedResult?.stdout ?? "");
  const stderr = String(result.stderr ?? nestedResult?.stderr ?? "");
  const explicitExit =
    numericField(result.exitCode) ??
    numericField(result.exit_code) ??
    numericField(nestedResult?.exit_code);
  const exitCode = explicitExit ?? (normalizedFailure ? 1 : 0);
  return { ...result, exitCode, stdout, stderr, normalizedFailure } as ExecResult;
}

export function recognizedSemanticExecFailure(result: JsonObject) {
  const nestedResult = objectField(objectField(result.exec_response)?.result);
  const outcomes = [objectField(result.outcome), objectField(nestedResult?.outcome)].filter(
    Boolean,
  ) as JsonObject[];
  if (
    outcomes.some(
      (outcome) =>
        typeof outcome.command_started === "boolean" &&
        typeof outcome.failure_kind === "string" &&
        outcome.failure_kind.length > 0 &&
        outcome.failure_kind.length <= 80,
    )
  )
    return true;
  const errors = [objectField(result.error), objectField(nestedResult?.error)].filter(
    Boolean,
  ) as JsonObject[];
  return errors.some(
    (error) => typeof error.code === "string" && SEMANTIC_EXEC_CODES.test(error.code),
  );
}

const NETWORK_HELPER_DOWN = /strict network enforcement is not ready|nethelper/i;

/**
 * What an AgentSH policy rule denied while a command ran, from the exec response's guidance.
 * An approval-related block is retryable and the approval prompt already names it.
 */
/**
 * The operation a policy rule or a denied approval blocked, for the denial line. An approval block
 * is retryable, because someone may still allow it. In a subagent the parent answered it already,
 * so `approvalDenied` names it too, unless the approval only timed out.
 */
export function execPolicyDenial(
  result: ExecResult,
  { approvalDenied = false }: { approvalDenied?: boolean } = {},
): string | undefined {
  const guidance =
    objectField(objectField(result.exec_response)?.guidance) ?? objectField(result.guidance);
  if (guidance?.blocked !== true) return undefined;
  const timedOut = /timed out/i.test(String(guidance.reason ?? ""));
  if (guidance.retryable === true && (!approvalDenied || timedOut)) return undefined;
  const what = [guidance.blocked_operation, guidance.blocked_target]
    .map((value) => safeExecText(value, 240))
    .filter(Boolean)
    .join(" ");
  const rule = safeExecText(guidance.policy_rule, 240);
  const message = blockedRuleMessage(result, guidance.policy_rule);
  const line = `${what || "an operation"}${rule ? ` (rule ${rule})` : ""}`;
  return message ? `${line}. ${message}` : line;
}

/** The blocking rule's own message, which says what to do instead. Redacted, on one line. */
function blockedRuleMessage(result: ExecResult, rule: unknown): string | undefined {
  const events =
    objectField(objectField(result.exec_response)?.events) ?? objectField(result.events);
  const blocked = Array.isArray(events?.blocked_operations) ? events.blocked_operations : [];
  // AgentSH's guidance describes the first blocked operation.
  const policy = objectField(objectField(blocked[0])?.policy);
  if (!policy || (rule !== undefined && policy.rule !== rule)) return undefined;
  return safeExecText(policy.message, 300)
    ?.replace(/\s+/g, " ")
    .replace(/[.\s]+$/, "");
}

/** Failures AgentSH causes on purpose, by their error text, with what to do instead. */
const AGENTSH_FAILURE_HINTS: ReadonlyArray<[RegExp, string]> = [
  [
    /ptrace: Operation not permitted|PTRACE_SEIZE failed|PTRACE_TRACEME|No permission to enable/,
    "ptrace, rr and perf are blocked under AgentSH. Use pi-unsafe for debugging.",
  ],
  [
    /Error connecting to agent: Permission denied/,
    "pi uses the SSH agent it found at start. Restart pi to pick up a new agent.",
  ],
  [
    /\bkill: .*No such process/,
    "Commands only see this session's processes. Use background_job to stop jobs.",
  ],
  [
    /error connecting to \/tmp\/tmux-/,
    "The tmux server is blocked under AgentSH. Use background_job instead.",
  ],
];

const LOOPBACK = String.raw`(?:localhost|127(?:\.\d{1,3}){3}|(?<![\w:])::1(?![\w:]))`;
// EPERM on a connect to a loopback address, as nc, curl -v, Go and Node print it. Connection
// refused is a closed port, not AgentSH.
const LOOPBACK_EPERM = new RegExp(
  String.raw`(?:connect to|connect fail for|dial tcp) \[?${LOOPBACK}.*operation not permitted|` +
    String.raw`connect EPERM \[?${LOOPBACK}`,
  "i",
);
const LOOPBACK_ADDRESS = new RegExp(LOOPBACK, "i");
// AgentSH's own words when a fetch or curl proxy refuses a listener it doesn't own.
const LOOPBACK_PROXY_REFUSAL = /refuses to connect to a local listener/;
const LOOPBACK_HINT =
  "Direct localhost connections are blocked under pi-supervised. " +
  "Ask the user for a host_service rule.";
const PASEO_HINT = "Controlling Paseo needs pi-unsafe.";

/** The Paseo daemon's default port, and the port of PASEO_HOST when the session sets one. */
function paseoPorts(): string[] {
  const configured = /:(\d{2,5})\s*$/.exec(process.env.PASEO_HOST ?? "")?.[1];
  return configured ? ["6767", configured] : ["6767"];
}

/** A `paseo` CLI call with a loopback --host, or a loopback connect to the daemon's port. */
function paseoTargeted(command: string) {
  const ports = paseoPorts().join("|");
  const portConnect = new RegExp(`${LOOPBACK}(?::|\\s+)(?:${ports})\\b`, "i");
  const cli = /(?:^|[\s;&|(`])paseo(?:\s|$)/.test(command);
  const host = `['"]?(?:[^\\s@'"]+@)?${LOOPBACK}`;
  const loopbackHost = new RegExp(`--host[=\\s]+${host}|PASEO_HOST=${host}`, "i");
  return portConnect.test(command) || (cli && loopbackHost.test(command));
}

/** Python's EPERM names no address, so the command or output must name a loopback one. */
function loopbackDenied(output: string, command: string) {
  if (LOOPBACK_EPERM.test(output) || LOOPBACK_PROXY_REFUSAL.test(output)) return true;
  return (
    /\[Errno 1\] Operation not permitted/.test(output) &&
    LOOPBACK_ADDRESS.test(`${command}\n${output}`)
  );
}

/**
 * One line for each failure in a command's output that AgentSH caused on purpose. The error texts
 * are matched in the output only, so a command that searches for them gets no hint.
 */
export function agentSHFailureHints(output: string, command = ""): string[] {
  const hints = AGENTSH_FAILURE_HINTS.filter(([pattern]) => pattern.test(output));
  const loopback = loopbackDenied(output, command);
  return [
    ...hints.map(([, hint]) => hint),
    ...(loopback ? [paseoTargeted(command) ? PASEO_HINT : LOOPBACK_HINT] : []),
  ];
}

/** True when AgentSH refused a command because its network helper is gone. */
export function networkHelperDown(failure: NormalizedExecFailure) {
  return (
    failure.failureKind === "pre_exec_enforcement" &&
    failure.commandStarted !== true &&
    NETWORK_HELPER_DOWN.test(`${failure.code ?? ""} ${failure.message ?? ""}`)
  );
}

export function execFailureText(failure: NormalizedExecFailure, exitCode: number) {
  const message = failure.message || failure.code || "AgentSH refused the command";
  switch (failure.failureKind) {
    case "queue_timeout":
      return (
        `Command was not executed: it timed out waiting in the AgentSH execution queue. ` +
        `${message}`
      );
    case "caller_cancellation":
      return failure.commandStarted === false
        ? `Command was not executed: the queued request was cancelled. ${message}`
        : `Command was cancelled after it started. ${message}`;
    case "command_timeout":
      return failure.commandStarted === false
        ? `Command was not executed: its deadline expired before start. ${message}`
        : `Command timed out after it started. ${message}`;
    case "policy_or_approval_denial":
      return (
        `Command was not executed: AgentSH policy or approval denied it. ${message} ` +
        `Don't retry it unchanged; work around it or report the denial.`
      );
    case "pre_exec_enforcement":
      return failure.commandStarted === true
        ? `Command started, but AgentSH enforcement cleanup failed. ` +
            `Side effects may have occurred and the command must not be replayed ` +
            `automatically. ${message}`
        : networkHelperDown(failure)
          ? "Command was not executed: the AgentSH network helper is not running. " +
            "Ask the user to run `pi-nethelper up`, then restart pi."
          : `Command was not executed: AgentSH pre-execution/helper enforcement failed. ${message}`;
    case "post_start_cleanup":
      return (
        `Command started, but AgentSH cleanup failed. Side effects may have occurred ` +
        `and the command must not be replayed automatically. ${message}`
      );
    case "request_validation":
    case "command_start":
      return `Command was not executed: ${message}`;
    case "child_exit":
      return `Command exited with code ${exitCode}${failure.message ? `: ${failure.message}` : ""}`;
    default:
      return failure.commandStarted === false ? `Command was not executed: ${message}` : message;
  }
}
