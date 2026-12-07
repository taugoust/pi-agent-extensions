import assert from "node:assert/strict";
import { test } from "node:test";
import {
  initialRpcState,
  step,
  canCloseRpcInput,
  isRpcActive,
  type RpcEvent,
  type RpcState,
} from "./native-rpc-machine.js";

function apply(s: RpcState, e: RpcEvent): RpcState {
  const before = structuredClone(s);
  const result = step(s, e);
  assert.equal(result.rejection, undefined);
  assert.deepEqual(s, before);
  return result.state;
}
test("lifecycle observations and shutdown admission", () => {
  let s = initialRpcState();
  assert.equal(canCloseRpcInput(s), false);
  s = apply(s, { type: "start", workflow: false });
  s = apply(s, { type: "frame" });
  assert.equal(s.frameSequence, 1);
  s = apply(s, { type: "accepted", handled: false });
  s = apply(s, { type: "stream_start" });
  assert.equal(s.streaming, true);
  s = apply(s, { type: "user_message" });
  assert.equal(s.userMessageCount, 1);
  s = apply(s, { type: "queue", lengths: { steering: 1, followUp: 2 } });
  assert.deepEqual(s.queueLengths, { steering: 1, followUp: 2 });
  s = apply(s, { type: "queue", lengths: { steering: 0, followUp: 0 } });
  s = apply(s, { type: "reserve" });
  s = apply(s, { type: "stream_end" });
  assert.equal(s.settledVersion, 1);
  assert.equal(canCloseRpcInput(s), false);
  s = apply(s, { type: "release" });
  s = apply(s, { type: "command_sent", id: "exact-id", command: "get_state" });
  assert.equal(canCloseRpcInput(s), false);
  assert.equal(s.pending["exact-id"], "get_state");
  s = apply(s, { type: "command_replied", id: "exact-id" });
  assert.equal(canCloseRpcInput(s), true);
  for (const patch of [
    { closed: true },
    { closingInput: true },
    { fatal: new Error() },
    { terminationRequested: true },
    { streaming: true },
    { controlReservations: 1 },
    { pending: { id: "prompt" } },
    { initialPromptAccepted: false },
    { settledVersion: 0, initialPromptHandled: false },
  ])
    assert.equal(canCloseRpcInput({ ...s, ...patch }), false);
  s = apply(s, { type: "close_input" });
  assert.equal(s.closingInput, true);
  assert.equal(canCloseRpcInput(s), false);
});
test("handled prompt and workflow bootstrap", () => {
  let s = apply(initialRpcState(), { type: "start", workflow: true });
  assert.equal(s.workflowMode, true);
  s = apply(s, { type: "accepted", handled: true });
  assert.equal(canCloseRpcInput(s), true);
});
test("exit and stdout drain are independent in both orders", () => {
  const exit = { code: 0, signal: null };
  for (const first of ["process_exit", "stdout_end"] as const) {
    let s = initialRpcState();
    s = apply(s, { type: "terminate" });
    s = apply(s, first === "process_exit" ? { type: first, exit } : { type: first });
    assert.equal(s.closed, false);
    assert.equal(s.stdoutEnded, first === "stdout_end");
    assert.equal(!!s.rawExit, first === "process_exit");
    s = apply(s, first === "stdout_end" ? { type: "process_exit", exit } : { type: "stdout_end" });
    s = apply(s, { type: "process_close", exit: { code: 1, signal: null } });
    assert.deepEqual(s.rawExit, exit);
    assert.equal(s.closed, true);
    assert.equal(s.stdoutEnded, true);
    assert.equal(s.fatal, undefined);
    assert.equal(step(s, { type: "process_close", exit }).state, s);
  }
});
test("failure, timeout and unclean close retain first failure and clear commands", () => {
  const error = new Error("timeout");
  let s = apply(initialRpcState(), { type: "command_sent", id: "id", command: "prompt" });
  // Error instances are shell data and are retained exactly, not reconstructed.
  s = step(s, { type: "failure", error }).state;
  assert.equal(s.fatal, error);
  assert.deepEqual(s.pending, {});
  assert.equal(step(s, { type: "failure", error: new Error() }).state, s);
  s = step(s, { type: "process_close", exit: { code: 1, signal: null } }).state;
  assert.equal(s.fatal, error);
  assert.equal(step(s, { type: "failure", error }).state, s);
  const unclean = step(initialRpcState(), {
    type: "process_close",
    exit: { code: 0, signal: null },
  }).state;
  assert.ok(unclean.fatal);
});
test("control admission, pause and clean drain", () => {
  let s = initialRpcState();
  assert.equal(isRpcActive(s), true);
  s = apply(s, { type: "control_request", waitForResponse: false });
  assert.equal(s.controlReservations, 1);
  assert.equal(step(s, { type: "control_request", waitForResponse: false }).rejection, "busy");
  s = apply(s, { type: "control_request", waitForResponse: true });
  assert.equal(s.controlReservations, 2);
  s = apply(s, { type: "control_channel" });
  s = apply(s, { type: "workflow_pause", isStreaming: false, pendingMessageCount: 0 });
  for (const [isStreaming, pendingMessageCount] of [
    [true, 0],
    [false, 1],
    [undefined, undefined],
  ])
    assert.equal(
      step(s, { type: "workflow_pause", isStreaming, pendingMessageCount }).rejection,
      "workflow_running",
    );
  assert.equal(step(s, { type: "stdout_drained" }).rejection, "unclean_stdout");
  for (const field of ["terminationRequested", "closingInput"] as const)
    apply({ ...s, [field]: true }, { type: "stdout_drained" });
  for (const field of [
    "closed",
    "closingInput",
    "terminationRequested",
    "initialPromptHandled",
    "workflowMode",
  ] as const) {
    const inactive = { ...s, [field]: true };
    assert.equal(isRpcActive(inactive), false);
    assert.equal(
      step(inactive, { type: "control_request", waitForResponse: true }).rejection,
      "inactive",
    );
  }
  assert.equal(isRpcActive({ ...initialRpcState(), settledVersion: 1 }), false);
  assert.equal(isRpcActive({ ...initialRpcState(), settledVersion: 1, streaming: true }), true);
  assert.equal(
    step({ ...s, workflowMode: true }, { type: "control_channel" }).rejection,
    "capability",
  );
  assert.equal(step({ ...s, fatal: new Error() }, { type: "control_channel" }).rejection, "fatal");
  for (const field of ["closed", "closingInput", "terminationRequested"] as const)
    assert.equal(step({ ...s, [field]: true }, { type: "control_channel" }).rejection, "inactive");
  const error = new Error("deadline");
  assert.equal(step(s, { type: "timeout", error }).state.fatal, error);
  for (const type of ["termination_failure", "shutdown_timeout"] as const) {
    const pending = step(initialRpcState(), {
      type: "command_sent",
      id: "id",
      command: "prompt",
    }).state;
    const failed = step(pending, { type, error }).state;
    assert.equal(failed.fatal, error);
    assert.deepEqual(failed.pending, pending.pending);
    assert.equal(step(failed, { type, error: new Error() }).state, failed);
    const closed = { ...failed, closed: true };
    assert.equal(step(closed, { type, error }).state, closed);
  }
  for (const event of ["terminate", "stdout_end"] as const) {
    const once = step(s, { type: event }).state;
    assert.equal(step(once, { type: event }).state, once);
  }
  assert.equal(step({ ...s, closed: true }, { type: "terminate" }).state.closed, true);
});
test("all explicit rejections leave state unchanged", () => {
  const fresh = initialRpcState();
  const started = step(fresh, { type: "start", workflow: false }).state;
  const pending = step(fresh, { type: "command_sent", id: "id", command: "prompt" }).state;
  const cases: [RpcState, RpcEvent, string][] = [
    [started, { type: "start", workflow: true }, "already_started"],
    [fresh, { type: "release" }, "unreserved"],
    [fresh, { type: "close_input" }, "not_ready"],
    [fresh, { type: "queue", lengths: { steering: -1, followUp: 0 } }, "invalid_queue"],
    [fresh, { type: "command_replied", id: "missing" }, "unknown_command"],
    [pending, { type: "command_sent", id: "id", command: "abort" }, "duplicate_command"],
  ];
  for (const field of ["closed", "closingInput", "terminationRequested"] as const)
    cases.push([
      { ...fresh, [field]: true },
      { type: "command_sent", id: "id", command: "prompt" },
      "channel_closed",
    ]);
  cases.push([
    { ...fresh, fatal: new Error() },
    { type: "command_sent", id: "id", command: "prompt" },
    "channel_closed",
  ]);
  for (const [s, e, rejection] of cases) {
    const result = step(s, e);
    assert.equal(result.state, s);
    assert.equal(result.rejection, rejection);
  }
});
