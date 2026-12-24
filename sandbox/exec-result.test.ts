import assert from "node:assert/strict";
import * as execResultModule from "./exec-result.js";
import {
  agentSHFailureHints,
  execFailureText,
  execPolicyDenial,
  normalizeExecResult,
  recognizedSemanticExecFailure,
  type ExecError,
  type ExecOutcome,
  type ExecResult,
  type NormalizedExecFailure,
} from "./exec-result.js";

assert.deepEqual(Object.keys(execResultModule).sort(), [
  "agentSHFailureHints",
  "execFailureText",
  "execPolicyDenial",
  "networkHelperDown",
  "normalizeExecResult",
  "recognizedSemanticExecFailure",
]);

const exportedTypeFixtures: {
  error: ExecError;
  outcome: ExecOutcome;
  result: ExecResult;
  failure: NormalizedExecFailure;
} = {
  error: { code: "E_TEST", message: "typed error", policy_rule: "test-rule" },
  outcome: { command_started: false, failure_kind: "request_validation" },
  result: { exitCode: 1, stdout: "", stderr: "" },
  failure: { source: "transport", failureKind: "transport_ambiguity" },
};
assert.equal(exportedTypeFixtures.failure.source, "transport");

// Promoted fields win independently over nested compatibility fields, while
// absent promoted values still fall through. Diagnostic text remains bounded,
// control-safe, and redacted.
{
  const normalized = normalizeExecResult({
    marker: "preserved",
    stdout: "top stdout",
    stderr: 7,
    exit_code: 127,
    command_started: true,
    outcome: {
      command_started: false,
      dispatch_state: "not\u0001dispatched",
      failure_kind: "pre_exec_enforcement",
      retryable: false,
      code: "E_NETHELPER_UNAVAILABLE",
      message: "helper failed token=top-secret",
      queue_duration_ms: 12,
    },
    error: {
      code: "E_LOWER_PRIORITY",
      message: "lower-priority message",
      policy_rule: "network api_key=policy-secret",
    },
    exec_response: {
      result: {
        stdout: "nested stdout",
        stderr: "nested stderr",
        exit_code: 3,
        outcome: {
          command_started: true,
          dispatch_state: "started",
          failure_kind: "child_exit",
          retryable: true,
          code: "E_WRONG_NESTED",
          message: "wrong nested message",
          execution_duration_ms: 34,
        },
        error: { code: "E_WRONG_ERROR", message: "wrong nested error", policy_rule: "wrong-rule" },
      },
    },
  });

  assert.equal(normalized.marker, "preserved");
  assert.equal(normalized.exitCode, 127);
  assert.equal(normalized.stdout, "top stdout");
  assert.equal(normalized.stderr, "7");
  assert.deepEqual(normalized.normalizedFailure, {
    commandStarted: false,
    dispatchState: "not dispatched",
    failureKind: "pre_exec_enforcement",
    retryable: false,
    code: "E_NETHELPER_UNAVAILABLE",
    message: "helper failed token=[REDACTED]",
    policyRule: "network api_key=[REDACTED]",
    queueDurationMs: 12,
    executionDurationMs: 34,
    source: "top-level",
  });
  assert.ok(!JSON.stringify(normalized.normalizedFailure).includes("top-secret"));
  assert.ok(!JSON.stringify(normalized.normalizedFailure).includes("policy-secret"));
  assert.ok(!JSON.stringify(normalized.normalizedFailure).includes("wrong nested"));
}

