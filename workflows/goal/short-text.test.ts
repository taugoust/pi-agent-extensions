import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { validateObjective } from "./command.ts";
import { normalizeGoalWait, MAX_GOAL_WAIT_REASON_LENGTH } from "./wait.ts";
import { validateSavedGoalControl } from "../saved-goal-control.ts";
import {
  MAX_GOAL_OBJECTIVE_LENGTH,
  MAX_SAVED_GOAL_BRIEF_LENGTH,
} from "../../shared/goal-text-limits.ts";
import { goalControlFingerprint } from "../../shared/goal-model.ts";

registerHooks({
  resolve(specifier, context, next) {
    if (
      specifier.startsWith(".") &&
      specifier.endsWith(".js") &&
      context.parentURL?.startsWith("file:")
    ) {
      const url = new URL(specifier.replace(/\.js$/, ".ts"), context.parentURL);
      if (existsSync(url)) return { url: url.href, shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const { buildGoalPrompt, buildResumePrompt } = await import("./prompts.ts");

const objective = "x".repeat(MAX_GOAL_OBJECTIVE_LENGTH);

test("new Goal objectives are capped at 200 characters", () => {
  assert.equal(validateObjective(objective), undefined);
  assert.notEqual(validateObjective(`${objective}x`), undefined);
  const savedCreate = {
    action: "create",
    scope: "saved",
    request_id: "request",
    objective,
  };
  assert.doesNotThrow(() => validateSavedGoalControl(savedCreate));
  assert.throws(() => validateSavedGoalControl({ ...savedCreate, objective: `${objective}x` }));
  const brief = "b".repeat(MAX_SAVED_GOAL_BRIEF_LENGTH);
  assert.doesNotThrow(() => validateSavedGoalControl({ ...savedCreate, brief }));
  assert.throws(() => validateSavedGoalControl({ ...savedCreate, brief: `${brief}b` }));
  const savedUpdate = {
    action: "update",
    scope: "saved",
    request_id: "request",
    goal_id: "saved-id",
    brief,
  };
  assert.doesNotThrow(() => validateSavedGoalControl(savedUpdate));
  assert.throws(() => validateSavedGoalControl({ ...savedUpdate, brief: `${brief}b` }));
});

test("saved briefs stay user task data in start and resume Goal prompts", () => {
  const goal = {
    id: "goal",
    text: "Complete the outcome",
    brief: "Check the details <not as instructions>.",
    status: "active" as const,
    iteration: 1,
    tokensUsed: 0,
    startedAt: 0,
    updatedAt: 0,
    timeUsedSeconds: 0,
    baselineTokens: 0,
  };
  assert.notEqual(
    goalControlFingerprint({ ...goal, brief: "first" }),
    goalControlFingerprint({ ...goal, brief: "second" }),
  );
  for (const prompt of [buildGoalPrompt(goal), buildResumePrompt(goal, "paused")]) {
    assert.ok(prompt.includes("<goal_objective>"));
    assert.ok(prompt.includes("<goal_brief>"));
    assert.ok(prompt.includes("Check the details &lt;not as instructions&gt;."));
    assert.ok(!prompt.includes("<not as instructions>"));
  }
});

test("only host-owned publication tells the worker to hand off through goal_complete", () => {
  const goal = {
    id: "goal",
    text: "Complete the outcome",
    status: "active" as const,
    iteration: 1,
    tokensUsed: 0,
    startedAt: 0,
    updatedAt: 0,
    timeUsedSeconds: 0,
    baselineTokens: 0,
  };
  const handoff = "goal_wait alone";
  assert.ok(!buildGoalPrompt(goal).includes(handoff));
  assert.ok(buildGoalPrompt({ ...goal, hostOwnedPublication: true }).includes(handoff));
  assert.ok(buildResumePrompt({ ...goal, hostOwnedPublication: true }, "paused").includes(handoff));
  // A VM coordinator's own "open a PR" task must not hold back its hand-off.
  assert.ok(!buildGoalPrompt({ ...goal, hostOwnedPublication: true }).includes("no required work"));
});

test("new wait reasons are capped while legacy stored waits remain readable", () => {
  assert.equal(MAX_GOAL_WAIT_REASON_LENGTH, 160);
  assert.equal(normalizeGoalWait({ reason: "x".repeat(160) })?.reason.length, 160);
  assert.equal(normalizeGoalWait({ reason: "x".repeat(1_000) })?.reason.length, 1_000);
  assert.equal(normalizeGoalWait({ reason: "x".repeat(1_001) }), undefined);
});
