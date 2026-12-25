import assert from "node:assert/strict";
import { test } from "node:test";
import {
  refusalNotice,
  refusalPolicy,
  reapOutcome,
  step,
  type WorktreePolicyEvent,
} from "./native-reap-policy-machine.ts";

const policy = (patch: Partial<WorktreePolicyEvent> = {}) =>
  step({
    type: "worktreePolicy",
    superseded: false,
    hasOwnWorktree: true,
    borrowedWorktree: false,
    cleanupRequested: false,
    cleanupConfigured: false,
    ...patch,
  }).decision;

test("owned worktree gets merged cleanup without dropping descendant scope", () => {
  assert.deepEqual(policy(), { cleanup: true, mergedRootPolicy: true });
});

test("dirty dead Goal refusal is not swallowed for an owned root", () => {
  assert.deepEqual(
    refusalPolicy({
      type: "reapRefusalPolicy",
      cleanupEnabled: true,
      deadGoalAttempt: true,
      mergedRootPolicy: true,
      root: { ownerSessionId: "owner", taskId: "root", childId: "root-child" },
      blocked: [
        { ownerSessionId: "owner", taskId: "root", childId: "root-child", remainingFiles: true },
      ],
    }).decision,
    { keepRefused: false },
  );
  assert.deepEqual(
    refusalPolicy({
      type: "reapRefusalPolicy",
      cleanupEnabled: true,
      deadGoalAttempt: true,
      mergedRootPolicy: false,
      root: { ownerSessionId: "owner", taskId: "root", childId: "root-child" },
      blocked: [{ ownerSessionId: "other", taskId: "child", childId: "child-id" }],
    }).decision,
    { keepRefused: true },
  );
  assert.deepEqual(
    refusalPolicy({
      type: "reapRefusalPolicy",
      cleanupEnabled: true,
      deadGoalAttempt: true,
      mergedRootPolicy: true,
      root: { ownerSessionId: "owner", taskId: "root", childId: "root-child" },
      blocked: [{ ownerSessionId: "other", taskId: "child", childId: "child-id" }],
    }).decision,
    { keepRefused: true },
  );
});

test("dirty descendants refuse dead Goal reap with or without an owned coordinator root", () => {
  for (const mergedRootPolicy of [true, false]) {
    const event = {
      type: "reapRefusalPolicy" as const,
      cleanupEnabled: true,
      deadGoalAttempt: true,
      mergedRootPolicy,
      root: { ownerSessionId: "owner", taskId: "root", childId: "root-child" },
      blocked: [
        { ownerSessionId: "nested", taskId: "leaf", childId: "leaf-child", remainingFiles: true },
      ],
    };
    assert.deepEqual(step(event).decision, { keepRefused: false });
    assert.deepEqual(
      step({
        ...event,
        blocked: event.blocked.map((record) => ({ ...record, remainingFiles: false })),
      }).decision,
      { keepRefused: true },
    );
  }
});

test("automatic dirty reap refusal notifies the parent and keeps the worker listed", () => {
  const outcome = reapOutcome({
    type: "reapOutcome",
    automatic: true,
    refused: true,
    workerReaped: false,
  }).decision;
  assert.deepEqual(outcome, { notifyRefusal: true, keepWorkerListed: true });
  const notice = refusalNotice({
    type: "reapRefusalNotice",
    id: "terminal",
    jobId: "job",
    childId: "child",
    displayName: "worker",
    state: "completed",
    reason: "worktree/partial.ts",
    workerReaped: false,
  });
  assert.equal(notice?.id, "terminal:reap-refusal");
  assert.deepEqual(
    reapOutcome({
      type: "reapOutcome",
      automatic: true,
      refused: true,
      workerReaped: true,
    }).decision,
    { notifyRefusal: false, keepWorkerListed: false },
  );
});

test("borrowed roots stay distinct while configured and explicit cleanup keep merge guards", () => {
  assert.deepEqual(policy({ borrowedWorktree: true }), {
    cleanup: false,
    mergedRootPolicy: false,
  });
  assert.deepEqual(policy({ superseded: true }), {
    cleanup: false,
    mergedRootPolicy: false,
  });
  assert.deepEqual(policy({ cleanupConfigured: true }), {
    cleanup: true,
    mergedRootPolicy: true,
  });
  assert.deepEqual(policy({ cleanupRequested: true }), {
    cleanup: true,
    mergedRootPolicy: true,
  });
});

test("a worktree kept only because its worker can't be observed doesn't stop the reap", () => {
  const event = {
    type: "reapRefusalPolicy" as const,
    cleanupEnabled: true,
    deadGoalAttempt: false,
    mergedRootPolicy: true,
    root: { ownerSessionId: "owner", taskId: "root", childId: "root-child" },
    blocked: [{ ownerSessionId: "owner", taskId: "root", childId: "root-child" }],
  };
  assert.deepEqual(refusalPolicy({ ...event, activityOnly: true }).decision, { keepRefused: true });
  assert.deepEqual(refusalPolicy({ ...event, activityOnly: false }).decision, {
    keepRefused: false,
  });
  assert.deepEqual(
    refusalPolicy({
      ...event,
      activityOnly: true,
      blocked: [{ ...event.blocked[0], remainingFiles: true }],
    }).decision,
    { keepRefused: false },
  );
});
