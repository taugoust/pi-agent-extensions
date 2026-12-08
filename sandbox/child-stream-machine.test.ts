import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  step,
  type StreamState,
  type CollectionState,
  type CollectionEvent,
} from "./child-stream-machine.js";
import { createSubagentStreamState, MAX_SUBAGENT_LINE_BYTES } from "./subagent-stream.js";

const initial = (data = {}): StreamState => createSubagentStreamState({ label: "worker", ...data });
const frame = (state: StreamState, event: unknown) => {
  const before = structuredClone(state);
  const observed = structuredClone(event);
  const next = step(state, { type: "line", line: JSON.stringify(event) });
  assert.deepEqual(state, before);
  assert.deepEqual(event, observed);
  assert.deepEqual(next, step(state, { type: "line", line: JSON.stringify(event) }));
  return next;
};
const assistant = (text: string, extra = {}) => ({
  role: "assistant",
  content: [{ type: "text", text }],
  ...extra,
});
function collection(): CollectionState {
  return { streams: new Map(), order: [], rawResults: new Map() };
}
function supervisor(
  state: CollectionState,
  message: Record<string, any>,
  mode: "single" | "parallel" | "chain" = "single",
  defaults = {},
) {
  const event: CollectionEvent = {
    type: "supervisor",
    message,
    mode,
    defaults,
    contextWindows: new Map([
      [undefined, 100],
      ["model", 200],
      ["", 300],
    ]),
  };
  const before = structuredClone(state);
  const observed = structuredClone(event);
  const next = step(state, event);
  assert.deepEqual(state, before);
  assert.deepEqual(event, observed);
  assert.ok(!("rejected" in next));
  return next;
}
const only = (state: CollectionState) => state.streams.get(state.order[0])!;

// Initial normalization is a reducer transition, not a second shell initializer.
{
  const seed = initial();
  const next = step(seed, {
    type: "initialize",
    initial: {
      label: " normalized ",
      child: 2,
      activeMessageIndex: 9,
      usage: { output: 4 },
      messages: [assistant("kept")],
      compaction: { active: true, count: 2, events: [] },
    },
  });
  assert.equal(seed.label, "worker");
  assert.equal(next.label, "normalized");
  assert.equal(next.child, 2);
  assert.equal(next.activeMessageIndex, undefined);
  assert.equal(next.usage.output, 4);
  assert.equal(next.compaction?.active, true);
}

// Live assistant identity is reconciled in place until the final message ends it.
{
  let state = initial();
  state = frame(state, { type: "message_start", message: assistant("a") });
  assert.equal(state.activeMessageIndex, 0);
  state = frame(state, { type: "message_update", message: assistant("ab") });
  assert.equal(state.messages.length, 1);
  assert.equal(state.liveText, "ab");
  const before = structuredClone(state);
  const event = {
    type: "message_end",
    message: assistant("abc", {
      model: "model",
      stopReason: "stop",
      usage: { input: 2, output: 3, totalTokens: 7, cost: { total: 0.1 } },
    }),
  };
  state = frame(state, event);
  assert.deepEqual(before.messages[0].content, [{ type: "text", text: "ab" }]);
  assert.equal(state.activeMessageIndex, undefined);
  assert.equal(state.messages.length, 1);
  assert.equal(state.usage.turns, 1);
  assert.equal(state.usage.input, 2);
  assert.equal(state.usage.output, 3);
  assert.equal(state.usage.contextTokens, 7);
  assert.equal(state.usage.cost, 0.1);
  assert.equal(state.model, "model");
  assert.equal(state.stopReason, "stop");
  state = frame(state, {
    type: "tool_result_end",
    message: {
      role: "toolResult",
      toolCallId: "call",
      content: [{ type: "text", text: "result" }],
    },
  });
  assert.equal(state.lastToolResult, "result");
  assert.equal(state.messages.length, 2);
  for (let i = 0; i < 20; i++)
    state = frame(state, { type: "message_end", message: assistant(`${i}`) });
  assert.equal(state.messages.length, 16);
  assert.equal(state.usage.turns, 21);
  state = frame(state, { type: "message_update", message: { role: "user", content: "ignore" } });
  assert.equal(state.messages.length, 16);
  state = frame(state, {
    type: "message_update",
    assistantMessageEvent: { partial: assistant("partial") },
  });
  assert.equal(state.liveText, "partial");
  state = frame(state, {
    type: "message_end",
    message: assistant("", {
      content: [{ type: "toolCall", name: "read", arguments: { path: "/a" } }],
    }),
  });
  assert.equal(state.lastToolCall?.name, "read");
}

