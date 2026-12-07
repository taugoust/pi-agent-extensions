import assert from "node:assert/strict";
import { test } from "node:test";
import { initialState, ownsRun, step, type State, type Event } from "./managed-run-machine.ts";

const identity = { runId: "run", generation: 1 };
const bound = () => step(initialState(), { type: "bind" }).state;
const starting = () => step(bound(), { type: "start", ...identity, activeGoal: false }).state;
const active = () =>
  step(starting(), { type: "activated", ...identity, goalId: "goal", activationId: "activation" })
    .state;
function rejected(state: State, event: Event, code: string) {
  const before = structuredClone(state);
  const result = step(state, event);
  assert.equal(result.rejection, code);
  assert.deepEqual(state, before);
  assert.equal(result.state, state);
}

test("binding and unbinding fence all old work and reset session reservations", () => {
  const state = active();
  for (const type of ["bind", "unbind"] as const) {
    const next = step(state, { type }).state;
    assert.equal(next.generation, 2);
    assert.equal(next.bound, type === "bind");
    assert.equal(next.run, undefined);
    assert.deepEqual(next.usedRunIds, []);
    assert.equal(ownsRun(next, identity), false);
  }
  rejected(initialState(), { type: "start", ...identity, activeGoal: false }, "NO_ACTIVE_SESSION");
  const rebound = step(state, { type: "bind" }).state;
  assert.equal(
    step(rebound, { type: "start", ...identity, generation: 2, activeGoal: false }).rejection,
    undefined,
  );
});

test("start reserves IDs until the session ends, even after activation failure or terminal", () => {
  const state = starting();
  assert.equal(step(bound(), { type: "check-start", ...identity }).rejection, undefined);
  rejected(state, { type: "check-start", ...identity }, "RUN_ID_IN_USE");
  assert.deepEqual(state.usedRunIds, ["run"]);
  assert.equal(state.run?.cancelRequested, false);
  rejected(state, { type: "start", ...identity, activeGoal: false }, "RUN_ID_IN_USE");
  rejected(bound(), { type: "start", ...identity, activeGoal: true }, "GOAL_ALREADY_EXISTS");
  rejected(
    state,
    { type: "start", ...identity, runId: "other", activeGoal: false },
    "GOAL_ALREADY_EXISTS",
  );
  const closed = step(state, { type: "close", ...identity }).state;
  rejected(closed, { type: "start", ...identity, activeGoal: false }, "RUN_ID_IN_USE");
  assert.equal(
    step(closed, { type: "start", ...identity, runId: "next", activeGoal: false }).rejection,
    undefined,
  );
});

test("every identity-bearing event rejects stale generations and missing runs", () => {
  const events: Event[] = [
    { type: "start", ...identity, activeGoal: false },
    { type: "check-start", ...identity },
    { type: "activated", ...identity, goalId: "g", activationId: "a" },
    { type: "cancel", ...identity },
    { type: "close", ...identity },
    { type: "status", ...identity, status: "active" },
    { type: "observe", ...identity, snapshot: { goalId: "g", status: "active" } },
    { type: "cancel-active", ...identity },
    { type: "ready", ...identity },
    { type: "activation-failed", ...identity },
  ];
  for (const event of events) {
    rejected(active(), { ...event, generation: 0 } as Event, "SUPERSEDED");
    rejected(initialState(), event, "NO_ACTIVE_SESSION");
    if (event.type !== "start" && event.type !== "check-start") {
      rejected(bound(), event, "RUN_NOT_FOUND");
      rejected(active(), { ...event, runId: "other" } as Event, "RUN_NOT_FOUND");
    }
  }
});

test("activation preserves queued cancellation and replaces no input state", () => {
  const state = starting();
  const cancelled = step(state, { type: "cancel", ...identity, reason: "stop" }).state;
  assert.equal(state.run?.cancelRequested, false);
  assert.equal(cancelled.run?.cancelReason, "stop");
  const activated = step(cancelled, {
    type: "activated",
    ...identity,
    goalId: "goal",
    activationId: "activation",
  }).state;
  assert.equal(activated.run?.goalId, "goal");
  assert.equal(activated.run?.cancelRequested, true);
  assert.equal(step(cancelled, { type: "cancel", ...identity }).state.run?.cancelReason, undefined);
  assert.equal(ownsRun(activated, identity), true);
});

