import assert from "node:assert/strict";
import {
  step,
  type StreamState,
  type CollectionState,
  type CollectionEvent,
} from "./child-stream-machine.js";
import { createSubagentStreamState } from "./subagent-stream.js";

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

console.log("child stream machine tests passed");