// Live tools, result-only tools, tool errors, file evidence and bounded retention.
{
  let state = initial();
  state = frame(state, { type: "tool_execution_start", toolName: "read", args: { path: "/a" } });
  assert.ok(state.toolStatus);
  assert.ok(state.liveToolStatus);
  assert.equal(state.lastToolCall?.name, "read");
  assert.equal(state.lastToolCall?.args.path, "/a");
  state = frame(state, {
    type: "tool_execution_update",
    partialResult: { content: [{ type: "text", text: "partial" }] },
  });
  assert.equal(state.lastToolResult, "partial");
  state = frame(state, { type: "tool_execution_update", partialResult: {} });
  assert.equal(state.lastToolResult, "partial");
  state = frame(state, { type: "tool_execution_end", result: "done" });
  assert.equal(state.toolStatus, undefined);
  assert.ok(state.liveToolStatus);
  assert.deepEqual(state.readFiles, ["/a"]);
  assert.equal(state.completedTools[0].resultPreview, "done");
  for (const name of ["write", "edit"]) {
    state = frame(state, {
      type: "tool_execution_end",
      toolName: name,
      args: { path: "/b" },
      result: "ok",
    });
  }
  assert.deepEqual(state.modifiedFiles, ["/b"]);
  state = frame(state, {
    type: "tool_execution_end",
    toolName: "bash",
    isError: true,
    result: "failed",
  });
  assert.equal(state.liveToolStatus, undefined);
  assert.equal(state.completedTools.at(-1)?.isError, true);
  assert.ok(state.prefix.length > 0);
  state = frame(state, {
    type: "tool_execution_start",
    toolName: "bash",
    args: { command: "true" },
  });
  state = frame(state, { type: "message_update", message: assistant("") });
  assert.ok(state.liveToolStatus);
  state = frame(state, { type: "message_update", message: assistant("answer") });
  assert.equal(state.liveToolStatus, undefined);
  for (let i = 0; i < 40; i++)
    state = frame(state, { type: "tool_execution_end", toolName: "read", args: { path: `/${i}` } });
  assert.equal(state.completedTools.length, 16);
  assert.equal(state.readFiles.length, 32);
  assert.equal(frame(initial(), { type: "tool_execution_end" }).lastToolCall?.name, "unknown");
}

// Compaction success, abort, retry and failure retain the same bounded history.
{
  let state = initial();
  state = frame(state, {
    type: "compaction_end",
    reason: "manual",
    result: { tokensBefore: 20, estimatedTokensAfter: 5 },
    aborted: false,
  });
  assert.equal(state.compaction?.active, false);
  assert.equal(state.compaction?.count, 0);
  for (const reason of ["threshold", "overflow", "manual"]) {
    const prior = structuredClone(state);
    state = frame(state, { type: "compaction_start", reason });
    assert.equal(state.compaction?.active, true);
    assert.equal(state.compaction?.reason, reason);
    assert.equal(state.compaction?.aborted, undefined);
    assert.equal(state.compaction?.willRetry, undefined);
    assert.equal(state.compaction?.errorMessage, undefined);
    assert.notEqual(state.compaction, prior.compaction);
    state = frame(state, {
      type: "compaction_end",
      aborted: true,
      willRetry: true,
      errorMessage: "failed",
    });
    assert.equal(state.compaction?.active, false);
    assert.equal(state.compaction?.reason, reason);
    assert.equal(state.compaction?.lastResult, undefined);
    assert.equal(state.compaction?.aborted, true);
    assert.equal(state.compaction?.willRetry, true);
    assert.ok(state.compaction?.errorMessage);
  }
  assert.equal(state.compaction?.count, 3);
  for (let i = 0; i < 20; i++)
    state = frame(state, { type: "compaction_start", reason: "private" });
  assert.equal(state.compaction?.events.length, 16);
  assert.equal(state.compaction?.reason, undefined);
}

