import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  initialState,
  step,
  type State,
  type Event,
  type Effect,
  type PromptObservation,
} from "./wire-machine.js";

const hello = {
  v: 1,
  type: "hello",
  service: "agentsh-permission-gate",
  capabilities: ["bash", "resolve", "cancel"],
};
const request = { command: "echo ok", cwd: "/worker", toolCallId: "call", sessionId: "session" };
const metadata = { title: "Permission", message: "", labels: ["bash"], command_preview: "echo ok" };
const decision = (value: string = "allow", extra = {}) => ({
  v: 1,
  type: "decision",
  id: "pi-123-1",
  decision: value,
  ...extra,
});
const complete = (value = "allow", extra = {}) => ({
  v: 1,
  type: "complete",
  id: "pi-123-1",
  decision: value,
  ...extra,
});
const response = (value: unknown, aborted = false): Event => ({ type: "response", value, aborted });
const ready = (): State =>
  step(step(initialState("pi-123"), { type: "initialize" }).state, response(hello)).state;
const queued = (): State => step(ready(), { type: "enqueue", token: 1, request }).state;
const admitted = (): State => step(queued(), { type: "admit", token: 1, aborted: false }).state;
const prompted = (): State =>
  step(admitted(), response(decision("prompt", { prompt: metadata }))).state;
const completing = (value: "allow" | "deny" = "allow"): State =>
  step(prompted(), {
    type: "resolution",
    resolution: { kind: "resolve", decision: value },
    aborted: false,
  }).state;
const result = (effects: Effect[]) => effects.find((e) => e.type === "result");
function rejected(state: State, event: Event) {
  const transition = step(state, event);
  assert.ok(transition.rejection instanceof Error);
  assert.equal(transition.state.fatal, transition.rejection);
  assert.equal(transition.effects.filter((e) => e.type === "failed").length, 1);
  return transition;
}

test("hello is shared and readiness admits exactly one queued authorization", () => {
  const initial = initialState("pi-123");
  assert.deepEqual(step(initial, { type: "observe-failure" }).effects, []);
  const first = step(initial, { type: "initialize" });
  assert.equal(initial.hello, "uninitialized");
  assert.equal(first.state.hello, "pending");
  assert.equal(first.effects[0]?.type, "exchange");
  assert.deepEqual(step(first.state, { type: "initialize" }).effects, []);
  const queue = step(first.state, { type: "enqueue", token: 1, request });
  assert.deepEqual(queue.effects, []);
  const second = step(queue.state, { type: "enqueue", token: 2, request });
  const accepted = step(second.state, response(hello));
  assert.equal(accepted.state.hello, "ready");
  assert.equal(accepted.state.active?.token, 1);
  assert.deepEqual(
    accepted.effects.map((e) => e.type),
    ["ready", "admit"],
  );
  assert.deepEqual(step(accepted.state, { type: "initialize" }).effects, []);
  const auto = step(initial, { type: "enqueue", token: 1, request });
  assert.equal(auto.state.hello, "pending");
  assert.equal(auto.effects[0]?.type, "exchange");
});

test("authorization is serialized through authoritative completion and IDs are exact", () => {
  const pending = step(admitted(), {
    type: "enqueue",
    token: 2,
    request: { ...request, sessionId: undefined },
  });
  assert.deepEqual(pending.effects, []);
  const prompt = step(pending.state, response(decision("prompt", { prompt: metadata })));
  assert.equal(prompt.state.active?.phase, "prompt");
  assert.equal(prompt.effects[0]?.type, "prompt");
  const resolving = step(prompt.state, {
    type: "resolution",
    resolution: { kind: "resolve", decision: "allow" },
    aborted: false,
  });
  assert.equal(resolving.state.active?.expected, "allow");
  assert.equal(result(resolving.effects), undefined);
  const done = step(resolving.state, response(complete("allow", { reason: "authoritative" })));
  assert.deepEqual(result(done.effects), {
    type: "result",
    token: 1,
    result: { allowed: true, reason: "authoritative" },
  });
  assert.equal(done.state.active?.token, 2);
  const next = step(done.state, { type: "admit", token: 2, aborted: false });
  assert.equal(next.state.active?.id, "pi-123-2");
  const exchange = next.effects[0] as Extract<Effect, { type: "exchange" }>;
  assert.equal(exchange.message.id, "pi-123-2");
  assert.equal("session_id" in exchange.message, false);
});

