import assert from "node:assert/strict";
import { test } from "node:test";
import { step, type State, type Event } from "./session-machine.ts";

const source = "/repo/.pi/sessions/source.jsonl";
const target = "/repo/.git/worktrees/linked";
const targetSession = "/pi/sessions/target.jsonl";
const branch = [{ type: "custom", id: "entry", parentId: null }] as never[];
const sourceEvent = (overrides: Partial<Extract<Event, { type: "source-observed" }>> = {}) => ({
  type: "source-observed" as const,
  targetPath: target,
  expectedCwd: target,
  sourceFile: source,
  sourceExists: true,
  persistedLeaf: "leaf-1",
  activeLeaf: "leaf-1",
  persistedHasActiveLeaf: true,
  branch,
  entries: branch,
  ...overrides,
});
const serialization: State = {
  phase: "serialization-requested",
  targetPath: target,
  expectedCwd: target,
  entries: branch,
  parentSession: source,
  expectedLeaf: "leaf-1",
};

function accepted(state: State, event: Event): State {
  const result = step(state, event);
  assert.equal(result.accepted, true);
  return result.state;
}

test("same persisted leaf selects a fork and makes its session path ready", () => {
  let state = accepted({ phase: "preparing" }, sourceEvent());
  assert.deepEqual(state, { phase: "fork-requested", targetPath: target });
  state = accepted(state, { type: "fork-created", sessionPath: targetSession, exists: true });
  assert.deepEqual(state, { phase: "ready", sessionPath: targetSession });
});

test("persisted branch mismatch serializes the live branch and parent provenance", () => {
  const state = accepted(
    { phase: "preparing" },
    sourceEvent({ persistedLeaf: "other", activeLeaf: "leaf-1" }),
  );
  assert.deepEqual(state, serialization);
});

test("missing source serializes the live branch without parent provenance", () => {
  const state = accepted(
    { phase: "preparing" },
    sourceEvent({ sourceFile: undefined, sourceExists: false }),
  );
  assert.deepEqual(state, { ...serialization, parentSession: undefined });
});

test("empty in-memory session serializes an empty root", () => {
  const state = accepted(
    { phase: "preparing" },
    sourceEvent({
      sourceFile: undefined,
      sourceExists: false,
      activeLeaf: null,
      branch: [],
      entries: [],
    }),
  );
  assert.deepEqual(state, {
    phase: "serialization-requested",
    targetPath: target,
    expectedCwd: target,
    entries: [],
    parentSession: undefined,
    expectedLeaf: null,
  });
});

test("target header/file availability and serialized cwd/leaf determine success", () => {
  let state = accepted(serialization, {
    type: "target-created",
    targetFile: targetSession,
    headerAvailable: true,
  });
  assert.deepEqual(state, { ...serialization, phase: "target-created", targetFile: targetSession });
  state = accepted(state, { type: "serialized", cwd: target, leaf: "leaf-1" });
  state = accepted(state, { type: "prepared", sessionPath: targetSession });
  state = accepted(state, { type: "switch-result", cancelled: false });
  assert.deepEqual(state, { phase: "switched", sessionPath: targetSession });
});

test("cancellation retains the exact prepared path", () => {
  let state = accepted(
    { phase: "preparing" },
    sourceEvent({
      sourceFile: undefined,
      sourceExists: false,
      activeLeaf: null,
      branch: [],
      entries: [],
    }),
  );
  state = accepted(state, {
    type: "target-created",
    targetFile: targetSession,
    headerAvailable: true,
  });
  state = accepted(state, { type: "serialized", cwd: target, leaf: null });
  state = accepted(state, { type: "prepared", sessionPath: targetSession });
  state = accepted(state, { type: "switch-result", cancelled: true });
  assert.deepEqual(state, { phase: "cancelled", sessionPath: targetSession });
});

test("invalid source branch, fork output, target metadata and verification reject", () => {
  const missingBranch = step(
    { phase: "preparing" },
    sourceEvent({ persistedLeaf: "other", activeLeaf: "missing", persistedHasActiveLeaf: false }),
  );
  assert.equal(missingBranch.accepted, false);

  const fork = { phase: "fork-requested", targetPath: target } satisfies State;
  assert.equal(
    step(fork, { type: "fork-created", sessionPath: undefined, exists: false }).accepted,
    false,
  );

  for (const event of [
    { type: "target-created", targetFile: undefined, headerAvailable: true },
    { type: "target-created", targetFile: targetSession, headerAvailable: false },
  ] as Event[]) {
    const result = step(serialization, event);
    assert.equal(result.accepted, false);
  }
  const created = accepted(serialization, {
    type: "target-created",
    targetFile: targetSession,
    headerAvailable: true,
  });
  for (const event of [
    { type: "serialized", cwd: "/different/linked/worktree", leaf: "leaf-1" },
    { type: "serialized", cwd: target, leaf: "unexpected" },
  ] as Event[]) {
    const result = step(created, event);
    assert.equal(result.accepted, false);
  }
});