// Malformed and unknown frames, ignored aggregates, bounded framing and EOF.
{
  let state = initial();
  state = step(state, { type: "line", line: "plain" });
  assert.equal(state.protocolDiagnostics[0].kind, "malformed_line");
  assert.equal(state.rawText, "plain\n");
  state = frame(state, { type: "unknown" });
  assert.equal(state.protocolDiagnostics.at(-1)?.kind, "unknown_event");
  assert.equal(state.lastEvent?.type, "unknown");
  state = frame(state, {});
  assert.equal(state.protocolDiagnostics.at(-1)?.kind, "unknown_event");
  const long = "x".repeat(MAX_SUBAGENT_LINE_BYTES + 100);
  state = frame(state, { type: "agent_end", messages: [assistant(long)] });
  assert.equal(state.sawPiJsonStdout, false);
  state = frame(state, { type: "turn_end", messages: [assistant(long)] });
  assert.equal(state.messages.length, 0);
  state = step(state, { type: "line", line: long });
  assert.equal(state.protocolDiagnostics.at(-1)?.kind, "oversized_line");
  state = step(state, { type: "decoded", lines: [], buffer: long });
  assert.equal(state.stdoutDiscardingOversizeLine, true);
  state = step(state, { type: "decoded", lines: [], buffer: "remainder" });
  assert.equal(state.stdoutBuffer, "");
  state = step(state, {
    type: "decoded",
    lines: ["discard", '{"type":"agent_settled"}'],
    buffer: "tail",
  });
  assert.equal(state.stdoutDiscardingOversizeLine, false);
  assert.equal(state.protocolSettled, true);
  state = step(state, { type: "eof", lines: ["tail"] });
  assert.equal(state.stdoutBuffer, "");
  state = step(state, { type: "decoded", lines: [], buffer: long });
  state = step(state, { type: "eof", lines: ['{"type":"compaction_start"}'] });
  assert.equal(state.stdoutDiscardingOversizeLine, false);
  assert.equal(state.compaction, undefined);
  state = step(state, {
    type: "decoded",
    lines: [],
    buffer: `{"type":"agent_end","data":"${long}`,
  });
  assert.equal(state.stdoutDiscardingOversizeLine, true);
  state = step(state, { type: "eof", lines: [] });
  for (const type of [
    "session",
    "agent_start",
    "agent_end",
    "turn_start",
    "turn_end",
    "message_start",
    "tool_result_end",
  ]) {
    const next = frame(state, { type });
    assert.equal(next.lastEvent?.type, type);
  }
  state = step(state, { type: "raw", text: "stderr", stderr: true });
  assert.equal(state.stderr, "stderr");
  state = step(state, { type: "raw", text: "message" });
  assert.equal(state.stderr, "stderr");
  state = step(state, { type: "prefix", text: "prefix" });
  assert.ok(state.prefix.length > 0);
  for (let i = 0; i < 10; i++) state = step(state, { type: "line", line: "invalid" });
  assert.equal(state.protocolDiagnostics.length, 8);
}