test("a harness linked worktree preserves the separate worker linked worktree cwd", () => {
  const root = mkdtempSync(join(tmpdir(), "permission-wire-worktrees-"));
  const original = process.cwd();
  const repository = join(root, "repo");
  const harness = join(root, "harness");
  const worker = join(root, "worker with spaces");
  const git = (...args: string[]) => execFileSync("git", args, { stdio: "pipe" });
  try {
    git("init", "--initial-branch=main", repository);
    git(
      "-C",
      repository,
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "fixture",
    );
    git("-C", repository, "worktree", "add", "-b", "harness", harness);
    git("-C", repository, "worktree", "add", "-b", "worker", worker);
    process.chdir(harness);
    const queued = step(ready(), {
      type: "enqueue",
      token: 1,
      request: { ...request, cwd: worker },
    });
    const admitted = step(queued.state, { type: "admit", token: 1, aborted: false });
    const message = (admitted.effects[0] as Extract<Effect, { type: "exchange" }>).message;
    assert.equal(process.cwd(), harness);
    assert.equal(message.cwd, worker);
    assert.notEqual(message.cwd, process.cwd());
  } finally {
    process.chdir(original);
    rmSync(root, { recursive: true, force: true });
  }
});

test("direct allow and deny completions and all caller abort boundaries", () => {
  assert.equal(result(step(admitted(), response(decision())).effects)?.result.allowed, true);
  assert.equal(result(step(admitted(), response(decision(), true)).effects)?.result.allowed, false);
  assert.equal(
    result(step(queued(), { type: "admit", token: 1, aborted: true }).effects)?.result.allowed,
    false,
  );
  const cancel = step(admitted(), response(decision("prompt", { prompt: metadata }), true));
  assert.equal(cancel.state.active?.expected, "deny");
  assert.equal((cancel.effects[0] as Extract<Effect, { type: "exchange" }>).message.type, "cancel");
  const overridden = step(prompted(), {
    type: "resolution",
    resolution: { kind: "resolve", decision: "allow" },
    aborted: true,
  });
  assert.equal(overridden.state.active?.expected, "deny");
  const cancelled = step(prompted(), {
    type: "resolution",
    resolution: { kind: "cancel", reason: "timeout" },
    aborted: false,
  });
  assert.equal(
    result(step(cancelled.state, response(complete("deny"))).effects)?.result.allowed,
    false,
  );
  assert.equal(
    result(step(completing("deny"), response(complete("deny"))).effects)?.result.allowed,
    false,
  );
  assert.equal(
    result(step(completing(), response(complete(), true)).effects)?.result.allowed,
    false,
  );
  assert.equal(result(step(completing(), response(complete())).effects)?.result.allowed, true);
});

test("local size refusal does not consume an ID or poison the wire", () => {
  const large = step(ready(), {
    type: "enqueue",
    token: 1,
    request: { ...request, command: "x".repeat(32769) },
  });
  const done = step(large.state, { type: "admit", token: 1, aborted: false });
  assert.equal(done.state.fatal, undefined);
  assert.equal(done.state.requestNumber, 0);
  assert.equal(result(done.effects)?.result.allowed, false);
  rejected({ ...queued(), requestNumber: 4096 }, { type: "admit", token: 1, aborted: false });
});