test("activation completion fails closed or requests deferred cancellation", () => {
  const missing = step(starting(), { type: "ready", ...identity });
  assert.equal(missing.rejection, "ACTIVATION_FAILED");
  assert.equal(missing.state.run, undefined);
  const failed = step(active(), { type: "activation-failed", ...identity });
  assert.equal(failed.rejection, "ACTIVATION_FAILED");
  assert.equal(failed.state.run, undefined);
  for (const observed of [
    {},
    { goalId: "other", activationId: "activation" },
    { goalId: "goal", activationId: "other" },
  ]) {
    const result = step(active(), { type: "ready", ...identity, ...observed });
    assert.equal(result.rejection, "SUPERSEDED");
    assert.equal(result.state.run, undefined);
  }
  const ready = { type: "ready" as const, ...identity, goalId: "goal", activationId: "activation" };
  assert.equal(step(active(), ready).cancel, false);
  const queued = step(active(), { type: "cancel", ...identity }).state;
  assert.equal(step(queued, ready).cancel, true);
});

test("cancellation only pauses the exact active activation", () => {
  const state = active();
  const goal = { id: "goal", activationId: "activation", status: "active" as const };
  assert.equal(step(state, { type: "cancel-active", ...identity, goal }).cancel, true);
  for (const candidate of [
    undefined,
    { ...goal, id: "other" },
    { ...goal, activationId: "other" },
  ]) {
    const result = step(state, { type: "cancel-active", ...identity, goal: candidate });
    assert.equal(result.rejection, "SUPERSEDED");
    assert.equal(result.state.run, undefined);
  }
  const stopped = step(state, {
    type: "cancel-active",
    ...identity,
    goal: { ...goal, status: "paused" },
  });
  assert.equal(stopped.rejection, "RUN_NOT_FOUND");
  assert.equal(stopped.state.run, undefined);
  const fallback = step(starting(), {
    type: "activated",
    ...identity,
    goalId: "goal",
    activationId: "goal",
  }).state;
  assert.equal(
    step(fallback, { type: "cancel-active", ...identity, goal: { id: "goal", status: "active" } })
      .cancel,
    true,
  );
});

test("observations ignore unrelated state, suppress duplicates and clear superseded goals", () => {
  const snapshot = { goalId: "goal", activationId: "activation", status: "active" as const };
  rejected(starting(), { type: "observe", ...identity, snapshot }, "UNRELATED_STATE");
  rejected(
    active(),
    { type: "observe", ...identity, snapshot: { ...snapshot, activationId: "other" } },
    "UNRELATED_STATE",
  );
  const published = step(active(), { type: "observe", ...identity, snapshot });
  assert.deepEqual(published.snapshot, snapshot);
  assert.equal(published.state.run?.lastStatus, "active");
  rejected(published.state, { type: "observe", ...identity, snapshot }, "DUPLICATE_STATUS");
  rejected(published.state, { type: "status", ...identity, status: "active" }, "DUPLICATE_STATUS");
  const superseded = step(active(), {
    type: "observe",
    ...identity,
    snapshot: { ...snapshot, activationId: "new" },
    activeGoalId: "goal",
  });
  assert.equal(superseded.snapshot?.status, "cleared");
  assert.equal(superseded.snapshot?.goalId, "goal");
  assert.equal(superseded.state.run, undefined);
});

test("all terminal statuses close before publication and retain ID reservations", () => {
  for (const status of [
    "paused",
    "blocked",
    "usage_limited",
    "budget_limited",
    "complete",
    "cleared",
  ] as const) {
    const snapshot = {
      goalId: "goal",
      activationId: "activation",
      status,
      summary: "done",
      reason: "stop",
    };
    const result = step(active(), { type: "observe", ...identity, snapshot });
    assert.deepEqual(result.snapshot, snapshot);
    assert.equal(result.state.run, undefined);
    assert.deepEqual(result.state.usedRunIds, ["run"]);
    rejected(result.state, { type: "start", ...identity, activeGoal: false }, "RUN_ID_IN_USE");
  }
});