// Nested typed outcomes, legacy nested errors, and narrow legacy pre-exec codes
// retain their existing source and command-start evidence.
{
  const nested = normalizeExecResult({
    exec_response: {
      result: {
        stdout: "nested stdout",
        stderr: "nested stderr",
        outcome: {
          command_started: true,
          dispatch_state: "started",
          failure_kind: "child_exit",
          retryable: false,
          execution_duration_ms: 9,
        },
      },
    },
  });
  assert.equal(nested.exitCode, 1, "typed failure should retain the failure exit fallback");
  assert.equal(nested.stdout, "nested stdout");
  assert.equal(nested.stderr, "nested stderr");
  assert.deepEqual(nested.normalizedFailure, {
    commandStarted: true,
    dispatchState: "started",
    failureKind: "child_exit",
    retryable: false,
    code: undefined,
    message: undefined,
    policyRule: undefined,
    queueDurationMs: undefined,
    executionDurationMs: 9,
    source: "nested",
  });

  const legacy = normalizeExecResult({
    exec_response: {
      result: {
        exit_code: 127,
        stdout: "legacy stdout",
        error: { code: "E_COMMAND_FAILED", message: "legacy child returned 127" },
      },
    },
  });
  assert.equal(legacy.exitCode, 127);
  assert.equal(legacy.normalizedFailure?.source, "legacy");
  assert.equal(legacy.normalizedFailure?.commandStarted, undefined);
  assert.equal(legacy.normalizedFailure?.message, "legacy child returned 127");

  for (const code of ["E_COMMAND_NOT_STARTED", "E_COMMAND_START_FAILED", "E_PRE_EXEC_FAILED"]) {
    const preExec = normalizeExecResult({ exec_response: { result: { error: { code } } } });
    assert.equal(preExec.exitCode, 1, code);
    assert.equal(preExec.normalizedFailure?.source, "legacy", code);
    assert.equal(preExec.normalizedFailure?.commandStarted, false, code);
  }
}

// Successful and malformed numeric fields keep the exact output/exit fallback
// rules, including failure_kind="none" not creating a failure by itself.
{
  const success = normalizeExecResult({
    marker: true,
    exitCode: Number.NaN,
    exit_code: Number.POSITIVE_INFINITY,
    outcome: { command_started: true, failure_kind: "none" },
    exec_response: { result: { exit_code: 5, stdout: 42, stderr: false } },
  });
  assert.equal(success.exitCode, 5);
  assert.equal(success.stdout, "42");
  assert.equal(success.stderr, "false");
  assert.equal(success.normalizedFailure, undefined);

  const empty = normalizeExecResult({});
  assert.equal(empty.exitCode, 0);
  assert.equal(empty.stdout, "");
  assert.equal(empty.stderr, "");
  assert.equal(empty.normalizedFailure, undefined);
}

// Each normalized diagnostic field retains its original bound.
{
  const bounded = normalizeExecResult({
    outcome: {
      command_started: false,
      dispatch_state: "d".repeat(100),
      failure_kind: "f".repeat(100),
      code: "E_" + "C".repeat(200),
      message: "m".repeat(1100),
    },
    error: { policy_rule: "p".repeat(300) },
  }).normalizedFailure;
  assert.equal(bounded?.dispatchState?.length, 80);
  assert.equal(bounded?.failureKind?.length, 80);
  assert.equal(bounded?.code?.length, 160);
  assert.equal(bounded?.message?.length, 1000);
  assert.equal(bounded?.policyRule?.length, 240);
  for (const value of [
    bounded?.dispatchState,
    bounded?.failureKind,
    bounded?.code,
    bounded?.message,
    bounded?.policyRule,
  ]) {
    assert.ok(value?.endsWith("…"));
  }
}