test("input validation and impossible owner transitions fail closed", () => {
  for (const fields of [
    { command: "" },
    { command: "\ud800" },
    { cwd: "\ud800" },
    { cwd: "x".repeat(4097) },
    { toolCallId: "" },
    { toolCallId: "x".repeat(257) },
    { sessionId: "" },
    { sessionId: "x".repeat(257) },
  ]) {
    const state = step(ready(), {
      type: "enqueue",
      token: 1,
      request: { ...request, ...fields },
    }).state;
    rejected(state, { type: "admit", token: 1, aborted: false });
  }
  rejected(ready(), { type: "admit", token: 1, aborted: false });
  rejected(queued(), { type: "admit", token: 2, aborted: false });
  rejected(admitted(), { type: "admit", token: 1, aborted: false });
  rejected(queued(), { type: "enqueue", token: 1, request });
  const two = step(queued(), { type: "enqueue", token: 2, request }).state;
  rejected(two, { type: "enqueue", token: 2, request });
  rejected(ready(), response(complete()));
  rejected(prompted(), response(complete()));
  rejected(ready(), {
    type: "resolution",
    resolution: { kind: "resolve", decision: "allow" },
    aborted: false,
  });
  for (const reason of ["", "\ud800", "x".repeat(513)])
    rejected(prompted(), {
      type: "resolution",
      resolution: { kind: "cancel", reason },
      aborted: false,
    });
});

test("hello validation rejects every invalid envelope and capability shape", () => {
  for (const value of [
    null,
    [],
    {},
    { ...hello, extra: true },
    { ...hello, v: 2 },
    { ...hello, type: "complete" },
    { ...hello, service: "other" },
    { ...hello, capabilities: null },
    { ...hello, capabilities: Array(17).fill("bash") },
    { ...hello, capabilities: [3] },
    { ...hello, capabilities: [""] },
    { ...hello, capabilities: ["\ud800"] },
    { ...hello, capabilities: ["x".repeat(65)] },
    { ...hello, capabilities: ["bash", "bash"] },
    { ...hello, capabilities: ["bash", "resolve"] },
  ])
    rejected(step(initialState("pi-123"), { type: "initialize" }).state, response(value));
});

test("decision and prompt validation rejects every unsupported shape", () => {
  for (const value of [
    null,
    [],
    {},
    decision("deny"),
    decision("prompt"),
    decision("prompt", { prompt: null }),
    decision("allow", { prompt: metadata }),
    decision("allow", { extra: true }),
    { ...decision(), id: "wrong" },
    { ...decision(), v: 2 },
    { ...decision(), type: "complete" },
    ...[
      null,
      [],
      {},
      { ...metadata, extra: true },
      { ...metadata, title: 2 },
      { ...metadata, message: false },
      { ...metadata, labels: null },
      { ...metadata, command_preview: 3 },
      { ...metadata, command_truncated: "yes" },
      { ...metadata, labels: Array(65).fill("a") },
      { ...metadata, labels: [3] },
      { ...metadata, labels: [""] },
      { ...metadata, labels: ["x".repeat(257)] },
      { ...metadata, title: "" },
      { ...metadata, title: "x".repeat(1025) },
      { ...metadata, message: "x".repeat(4097) },
      { ...metadata, command_preview: "" },
      { ...metadata, command_preview: "x".repeat(4097) },
    ].map((prompt) => decision("prompt", { prompt })),
  ])
    rejected(admitted(), response(value));
  assert.equal(
    result(step(admitted(), response(decision("allow", { prompt: null }))).effects)?.result.allowed,
    true,
  );
  const prompt = step(
    admitted(),
    response(decision("prompt", { prompt: { ...metadata, command_truncated: true } })),
  );
  assert.equal(
    (prompt.effects[0] as Extract<Effect, { type: "prompt" }>).metadata.commandTruncated,
    true,
  );
});

test("only matching authoritative completions can finish a resolution", () => {
  for (const value of [
    null,
    [],
    {},
    { ...complete(), id: "other" },
    { ...complete(), v: 2 },
    { ...complete(), type: "decision" },
    complete("prompt"),
    complete("allow", { extra: true }),
    complete("allow", { reason: 2 }),
    complete("allow", { reason: "x".repeat(513) }),
    complete("allow", { reason: "\ud800" }),
    complete("deny"),
  ])
    rejected(completing(), response(value));
  rejected(completing("deny"), response(complete("allow")));
});