// Authoritative result evidence and protocol failures are not display-only decisions.
{
  let state = frame(initial(), {
    type: "message_end",
    message: assistant("answer", { stopReason: "stop" }),
  });
  state = frame(state, { type: "agent_settled" });
  state = step(state, {
    type: "result",
    label: "worker",
    result: {
      exit_code: 0,
      final: "answer",
      protocol_settled: true,
      stdout_truncated: true,
      stdout_total_bytes: 123,
      model_stop_reason: "stop",
      stderr: "err",
      protocol_diagnostics: [{ kind: "oversized_line", event: "agent_end", bytes: 42 }],
    },
  });
  assert.equal(state.terminal?.state, "completed");
  assert.equal(state.final, "answer");
  assert.equal(state.liveText, "");
  assert.equal(state.stdoutTotalBytes, 123);
  assert.equal(state.stdoutTruncated, true);
  assert.equal(state.stderr, "err");
  assert.equal(state.protocolDiagnostics.at(-1)?.kind, "oversized_line");
  const unfinished = frame(initial(), { type: "agent_start" });
  const failed = step(unfinished, { type: "result", result: { exitCode: 0, final: "untrusted" } });
  assert.equal(failed.terminal?.state, "failed");
  assert.equal(failed.terminal?.failureKind, "protocol");
  assert.equal(failed.final, undefined);
  const modelFailure = frame(initial(), {
    type: "message_end",
    message: assistant("", { stopReason: "error", errorMessage: "model failed" }),
  });
  const bad = step(modelFailure, { type: "result", result: { exitCode: 0 } });
  assert.equal(bad.terminal?.failureKind, "model");
  const empty = step(initial(), { type: "result", result: {} });
  assert.equal(empty.exitCode, 1);
  const nonfinite = step(initial(), {
    type: "result",
    result: { exit_code: Infinity, error: "failure" },
  });
  assert.equal(nonfinite.exitCode, 1);
  const alternate = step(initial(), {
    type: "result",
    result: {
      exitCode: 0,
      stopReason: "completed",
      protocolSettled: true,
      final: "answer",
      modelStopReason: "stop",
      stdoutTruncated: true,
      stdoutTotalBytes: 44,
      protocolDiagnostics: [{ kind: "malformed_line" }],
    },
  });
  assert.equal(alternate.exitCode, 0);
  assert.equal(alternate.stdoutTotalBytes, 44);
}

// Recovery after transport loss keeps completed children, trusts settled finals and
// distinguishes an interrupted stream from a naturally broken Pi protocol.
{
  const cancelled = { state: "cancelled" as const, exitCode: 130, retryable: false };
  const timeout = { state: "timed_out" as const, exitCode: 124, retryable: false };
  for (const terminal of [cancelled, timeout, undefined]) {
    const state = step(initial(), { type: "failure", terminal, message: "transport" });
    assert.equal(state.exitCode, terminal?.exitCode ?? 1);
    assert.equal(
      state.stopReason,
      terminal?.state === "cancelled"
        ? "cancelled"
        : terminal?.state === "timed_out"
          ? "timeout"
          : "error",
    );
  }
  let settled = frame(initial(), {
    type: "message_end",
    message: assistant("answer", { stopReason: "stop" }),
  });
  settled = frame(settled, { type: "agent_settled" });
  const recovered = step(settled, { type: "failure", terminal: timeout, message: "transport" });
  assert.equal(recovered.exitCode, 0);
  assert.equal(recovered.final, "answer");
  assert.equal(recovered.terminal?.state, "completed");
  const live = frame(initial(), { type: "agent_start" });
  const interrupted = step(live, { type: "failure", terminal: cancelled, message: "cancel" });
  assert.equal(interrupted.terminal?.state, "cancelled");
  const broken = step(live, { type: "failure", message: "transport" });
  assert.equal(broken.terminal?.failureKind, "protocol");
  const emptySettled = frame(initial(), { type: "agent_settled" });
  assert.equal(
    step(emptySettled, { type: "failure", terminal: timeout, message: "transport" }).terminal
      ?.failureKind,
    "protocol",
  );
  const model = frame(initial(), {
    type: "message_end",
    message: assistant("", { stopReason: "error" }),
  });
  assert.equal(
    step(model, { type: "failure", terminal: cancelled, message: "cancel" }).terminal?.failureKind,
    "model",
  );
  const completed = initial({ exitCode: 0, final: "done" });
  assert.deepEqual(step(completed, { type: "failure", message: "transport" }), completed);
}

