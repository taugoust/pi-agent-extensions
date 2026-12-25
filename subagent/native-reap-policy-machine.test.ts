import assert from "node:assert/strict";
import { test } from "node:test";
import {
  refusalNotice,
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

test("a non-worktree automatic reap failure remains visible and keeps the worker listed", () => {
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
    reason: "Worker job inventory is unavailable",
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