test("prompt observations cannot grant wire authority", () => {
  const base: PromptObservation = {
    source: "local",
    value: "Allow",
    failed: false,
    callerAborted: false,
    transportFailed: false,
    timedOut: false,
  };
  const observe = (facts: Partial<PromptObservation> = {}) => {
    const state = initialState("presentation");
    const transition = step(state, { type: "prompt-observed", ...base, ...facts });
    if (!transition.rejection) assert.equal(transition.state, state);
    assert.equal(result(transition.effects), undefined);
    return transition;
  };
  const resolution = (facts: Partial<PromptObservation> = {}) =>
    (observe(facts).effects[0] as Extract<Effect, { type: "presentation-resolution" }>).resolution;
  for (const source of ["worker", "subagent", "local"] as const) {
    for (const [value, decision] of [
      ["Allow", "allow"],
      ["Deny", "deny"],
    ] as const) {
      const answer = source === "worker" ? { kind: "permission", cancelled: false, value } : value;
      assert.deepEqual(resolution({ source, value: answer }), { kind: "resolve", decision });
      assert.equal(resolution({ source, value: answer, callerAborted: true }).kind, "cancel");
    }
  }
  for (const value of [
    null,
    {},
    { kind: "question", cancelled: false },
    { kind: "permission" },
    { kind: "permission", cancelled: true, value: "Allow" },
    { kind: "permission", cancelled: false, value: "invalid" },
  ]) {
    assert.equal(resolution({ source: "worker", value }).kind, "cancel");
  }
  for (const facts of [{ failed: true }, { timedOut: true }, { transportFailed: true }]) {
    assert.equal(resolution({ source: "worker", ...facts }).kind, "cancel");
  }
  assert.equal(resolution({ source: "unavailable" }).kind, "cancel");
  assert.equal(resolution({ source: "subagent", value: undefined }).kind, "cancel");
  assert.equal(resolution({ value: undefined }).kind, "cancel");
  assert.equal(resolution({ timedOut: true }).kind, "cancel");
  assert.equal(resolution({ timedOut: true, transportFailed: true }).kind, "cancel");
  assert.equal(resolution({ callerAborted: true, transportFailed: true }).kind, "cancel");
  // The legacy subagent presentation ignores transport and timeout facts. Only
  // the live wire reducer can grant permission, after checking its fatal latch.
  assert.deepEqual(resolution({ source: "subagent", timedOut: true, transportFailed: true }), {
    kind: "resolve",
    decision: "allow",
  });
  const error = new Error("transport");
  assert.equal(observe({ transportFailed: true, transportError: error }).rejection, error);
  assert.ok(observe({ transportFailed: true }).rejection);
});

test("a failed prompt cancels its pending request and still requires a deny receipt", () => {
  for (const aborted of [false, true]) {
    const transition = step(prompted(), { type: "prompt-failed", aborted });
    assert.equal(transition.state.active?.phase, "completion");
    assert.equal(transition.state.active?.expected, "deny");
    assert.equal(result(transition.effects), undefined);
    const message = (transition.effects[0] as Extract<Effect, { type: "exchange" }>).message;
    assert.equal(message.type, "cancel");
    assert.equal(
      result(step(transition.state, response(complete("deny"))).effects)?.result.allowed,
      false,
    );
    rejected(transition.state, response(complete("allow")));
  }
  rejected(ready(), { type: "prompt-failed", aborted: false });
});

