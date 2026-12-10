import assert from "node:assert/strict";
import { test } from "node:test";
import { validateObjective } from "./command.ts";
import { normalizeGoalWait, MAX_GOAL_WAIT_REASON_LENGTH } from "./wait.ts";
import { validateProgressMutation } from "../../progress/progress-state.ts";
import { validateSavedGoalControl } from "../saved-goal-control.ts";
import { MAX_GOAL_OBJECTIVE_LENGTH } from "../../shared/goal-text-limits.ts";

const objective = "x".repeat(MAX_GOAL_OBJECTIVE_LENGTH);

test("new Goal objectives are capped at 200 characters", () => {
  assert.equal(validateObjective(objective), undefined);
  assert.notEqual(validateObjective(`${objective}x`), undefined);
  assert.throws(() =>
    validateProgressMutation({
      action: "create",
      request_id: "request",
      objective: `${objective}x`,
      steps: [],
    }),
  );
  assert.equal(
    validateProgressMutation({
      action: "create",
      request_id: "request",
      objective,
      steps: [],
    }).objective,
    objective,
  );
  const savedCreate = {
    action: "create",
    scope: "saved",
    request_id: "request",
    objective,
  };
  assert.doesNotThrow(() => validateSavedGoalControl(savedCreate));
  assert.throws(() => validateSavedGoalControl({ ...savedCreate, objective: `${objective}x` }));
});

test("new wait reasons are capped while legacy stored waits remain readable", () => {
  assert.equal(MAX_GOAL_WAIT_REASON_LENGTH, 160);
  assert.equal(normalizeGoalWait({ reason: "x".repeat(160) })?.reason.length, 160);
  assert.equal(normalizeGoalWait({ reason: "x".repeat(1_000) })?.reason.length, 1_000);
  assert.equal(normalizeGoalWait({ reason: "x".repeat(1_001) }), undefined);
});
