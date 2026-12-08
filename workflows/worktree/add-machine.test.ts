import assert from "node:assert/strict";
import { test } from "node:test";
import { initialState, step, type Event, type State } from "./add-machine.ts";

const worktrees = [{ path: "/repo", branch: "main", head: "head-1" }];
function advance(events: Event[]): State {
  let state = initialState();
  for (const event of events) {
    const result = step(state, event);
    assert.equal(result.rejection, undefined, `${event.type} should be accepted`);
    state = result.state;
  }
  return state;
}
function pathState(): State {
  return advance([
    { type: "main", present: true, bare: false, pathExists: true },
    { type: "branch-input", value: "feat/test" },
    { type: "branch", name: "feat/test", localExists: false, worktrees },
    { type: "base-request", requested: "abc", defaultLabel: "main" },
    { type: "base-resolved", oid: "abc" },
  ]);
}
function previewState(): State {
  return step(pathState(), { type: "path", path: "/repo/worker", exists: false, registered: false })
    .state;
}
function confirmedState(): State {
  return step(previewState(), { type: "confirm", accepted: true }).state;
}
function readyState(): State {
  return step(confirmedState(), { type: "recheck-branch", localExists: false, worktrees }).state;
}
function existingBranchConfirmedState(): State {
  return advance([
    { type: "main", present: true, bare: false, pathExists: true },
    { type: "branch-input", value: "feat/test" },
    { type: "branch", name: "feat/test", localExists: true, worktrees },
    { type: "base-resolved", oid: "old" },
    { type: "path", path: "/repo/worker", exists: false, registered: false },
    { type: "confirm", accepted: true },
  ]);
}

test("add machine accepts each normal transition and created worktree verification", () => {
  const state = advance([
    { type: "main", present: true, bare: false, pathExists: true },
    { type: "branch-input", value: "feat/test" },
    { type: "branch", name: "feat/test", localExists: false, worktrees },
    { type: "base-request", requested: "abc", defaultLabel: "main" },
    { type: "base-resolved", oid: "abc" },
    { type: "path", path: "/repo/worker", exists: false, registered: false },
    { type: "preview" },
    { type: "confirm", accepted: true },
    { type: "recheck-path", exists: false, registered: false },
    { type: "recheck-branch", localExists: false, worktrees },
    { type: "recheck-path", exists: false, registered: false },
    { type: "created", worktrees: [{ pathMatches: true, branch: "feat/test", head: "abc" }] },
  ]);
  assert.deepEqual(state, {
    phase: "created",
    branch: "feat/test",
    branchExists: false,
    branchInput: "feat/test",
    baseRequest: { label: "abc", kind: "explicit-commit-ish" },
    base: { kind: "explicit-commit-ish", label: "abc", oid: "abc" },
    startOid: "abc",
    path: "/repo/worker",
  });
});

test("existing branches do not request new-branch Git arguments", () => {
  assert.equal(existingBranchConfirmedState().startOid, undefined);
  assert.equal(pathState().startOid, "abc");
});
test("main validation rejects missing, bare, and stale main worktrees", () => {
  for (const event of [
    { type: "main", present: false, bare: false, pathExists: false },
    { type: "main", present: true, bare: true, pathExists: true },
    { type: "main", present: true, bare: false, pathExists: false },
  ] as const)
    assert.ok(step(initialState(), event).rejection);
});

test("phase-invalid transitions reject", () => {
  const events: Event[] = [
    { type: "branch-input", value: "x" },
    { type: "branch-validation-failed" },
    { type: "branch", name: "feat/test", localExists: false, worktrees },
    { type: "base-request", requested: "x", defaultLabel: "main" },
    { type: "base-resolved", oid: "x" },
    { type: "path", path: "/x", exists: false, registered: false },
    { type: "preview" },
    { type: "confirm", accepted: true },
    { type: "recheck-path", exists: false, registered: false },
    { type: "recheck-branch", localExists: false, worktrees },
    { type: "recheck-branch-oid", branchOid: "x" },
    { type: "created", worktrees: [] },
  ];
  for (const event of events) assert.equal(step(initialState(), event).rejection, "phase");
});

test("branch input cancellation and empty input are reducer decisions", () => {
  const branchState = step(initialState(), {
    type: "main",
    present: true,
    bare: false,
    pathExists: true,
  }).state;
  assert.equal(step(branchState, { type: "branch-input", value: " " }).rejection, "empty-branch");
  assert.equal(
    step(branchState, { type: "branch-input", value: undefined }).state.phase,
    "cancelled",
  );
});

test("branch validation failures and occupancy are reducer decisions", () => {
  const state = advance([
    { type: "main", present: true, bare: false, pathExists: true },
    { type: "branch-input", value: "feat/test" },
  ]);
  assert.equal(step(state, { type: "branch-validation-failed" }).rejection, "invalid-branch");
  assert.equal(
    step(state, {
      type: "branch",
      name: "feat/test",
      localExists: false,
      worktrees: [...worktrees, { path: "/other", branch: "feat/test", head: "x" }],
    }).rejection,
    "occupied-branch",
  );
  assert.equal(
    step(state, { type: "branch", name: "other", localExists: false, worktrees }).rejection,
    "invalid-provenance",
  );
});

test("branch observation chooses existing-base or start-point effects", () => {
  const next = advance([
    { type: "main", present: true, bare: false, pathExists: true },
    { type: "branch-input", value: "feat/test" },
  ]);
  const newBranch = step(next, {
    type: "branch",
    name: "feat/test",
    localExists: false,
    worktrees,
  });
  assert.equal(newBranch.effect, "request-start");
  const existing = step(next, { type: "branch", name: "feat/test", localExists: true, worktrees });
  assert.equal(existing.effect, "resolve-existing-base");
  assert.deepEqual(existing.state.baseRequest, {
    label: "feat/test",
    kind: "existing-local-branch",
  });
});