// Routing keeps backend identity, exact labels, authoritative launch order and rejections.
{
  let state = supervisor(collection(), { event: "subagent_start" });
  assert.equal(state.order.length, 0);
  assert.equal(state.emitUpdate, true);
  state = supervisor(state, {
    event: "subagent_child_start",
    subagent_id: "a",
    label: "same",
    child: 2,
    model: "model",
    cwd: "/worker",
    task: "task",
    tools: ["read"],
  });
  assert.equal(state.order[0], "id:a");
  assert.equal(only(state).usage.contextWindow, 200);
  assert.equal(only(state).cwd, "/worker");
  assert.deepEqual(state.registration, { subagentId: "a", cwd: "/worker", task: "task" });
  state = supervisor(state, { event: "stdout", label: "same", data: '{"type":"agent_settled"}' });
  assert.equal(state.order.length, 1);
  assert.equal(state.registration, undefined);
  state = supervisor(state, { event: "done" });
  assert.equal(only(state).protocolSettled, true);
  const before = structuredClone(state);
  const rejected = step(state, {
    type: "supervisor",
    mode: "single",
    defaults: {},
    contextWindows: new Map(),
    message: { event: "stdout", subagent_id: "a", child: 1, data: "bad" },
  });
  assert.ok("rejected" in rejected);
  assert.deepEqual(state, before);
  state = supervisor(state, {
    event: "subagent_child_start",
    subagent_id: "b",
    label: "same",
    child: 1,
  });
  state = supervisor(state, { event: "tool_update", label: "same", child: 2 });
  assert.equal(state.order.at(-1), "child:2");
  state = supervisor(state, { event: "stderr", subagent_id: "b", data: "err" });
  assert.equal(state.streams.get("id:b")?.stderr, "err");
  state = supervisor(state, { event: "message", subagent_id: "b", result: "fallback" });
  state = supervisor(state, { event: "subagent_update", subagent_id: "b", data: "update" });
  state = supervisor(state, { event: "unknown", label: "other" });
  assert.equal(state.emitUpdate, false);
  const raw = { subagent_id: "a", exit_code: 0, final: "answer" };
  state = supervisor(state, { event: "subagent_result", result: raw });
  assert.equal(state.rawResults.get("id:a"), raw);
  assert.equal(state.streams.get("id:a")?.final, "answer");
  const parallel = supervisor(collection(), { event: "stdout", index: 0 }, "parallel");
  assert.equal(parallel.order[0], "child:1");
  const chain = supervisor(collection(), { event: "stdout", step: 3 }, "chain");
  assert.equal(chain.order[0], "child:3");
  const single = supervisor(collection(), { event: "stdout", index: 0, step: 1 });
  assert.equal(single.order[0], "label:subagent");
  const defaults = supervisor(collection(), { event: "stdout", label: "d", child: 9 }, "single", {
    model: "model",
    cwd: "/default",
    task: "default task",
    tools: ["bash"],
  });
  assert.equal(only(defaults).child, undefined);
  assert.equal(only(defaults).model, "model");
  assert.equal(only(defaults).cwd, "/default");
  assert.equal(only(defaults).usage.contextWindow, 200);
  const lateOrdinal = supervisor(single, { event: "tool_update", label: "subagent", child: 2 });
  assert.equal(only(lateOrdinal).child, 2);
  for (const flags of [
    { timeout: true, aborted: true },
    { timeout: false, aborted: true },
    { timeout: false, aborted: false },
  ]) {
    const event = { type: "transport_failure" as const, message: "transport", ...flags };
    const before = structuredClone(state);
    const next = step(state, event);
    assert.ok(!("rejected" in next));
    assert.equal(
      next.transportTerminal?.state,
      flags.timeout ? "timed_out" : flags.aborted ? "cancelled" : "failed",
    );
    assert.deepEqual(state, before);
    assert.equal(next.streams.get("id:a")?.exitCode, 0);
  }
}

// Physical paths are opaque evidence. A harness in one linked worktree may collect
// a child in another without resolving either path against process.cwd().
{
  const root = mkdtempSync(join(tmpdir(), "child-stream-worktrees-"));
  const repo = join(root, "repo");
  const harness = join(root, "harness");
  const worker = join(root, "worker");
  const previousCwd = process.cwd();
  try {
    mkdirSync(repo);
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
    git("init", "-q");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.test",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "--allow-empty",
      "-qm",
      "initial",
    );
    git("worktree", "add", "--detach", harness);
    git("worktree", "add", "--detach", worker);
    process.chdir(harness);
    const state = supervisor(
      collection(),
      { event: "subagent_child_start", subagent_id: "worker", cwd: worker },
      "single",
      { cwd: harness },
    );
    assert.equal(only(state).cwd, worker);
    assert.notEqual(only(state).cwd, harness);
  } finally {
    process.chdir(previousCwd);
    rmSync(root, { recursive: true, force: true });
  }
}
console.log("child stream machine tests passed");
