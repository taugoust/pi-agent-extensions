import assert from "node:assert/strict";
import { test } from "node:test";
import { step, type State, type Event } from "./goal-boundary-machine.ts";
import type { ActiveGoal } from "../../shared/goal-state.ts";
const goal = { id: "goal", activationId: "activation", status: "active" } as ActiveGoal;
const state = (patch: Partial<State> = {}): State => ({
  activeGoal: goal,
  agentRunToolAttempted: false,
  ...patch,
});
const plan = (event: Event, snapshot = state()) => {
  const before = structuredClone(snapshot);
  const result = step(snapshot, event);
  assert.deepEqual(snapshot, before);
  return result.plan;
};
const run: Extract<Event, { type: "run" }> = {
  type: "run",
  workflowOwned: true,
  activeWrapUp: false,
  activeRecovery: false,
  resetSafetyEpoch: false,
  toolsAvailable: true,
};
const recovery = {
  goalId: "goal",
  activationId: "activation",
  kind: "provider_retry" as const,
  automaticOwner: true,
};
const wrap = { goalId: "goal", activationId: "activation", delivered: true };
const marked = "text\n<!-- pi-goal-prompt:marker -->";

test("message phase selects custom continuation content and skips unrelated custom runs", () => {
  assert.equal(
    plan({ type: "message", messageType: "user", message: undefined, prompt: "manual" }).prompt,
    "manual",
  );
  for (const message of [undefined, null, "text", {}, { customType: "other" }])
    assert.equal(
      plan({ type: "message", messageType: "custom", message, prompt: "ignored" }).action,
      "skip",
    );
  for (const customType of ["goal-continuation", "goal-prompt"]) {
    const result = plan({
      type: "message",
      messageType: "custom",
      message: { customType, content: "owned" },
      prompt: "ignored",
    });
    assert.equal(result.prompt, "owned");
    assert.equal(result.customContinuation, customType === "goal-continuation");
  }
  assert.equal(
    plan({
      type: "message",
      messageType: "custom",
      message: {
        customType: "goal-continuation",
        content: [],
      },
      prompt: "ignored",
    }).prompt,
    "",
  );
});

test("ownership phase rejects stale custom runs and unowned copied markers", () => {
  const event: Extract<Event, { type: "ownership" }> = {
    type: "ownership",
    customContinuation: true,
    continuationGoalId: "goal",
    ownedGoalId: "goal",
    ownedBoundary: false,
    prompt: marked,
    workflowOwned: true,
  };
  assert.equal(plan(event).action, "continue");
  for (const patch of [
    { continuationGoalId: undefined },
    { continuationGoalId: "other" },
    { workflowOwned: false },
  ])
    assert.equal(plan({ ...event, ...patch }).action, "abort_cancelled");
  assert.equal(
    plan({ ...event, customContinuation: false, ownedGoalId: undefined }).action,
    "abort_unknown",
  );
  assert.equal(
    plan({ ...event, customContinuation: false, ownedGoalId: undefined, ownedBoundary: true })
      .action,
    "continue",
  );
  assert.equal(
    plan({ ...event, customContinuation: false, ownedGoalId: undefined, prompt: "manual" }).action,
    "continue",
  );
  assert.equal(
    plan({
      ...event,
      customContinuation: false,
      ownedGoalId: undefined,
      prompt: "<!-- pi-goal-continuation:marker -->",
    }).action,
    "abort_unknown",
  );
});

test("manual queue phase honors wrap-up, recovery and owned-boundary delivery priority", () => {
  const event: Extract<Event, { type: "manual_queue" }> = {
    type: "manual_queue",
    ownedBoundary: false,
  };
  assert.equal(plan(event).allowDeliveryFallback, true);
  assert.equal(plan({ ...event, ownedBoundary: true }).allowDeliveryFallback, false);
  assert.equal(plan({ ...event, ownedGoalId: "goal" }).allowDeliveryFallback, false);
  assert.equal(plan(event, state({ goalRecovery: recovery })).allowDeliveryFallback, false);
  const budget = state({ activeGoal: { ...goal, status: "budget_limited" }, budgetWrapUp: wrap });
  assert.equal(plan(event, budget).consumeManual, false);
  assert.equal(plan(event, state({ budgetWrapUp: wrap })).consumeManual, true);
});

