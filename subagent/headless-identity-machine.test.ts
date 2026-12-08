import { test } from "node:test";
import assert from "node:assert/strict";
import { step, type Identity } from "./headless-identity-machine.ts";
const expected: Identity = {
  execution: "rpc-headless",
  ownerSessionId: "owner",
  ownerToken: "owner-epoch",
  groupId: "group",
  taskId: "task",
  childId: "child",
  attempt: 2,
  activityCwd: "/repo/worker-worktree",
  cleanupWorktreesOnReap: true,
  automaticWorktrees: true,
  workerEpoch: "worker-epoch",
};
test("manifest identity rejects each mismatching identity independently", () => {
  const state = { expected };
  assert.deepEqual(step(state, { type: "manifest", observed: { ...expected } }), { state });
  for (const field of [
    "execution",
    "ownerSessionId",
    "ownerToken",
    "groupId",
    "taskId",
    "childId",
    "attempt",
  ] as const) {
    const observed = { ...expected, [field]: field === "attempt" ? 3 : "other" };
    assert.equal(step(state, { type: "manifest", observed }).rejection, "identity");
  }
  for (const [field, rejection] of [
    ["activityCwd", "checkout"],
    ["cleanupWorktreesOnReap", "cleanup-policy"],
    ["automaticWorktrees", "automatic-policy"],
  ] as const) {
    assert.equal(
      step(state, {
        type: "manifest",
        observed: {
          ...expected,
          [field]: field === "activityCwd" ? "/repo/harness-worktree" : false,
        },
      }).rejection,
      rejection,
    );
  }
});
test("legacy absent policies normalize to false but not to true", () => {
  const state = {
    expected: {
      ...expected,
      activityCwd: undefined,
      cleanupWorktreesOnReap: undefined,
      automaticWorktrees: undefined,
    },
  };
  assert.equal(
    step(state, {
      type: "manifest",
      observed: {
        ...state.expected,
        activityCwd: "/other",
        cleanupWorktreesOnReap: false,
        automaticWorktrees: false,
      },
    }).rejection,
    undefined,
  );
});
test("target ownership and worker epoch remain separate exact checks", () => {
  const state = { expected };
  const target = {
    type: "target" as const,
    owner: expected.ownerSessionId,
    taskId: expected.taskId,
    childId: expected.childId,
    workerEpoch: expected.workerEpoch!,
  };
  assert.equal(step(state, target).rejection, undefined);
  for (const field of ["owner", "taskId", "childId"] as const)
    assert.equal(step(state, { ...target, [field]: "other" }).rejection, "ownership");
  assert.equal(step(state, { ...target, workerEpoch: "other" }).rejection, "epoch");
});
test("operator observations require a supported service and the exact session authority", () => {
  const state = { operatorOwner: "owner" };
  for (const version of [undefined, 0, 2, "1"])
    assert.equal(
      step(state, { type: "operator-service", version, hasStatus: true }).rejection,
      "operator-unavailable",
    );
  assert.equal(
    step(state, { type: "operator-service", version: 1, hasStatus: false }).rejection,
    "operator-unavailable",
  );
  assert.equal(
    step(state, { type: "operator-service", version: 1, hasStatus: true }).rejection,
    undefined,
  );
  for (const enabled of [true, false])
    assert.deepEqual(step(state, { type: "operator-mode", sessionId: "owner", enabled }), {
      state,
      enabled,
    });
  for (const [sessionId, enabled] of [
    ["other", true],
    [undefined, true],
    ["owner", "true"],
    ["owner", undefined],
  ])
    assert.equal(
      step(state, { type: "operator-mode", sessionId, enabled }).rejection,
      "operator-invalid",
    );
});
test("worker and operator contexts reject mismatched event kinds", () => {
  const operator = { operatorOwner: "owner" };
  const worker = { expected };
  assert.equal(step(operator, { type: "manifest", observed: expected }).rejection, "context");
  assert.equal(
    step(operator, {
      type: "target",
      owner: "owner",
      taskId: "task",
      childId: "child",
      workerEpoch: "epoch",
    }).rejection,
    "context",
  );
  assert.equal(
    step(worker, { type: "operator-service", version: 1, hasStatus: true }).rejection,
    "context",
  );
  assert.equal(
    step(worker, { type: "operator-mode", sessionId: "owner", enabled: true }).rejection,
    "context",
  );
});