const semanticCases: Array<{ name: string; result: Record<string, unknown>; expected: boolean }> = [
  {
    name: "top-level typed outcome",
    result: { outcome: { command_started: false, failure_kind: "queue_timeout" } },
    expected: true,
  },
  {
    name: "nested typed outcome",
    result: {
      exec_response: { result: { outcome: { command_started: true, failure_kind: "child_exit" } } },
    },
    expected: true,
  },
  {
    name: "top-level semantic error code",
    result: { error: { code: "E_NETHELPER_UNAVAILABLE" } },
    expected: true,
  },
  {
    name: "nested semantic error code",
    result: { exec_response: { result: { error: { code: "E_COMMAND_START_FAILED" } } } },
    expected: true,
  },
  {
    name: "outcome without command-start evidence",
    result: { outcome: { failure_kind: "queue_timeout" } },
    expected: false,
  },
  {
    name: "empty failure kind",
    result: { outcome: { command_started: false, failure_kind: "" } },
    expected: false,
  },
  {
    name: "oversized failure kind",
    result: { outcome: { command_started: false, failure_kind: "x".repeat(81) } },
    expected: false,
  },
  {
    name: "unrecognized error namespace",
    result: { error: { code: "E_POST_START_CLEANUP" } },
    expected: false,
  },
  {
    name: "array-shaped protocol fields",
    result: { outcome: [], error: [{ code: "E_COMMAND_FAILED" }] },
    expected: false,
  },
];

for (const testCase of semanticCases) {
  assert.equal(recognizedSemanticExecFailure(testCase.result), testCase.expected, testCase.name);
}

// A missing network helper tells the agent what the user has to do.
{
  const text = execFailureText(
    {
      commandStarted: false,
      failureKind: "pre_exec_enforcement",
      message: "strict network enforcement is not ready; command was not executed: stat helper",
    } as any,
    127,
  );
  assert.ok(text.includes("pi-nethelper up"));
  assert.ok(!text.includes("stat helper"));
}

// A unix socket connect denied by the default rule names the rule and the redacted socket path.
{
  const line = execPolicyDenial({
    exitCode: 2,
    stdout: "",
    stderr: "Error connecting to agent: Permission denied",
    exec_response: {
      guidance: {
        status: "blocked",
        blocked: true,
        policy_rule: "default-deny-unix",
        blocked_operation: "connect",
        blocked_target: "/run/user/1000/token=top-secret/ssh",
      },
    },
  } as any);
  assert.ok(line?.includes("default-deny-unix"));
  assert.ok(line?.includes("/run/user/1000/"));
  assert.ok(!line?.includes("top-secret"));
}

// A subagent learns from AgentSH that the parent denied its approval. A timeout isn't a denial.
{
  const blocked = (reason: string) => ({
    exitCode: 126,
    stdout: "",
    stderr: "git: Permission denied",
    exec_response: {
      guidance: {
        blocked: true,
        retryable: true,
        reason,
        policy_rule: "approve-network-copy",
        blocked_operation: "execve",
        blocked_target: "/nix/store/x-git/bin/git",
      },
    },
  });
  const denied = blocked("blocked by policy (rule=approve-network-copy)");
  assert.equal(execPolicyDenial(denied), undefined);
  const line = execPolicyDenial(denied, { approvalDenied: true });
  assert.ok(line?.includes("approve-network-copy") && line.includes("/nix/store/x-git/bin/git"));
  const timedOut = blocked("nested execve approval timed out");
  assert.equal(execPolicyDenial(timedOut, { approvalDenied: true }), undefined);
}

// A blocking rule's message says what to do instead. It stays on the one redacted line.
{
  const line = execPolicyDenial({
    exitCode: 1,
    stdout: "",
    stderr: "",
    exec_response: {
      guidance: {
        blocked: true,
        policy_rule: "deny-gh-token-read",
        blocked_operation: "open",
        blocked_target: "/home/u/.config/gh/hosts.yml",
      },
      events: {
        blocked_operations: [
          {
            policy: {
              rule: "deny-gh-token-read",
              message: "Use the normal credential helper (git push, gh)\ninstead. token=ghp_secret",
            },
          },
        ],
      },
    },
  });
  assert.ok(line?.includes("Use the normal credential helper (git push, gh)"));
  assert.ok(!line.includes("\n") && !line.includes("ghp_secret"));
}