test("base request owns provenance selection and handles detached HEAD", () => {
  const newBranch = advance([
    { type: "main", present: true, bare: false, pathExists: true },
    { type: "branch-input", value: "feat/test" },
    { type: "branch", name: "feat/test", localExists: false, worktrees },
  ]);
  const defaultBase = step(newBranch, {
    type: "base-request",
    requested: "",
    defaultLabel: "main",
  });
  assert.deepEqual(defaultBase.state.baseRequest, { label: "main", kind: "current-branch" });
  assert.equal(
    step(newBranch, { type: "base-request", requested: "", defaultLabel: undefined }).rejection,
    "missing-start",
  );
  assert.equal(
    step(newBranch, { type: "base-request", requested: undefined, defaultLabel: "main" }).state
      .phase,
    "cancelled",
  );
  const explicit = step(newBranch, {
    type: "base-request",
    requested: "abc",
    defaultLabel: "main",
  });
  assert.deepEqual(explicit.state.baseRequest, { label: "abc", kind: "explicit-commit-ish" });
  assert.equal(
    step(explicit.state, { type: "base-resolved", oid: "" }).rejection,
    "invalid-provenance",
  );
  assert.equal(
    step(existingBranchConfirmedState(), {
      type: "base-request",
      requested: undefined,
      defaultLabel: "feat/test",
    }).rejection,
    "phase",
  );
});

test("path decision rejects existing, unsafe, and registered paths", () => {
  const state = pathState();
  assert.equal(
    step(state, { type: "path", path: "/x", exists: true, registered: false }).rejection,
    "path-exists",
  );
  assert.equal(
    step(state, {
      type: "path",
      path: "/x",
      exists: false,
      unsafeAncestor: "/link",
      registered: false,
    }).rejection,
    "unsafe-path",
  );
  assert.equal(
    step(state, { type: "path", path: "/x", exists: false, registered: true }).rejection,
    "registered-path",
  );
});

test("confirmation can cancel and cancel event is terminal", () => {
  const cancelled = step(previewState(), { type: "confirm", accepted: false });
  assert.equal(cancelled.state.phase, "cancelled");
  assert.equal(step(cancelled.state, { type: "cancel" }).rejection, "phase");
  assert.equal(step(previewState(), { type: "cancel" }).state.phase, "cancelled");
  assert.equal(step(initialState(), { type: "cancel" }).state.phase, "cancelled");
});

test("post-confirmation path checks reject all newly observed conflicts", () => {
  const state = confirmedState();
  assert.equal(
    step(state, { type: "recheck-path", exists: true, registered: false }).rejection,
    "path-exists",
  );
  assert.equal(
    step(state, { type: "recheck-path", exists: false, unsafeAncestor: "/link", registered: false })
      .rejection,
    "unsafe-path",
  );
  assert.equal(
    step(state, { type: "recheck-path", exists: false, registered: true }).rejection,
    "registered-path",
  );
});

test("post-confirmation branch observation rejects occupancy and existence change", () => {
  const state = confirmedState();
  assert.equal(
    step(state, {
      type: "recheck-branch",
      localExists: false,
      worktrees: [...worktrees, { path: "/other", branch: "feat/test", head: "x" }],
    }).rejection,
    "occupied-branch",
  );
  assert.equal(
    step(state, { type: "recheck-branch", localExists: true, worktrees }).rejection,
    "branch-changed",
  );
  const existing = existingBranchConfirmedState();
  assert.equal(
    step(existing, { type: "recheck-branch", localExists: false, worktrees }).rejection,
    "branch-changed",
  );
  const oidCheck = step(existing, { type: "recheck-branch", localExists: true, worktrees });
  assert.equal(oidCheck.effect, "resolve-branch-oid");
  assert.equal(
    step(oidCheck.state, { type: "recheck-branch-oid", branchOid: "new" }).rejection,
    "branch-moved",
  );
  assert.equal(
    step(oidCheck.state, { type: "recheck-branch-oid", branchOid: "old" }).state.phase,
    "ready",
  );
});

test("created record must match expected path, branch, and approved base", () => {
  const state = readyState();
  assert.equal(
    step(state, {
      type: "created",
      worktrees: [
        { pathMatches: true, branch: "other", head: "abc" },
        { pathMatches: true, branch: "feat/test", head: "abc" },
      ],
    }).rejection,
    "created-worktree-mismatch",
  );
  for (const observed of [
    { pathMatches: false, branch: "feat/test", head: "abc" },
    { pathMatches: true, branch: "other", head: "abc" },
    { pathMatches: true, branch: "feat/test", head: "other" },
  ])
    assert.equal(
      step(state, { type: "created", worktrees: [observed] }).rejection,
      "created-worktree-mismatch",
    );
  assert.equal(
    step(state, {
      type: "created",
      worktrees: [{ pathMatches: true, branch: "feat/test", head: "abc" }],
    }).state.phase,
    "created",
  );
});

test("explicit base remains approved independently of unrelated main HEAD movement", () => {
  const state = advance([
    { type: "main", present: true, bare: false, pathExists: true },
    { type: "branch-input", value: "feat/test" },
    { type: "branch", name: "feat/test", localExists: false, worktrees },
    { type: "base-request", requested: "old-main", defaultLabel: "main" },
    { type: "base-resolved", oid: "old" },
    { type: "path", path: "/repo/worker", exists: false, registered: false },
    { type: "confirm", accepted: true },
  ]);
  assert.equal(
    step(state, {
      type: "recheck-branch",
      localExists: false,
      worktrees: [{ path: "/repo", branch: "main", head: "new-main" }],
    }).state.phase,
    "ready",
  );
});