const read = (): State => step(initialState("pi-123"), { type: "read", phase: "hello" }).state;
const data = (text: string): Event => ({ type: "data", chunk: Buffer.from(text) });
test("one bounded reader buffers split UTF-8 and clears itself on exactly one frame", () => {
  const armed = read();
  assert.equal(armed.waiter, "hello");
  assert.deepEqual(step(armed, { type: "data", chunk: new Uint8Array() }).effects, []);
  const bytes = Buffer.from('"é"\n');
  const half = step(armed, { type: "data", chunk: bytes.subarray(0, 2) });
  assert.equal(armed.buffer.length, 0);
  assert.equal(half.state.buffer.length, 2);
  const done = step(half.state, { type: "data", chunk: bytes.subarray(2) });
  assert.equal(done.state.waiter, undefined);
  assert.equal(done.state.buffer.length, 0);
  assert.deepEqual(done.effects, [{ type: "frame", value: "é" }]);
  rejected(done.state, data("{}\n"));
  const frame = step(read(), data(`"${"x".repeat(65534)}"\n`));
  assert.equal(frame.rejection, undefined);
  assert.equal(frame.effects[0]?.type, "frame");
});

test("framing failures close the reader rather than queueing unsolicited data", () => {
  rejected(initialState("pi-123"), data("{}\n"));
  rejected(read(), { type: "read", phase: "second" });
  for (const text of ["\n", "{}\n{}\n", "{}\nx", "x".repeat(65538), "x".repeat(65537)])
    rejected(read(), data(text));
  rejected(read(), { type: "data", chunk: Buffer.from([0xff, 10]) });
  // The oversized newline branch is retained even for state restored by a caller.
  rejected({ ...read(), buffer: Buffer.alloc(65537, 120) }, data("\n"));
  rejected(read(), { type: "end" });
  rejected(step(read(), data("{")).state, { type: "end" });
});

test("strict JSON covers valid grammar and rejects ambiguous or malformed frames", () => {
  for (const value of [
    { nested: [true, false, null, -1.5e9, {}, [], 'a\n\t\\"é'] },
    [],
    {},
    0,
    "x",
  ]) {
    const frame = step(read(), data(` \t${JSON.stringify(value)}\r\n`));
    assert.deepEqual(frame.effects, [{ type: "frame", value }]);
  }
  for (const text of [
    '{"a":1,"a":2}',
    '{"a":1,"\\u0061":2}',
    "{",
    "[",
    '"',
    '"\\',
    '"\\q"',
    '"\\uBADx"',
    '"\u0001"',
    "{a:1}",
    '{"a" 1}',
    '{"a":1;}',
    "[1;]",
    "true false",
    "01",
    "!",
    "-",
    '"\\u0000"x',
    "[".repeat(66) + "0" + "]".repeat(66),
  ])
    rejected(read(), data(`${text}\n`));
});

test("outgoing frame bounds and all terminal failures latch and reject all later work", () => {
  const sent = step(read(), { type: "write", message: hello });
  assert.equal(sent.effects[0]?.type, "write-frame");
  assert.deepEqual(
    JSON.parse(
      Buffer.from((sent.effects[0] as Extract<Effect, { type: "write-frame" }>).bytes).toString(),
    ),
    hello,
  );
  rejected(read(), { type: "write", message: { text: "x".repeat(65536) } });
  for (const event of [
    { type: "failure", error: new Error("socket") },
    { type: "read-timeout", phase: "hello" },
    { type: "write-timeout" },
  ] as Event[]) {
    const pending = step(admitted(), { type: "enqueue", token: 2, request }).state;
    const failed = rejected(pending, event);
    assert.deepEqual(
      failed.effects.map((e) => e.type),
      ["failed", "reject", "reject"],
    );
    const again = step(failed.state, { type: "enqueue", token: 3, request });
    assert.equal(again.rejection, failed.rejection);
    assert.equal(again.effects[0]?.type, "reject");
    const observed = step(failed.state, { type: "observe-failure" });
    assert.deepEqual(observed.effects, [{ type: "notify-failure", error: failed.rejection }]);
    assert.equal(observed.state, failed.state);
    for (const later of [
      event,
      { type: "initialize" },
      { type: "data", chunk: Buffer.from("{}\n") },
      response(complete()),
    ] as Event[]) {
      assert.equal(step(failed.state, later).state, failed.state);
      assert.deepEqual(step(failed.state, later).effects, []);
    }
  }
});