// gdb, rr, strace and perf failures under AgentSH point to pi-unsafe. Other failures don't.
{
  for (const output of [
    "warning: ptrace: Operation not permitted\nDuring startup program exited with code 127.",
    "[FATAL src/Task.cc:3840:spawn() errno: EPERM] PTRACE_SEIZE failed for tid 38",
    "PTRACE_TRACEME: Operation not permitted",
    "No permission to enable task-clock event.",
  ])
    assert.equal(agentSHFailureHints(output).length, 1, output);
  assert.deepEqual(agentSHFailureHints("cc: error: no input files"), []);
}

// An SSH agent, a PID outside the session and the tmux server each get their own hint.
{
  const hints = [
    "Error connecting to agent: Permission denied",
    "bash: line 1: kill: (4242) - No such process",
    "error connecting to /tmp/tmux-1000/default (Permission denied)",
  ].map((output) => agentSHFailureHints(output));
  assert.ok(hints.every((hint) => hint.length === 1));
  assert.equal(new Set(hints.flat()).size, 3);
}

// EPERM on a loopback connect points to a host_service rule. A refused connection doesn't.
{
  const hint = (output: string, command = "") => agentSHFailureHints(output, command).length;
  assert.equal(hint("nc: connect to 127.0.0.1 port 8080 (tcp) failed: Operation not permitted"), 1);
  assert.equal(
    hint("nc: connect to localhost (::1) port 8080 (tcp) failed: Operation not permitted"),
    1,
  );
  assert.equal(
    hint("* connect to 127.0.0.1 port 8080 from 0.0.0.0 port 0 failed: Operation not permitted"),
    1,
  );
  assert.equal(hint("connect EPERM 127.0.0.1:3000"), 1);
  assert.equal(
    hint(
      "urllib.error.URLError: <urlopen error [Errno 1] Operation not permitted>",
      "python3 -c 'import urllib.request; urllib.request.urlopen(\"http://localhost:8080/\")'",
    ),
    1,
  );
  assert.equal(hint("nc: connect to 127.0.0.1 port 1 (tcp) failed: Connection refused"), 0);
  assert.equal(hint("nc: connect to 10.0.0.1 port 80 (tcp) failed: Operation not permitted"), 0);
  assert.equal(
    hint("PermissionError: [Errno 1] Operation not permitted: '/etc/x'", "python3 x.py"),
    0,
  );
}

// A loopback denial aimed at the Paseo daemon gets the Paseo hint, not the generic loopback one.
{
  const hint = (output: string, command: string) => agentSHFailureHints(output, command);
  const loopback = hint("connect EPERM 127.0.0.1:8080", "curl http://127.0.0.1:8080/");
  assert.equal(loopback.length, 1);
  for (const [output, command] of [
    ["Error: connect EPERM 127.0.0.1:6767", "paseo --host 127.0.0.1:6767 agent ls"],
    ["Error: connect EPERM 127.0.0.1:6767", "paseo --host=localhost agent ls"],
    ["Error: connect EPERM 127.0.0.1:6767", "paseo --host me@localhost:6767 ls"],
    [
      "curl: (7) Failed to connect to 127.0.0.1 port 6767 after 0 ms: Operation not permitted",
      "curl -s http://127.0.0.1:6767/api/status",
    ],
  ] as const) {
    const paseo = hint(output, command);
    assert.equal(paseo.length, 1, command);
    assert.notDeepEqual(paseo, loopback, command);
  }
  // The proxy refusal names no address, but it is still AgentSH's loopback denial.
  assert.deepEqual(
    hint(
      "proxy refuses to connect to a local listener that this session does not own",
      "curl http://localhost:8080/",
    ),
    loopback,
  );
  // A Paseo command without a loopback target, or a refused connection, gets no hint.
  assert.deepEqual(hint("paseo 0.22.0", "paseo --version"), []);
  assert.deepEqual(
    hint("Error: connect ECONNREFUSED 127.0.0.1:6767", "paseo --host 127.0.0.1:6767 ls"),
    [],
  );
}

console.log("sandbox exec result checks passed");
