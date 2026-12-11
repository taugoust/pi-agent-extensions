import assert from "node:assert/strict";
import { initialState, step, type Configuration, type Event } from "./egress-credential-machine.js";

const sessionId = "session-00000000-0000-0000-0000-000000000001";
const initial = initialState(sessionId);
const binding = {
  schema_version: 1,
  session_id: sessionId,
  socket_path: "/opaque/worker-worktree/broker.sock",
  token: "01".repeat(32),
};
const identity = { device: 1, inode: 2, size: 200, modifiedMs: 3 };
function load(
  state: ReturnType<typeof initialState>,
  value: unknown,
  safe = true,
  identityValue = identity,
) {
  const refreshed = step(state, { type: "refresh" });
  const id = (refreshed.action as { type: "load"; id: number }).id;
  return step(refreshed.state, {
    type: "binding-loaded",
    id,
    value,
    identity: identityValue,
    socketPathSafe: safe,
  });
}
const begin = load(initial, binding);
assert.equal(begin.action.type, "hello");
assert.equal(begin.state.phase, "refreshing");
assert.equal(begin.state.hellos.size, 1);
assert.equal(initial.hellos.size, 0);
const ready = step(begin.state, { type: "hello-completed", id: 0, sessionId });
assert.equal(ready.state.phase, "valid");
assert.equal(ready.state.hellos.size, 0);
assert.equal(begin.state.hellos.size, 1);
assert.deepEqual(ready.state.cached?.loaded, { binding, identity });
assert.equal(ready.action.type, "ready");

// Admission order and every partial delegated binding, including the credential-file alias.
function configure(configuration: Partial<Configuration> = {}) {
  return step(initial, { type: "configure", unattended: false, ...configuration });
}
assert.equal(configure().action.type, "skip");
assert.equal(configure({ unattended: true }).rejection?.code, "missing-file");
assert.equal(configure({ controlFile: "/opaque/control" }).rejection?.code, "missing-session");
assert.deepEqual(configure({ controlFile: "/opaque/control", sessionId }).action, {
  type: "connect",
  filePath: "/opaque/control",
  sessionId,
});
for (const tokenField of ["parentToken", "parentCredentialFile"] as const) {
  for (let mask = 1; mask < 8; mask++) {
    const result = configure({
      parentSession: mask & 1 ? "parent" : undefined,
      parentSocket: mask & 2 ? "/parent/socket" : undefined,
      [tokenField]: mask & 4 ? "credential" : undefined,
      unattended: true,
    });
    if (mask === 7) assert.equal(result.action.type, "skip");
    else assert.equal(result.rejection?.code, "incomplete-parent");
  }
}
assert.equal(
  configure({
    parentSession: "parent",
    parentSocket: "/socket",
    parentToken: "",
    parentCredentialFile: "/credential",
  }).action.type,
  "skip",
);

// Refresh never coalesces, even while another hello is outstanding.
for (const state of [initial, begin.state, ready.state]) {
  const refresh = step(state, { type: "refresh" });
  assert.equal(refresh.action.type, "load");
  assert.notEqual(refresh.state, state);
}
assert.equal(load(ready.state, binding).action.type, "ready");
assert.equal(load(ready.state, binding).state.cached, ready.state.cached);
for (const field of ["device", "inode", "size", "modifiedMs"] as const) {
  const replaced = load(ready.state, binding, true, {
    ...identity,
    [field]: identity[field] + 1,
  });
  assert.equal(replaced.action.type, "hello");
  assert.equal(replaced.state.cached, undefined);
}
for (const patch of [{ token: "02".repeat(32) }, { socket_path: "/other/socket" }]) {
  assert.equal(load(ready.state, { ...binding, ...patch }).action.type, "hello");
}

// Schema, scope and token authority live in step. Unsafe path facts come from the shell.
const invalid = [
  undefined,
  null,
  [],
  "binding",
  {},
  { ...binding, schema_version: 2 },
  { ...binding, session_id: "other" },
  { ...binding, socket_path: 12 },
  ...[undefined, 12, "", "a".repeat(63), "G".repeat(64), `${binding.token}\n`].map((token) => ({
    ...binding,
    token,
  })),
];
for (const value of invalid) {
  const result = load(ready.state, value);
  assert.equal(result.rejection?.code, "invalid-binding");
  assert.equal(result.state.phase, "unavailable");
  assert.equal(result.state.cached, undefined);
  assert(!JSON.stringify(result.rejection).includes(binding.token));
}
assert.equal(load(ready.state, binding, false).rejection?.code, "invalid-binding");
assert.equal(
  load(initialState("other"), { ...binding, session_id: "other" }).rejection?.code,
  "invalid-binding",
);