test("queued follow-up effects retain their safety-reset policy", () => {
  assert.equal(plan({ type: "queued_input" }).beginFollowUp, false);
  assert.equal(plan({ type: "queued_input", behavior: "steer" }).beginFollowUp, false);
  const followUp = plan({ type: "queued_input", behavior: "followUp", resetSafetyEpoch: true });
  assert.equal(followUp.beginFollowUp, true);
  assert.equal(followUp.resetSafetyEpoch, true);
  assert.equal(plan({ type: "queued_input", behavior: "followUp" }).resetSafetyEpoch, false);
});

test("manual boundary wakes only fresh unmarked input and preserves collisions", () => {
  const event: Extract<Event, { type: "manual_boundary" }> = {
    type: "manual_boundary",
    ownedBoundary: false,
    prompt: "manual",
    activeRecovery: false,
  };
  const waiting = state({ activeGoal: { ...goal, waiting: { reason: "external" } } });
  assert.deepEqual(plan(event, waiting), {
    action: "manual_boundary",
    clearStale: true,
    wakeUserInput: true,
    collide: true,
  });
  assert.equal(plan(event).wakeUserInput, false);
  for (const patch of [
    { ownedGoalId: "goal" },
    { ownedBoundary: true },
    { prompt: marked },
    { activeRecovery: true },
    { queuedBehavior: "steer" as const },
  ])
    assert.equal(plan({ ...event, ...patch }, waiting).clearStale, false);
  assert.equal(plan(event, { ...waiting, budgetWrapUp: wrap }).clearStale, false);
  assert.equal(plan({ ...event, queuedBehavior: "followUp" }, waiting).clearStale, true);
  assert.equal(plan({ ...event, ownedGoalId: "goal" }).collide, false);
  assert.equal(plan({ ...event, ownedBoundary: true }).collide, false);
});

test("run phase preserves workflow loss, wrap-up, foreign prompts and inactive precedence", () => {
  assert.equal(plan({ ...run, workflowOwned: false }).action, "lost_workflow");
  assert.equal(plan({ ...run, activeWrapUp: true, ownedGoalId: "other" }).action, "budget_wrapup");
  assert.equal(plan({ ...run, activeWrapUp: true }).origin, "manual");
  const foreign = plan({ ...run, ownedGoalId: "other", toolsAvailable: false });
  assert.equal(foreign.action, "foreign_owned");
  assert.equal(foreign.pauseUnavailable, true);
  assert.equal(foreign.abortUnavailable, false);
  assert.equal(plan({ ...run, ownedGoalId: "other" }).pauseUnavailable, false);
  const stopped = state({ activeGoal: { ...goal, status: "paused" } });
  assert.equal(
    plan({ ...run, ownedGoalId: "other", toolsAvailable: false }, stopped).pauseUnavailable,
    false,
  );
  assert.equal(plan(run, stopped).action, "inactive");
  assert.equal(plan(run, state({ activeGoal: undefined })).action, "inactive");
  assert.equal(plan({ ...run, workflowOwned: false }, stopped).action, "inactive");
});

test("run phase classifies origin and admits safety reset only for matching owned prompts", () => {
  assert.equal(plan(run).origin, "manual");
  assert.equal(plan({ ...run, continuationGoalId: "goal" }).origin, "automatic");
  assert.equal(
    plan({ ...run, activeRecovery: true }, state({ goalRecovery: recovery })).origin,
    "automatic",
  );
  assert.equal(
    plan(
      { ...run, activeRecovery: true },
      state({
        goalRecovery: {
          ...recovery,
          automaticOwner: false,
        },
      }),
    ).origin,
    "manual",
  );
  assert.equal(plan({ ...run, activeRecovery: true }).origin, "manual");
  assert.equal(plan({ ...run, toolsAvailable: false }).pauseUnavailable, true);
  assert.equal(plan({ ...run, ownedGoalId: "goal" }).abortUnavailable, true);
  assert.equal(plan(run).abortUnavailable, false);
  assert.equal(
    plan({ ...run, goalPromptGoalId: "goal", resetSafetyEpoch: true }).resetSafetyEpoch,
    true,
  );
  assert.equal(
    plan({ ...run, goalPromptGoalId: "other", resetSafetyEpoch: true }).resetSafetyEpoch,
    false,
  );
  assert.equal(plan({ ...run, goalPromptGoalId: "goal" }).resetSafetyEpoch, false);
});