const concurrent = load(begin.state, binding);
assert.equal(concurrent.action.type, "hello");
assert.equal(concurrent.state.hellos.size, 2);
assert.equal(concurrent.state.nextHello, 2);
const first = step(concurrent.state, { type: "hello-completed", id: 0, sessionId });
assert.equal(first.state.hellos.size, 1);
assert.equal(step(first.state, { type: "hello-failed", id: 1 }).state.cached, first.state.cached);
assert.equal(
  step(first.state, { type: "hello-completed", id: 1, sessionId: "wrong" }).state.cached,
  first.state.cached,
);
assert.equal(step(begin.state, { type: "hello-failed", id: 0 }).state.phase, "cleared");
assert.equal(step(concurrent.state, { type: "hello-failed", id: 0 }).state.phase, "refreshing");
for (const observed of [undefined, null, "wrong", 1]) {
  const mismatch = step(begin.state, { type: "hello-completed", id: 0, sessionId: observed });
  assert.equal(mismatch.rejection?.code, "wrong-session");
  assert.equal(mismatch.state.cached, undefined);
  assert.equal(mismatch.state.hellos.size, 0);
}
for (const event of [
  { type: "hello-failed", id: 99 },
  { type: "hello-completed", id: 99, sessionId },
] satisfies Event[]) {
  const result = step(ready.state, event);
  assert.equal(result.rejection?.code, "unknown-hello");
  assert.equal(result.state, ready.state);
}

for (const state of [initial, begin.state, ready.state]) {
  const cleared = step(state, { type: "clear" }).state;
  assert.equal(cleared.cached, undefined);
  assert.equal(cleared.phase, "cleared");
  assert.equal(cleared.hellos, state.hellos);
  assert.equal(step(cleared, { type: "require-binding" }).rejection?.code, "not-attached");
  for (const type of ["shutdown", "request-failed"] as const) {
    assert.equal(step(state, { type }).state, state);
  }
}
assert.deepEqual(step(ready.state, { type: "require-binding" }).action, {
  type: "request",
  binding,
});

// Clear fences older work while shutdown alone preserves the existing state contract.
for (const type of ["clear", "shutdown"] as const) {
  const cleared = step(begin.state, { type }).state;
  const late = step(cleared, { type: "hello-completed", id: 0, sessionId });
  assert.equal(late.rejection, undefined);
  assert.equal(late.state.phase, type === "clear" ? "cleared" : "valid");
  assert.deepEqual(late.state.cached?.loaded.binding, type === "clear" ? undefined : binding);
}
const secondRefresh = step(begin.state, { type: "refresh" });
const failedRefresh = step(secondRefresh.state, {
  type: "binding-unavailable",
  id: (secondRefresh.action as { type: "load"; id: number }).id,
});
const independentHello = step(failedRefresh.state, { type: "hello-completed", id: 0, sessionId });
assert.equal(independentHello.state.phase, "valid");
assert.equal(independentHello.state.cached?.loaded.binding.token, binding.token);
// An async file read begun before clear cannot start an old hello when it resolves later.
const loading = step(initial, { type: "refresh" });
const clearedLoading = step(loading.state, { type: "clear" }).state;
const staleLoad = step(clearedLoading, {
  type: "binding-loaded",
  id: 0,
  value: binding,
  identity,
  socketPathSafe: true,
});
assert.equal(staleLoad.rejection, undefined);
assert.equal(staleLoad.action.type, "none");
assert.equal(staleLoad.state.hellos.size, 0);
const freshLoad = load(staleLoad.state, binding);
assert.equal(freshLoad.action.type, "hello");
const freshReady = step(freshLoad.state, { type: "hello-completed", id: 0, sessionId });
assert.equal(freshReady.state.phase, "valid");
// Last completion wins, even if it belongs to an older file observation.
const changed = load(begin.state, { ...binding, token: "03".repeat(32) });
const newer = step(changed.state, { type: "hello-completed", id: 1, sessionId });
const older = step(newer.state, { type: "hello-completed", id: 0, sessionId });
assert.equal(older.state.cached?.loaded.binding.token, binding.token);

// Reducer calls leave the caller-owned data untouched.
assert.deepEqual(identity, { device: 1, inode: 2, size: 200, modifiedMs: 3 });
assert.equal(initial.phase, "unloaded");
console.log("egress credential machine checks passed");
