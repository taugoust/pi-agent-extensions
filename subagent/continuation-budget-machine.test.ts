import assert from "node:assert/strict";
import {
  stepContinuationBudget as step,
  type ContinuationBudget,
} from "./continuation-budget-machine.ts";

const available = { used: false, inhibited: false };
const consumed = { used: true, inhibited: false };
const inhibited = { used: false, inhibited: true };
const both = { used: true, inhibited: true };
const states: ContinuationBudget[] = [undefined, available, consumed, inhibited, both];
const routine = {
  type: "continue",
  runnable: true,
  outcome: { state: "partial", continuation: "routine" },
} as const;
for (const state of states) {
  assert.deepEqual(step(state, { type: "reload" }), { accepted: true, state });
  for (const initial of [false, true]) {
    assert.deepEqual(step(state, { type: "prompt", initial }), {
      accepted: true,
      state:
        initial && state === undefined
          ? available
          : { used: state?.used ?? false, inhibited: true },
    });
  }
  for (const type of ["deliberate_input", "cancellation"] as const) {
    assert.deepEqual(step(state, { type }), {
      accepted: true,
      state: { used: state?.used ?? false, inhibited: true },
    });
  }
  assert.deepEqual(step(state, { ...routine, runnable: false }), {
    accepted: false,
    state,
    reason: "unavailable",
  });
  assert.deepEqual(
    step(state, routine),
    state?.used
      ? { accepted: false, state, reason: "consumed" }
      : state?.inhibited
        ? { accepted: false, state, reason: "inhibited" }
        : { accepted: true, state: consumed },
  );
}
for (const state of [undefined, available]) {
  for (const outcome of [
    undefined,
    { state: "delivered" },
    { state: "blocked" },
    { state: "checkpointed" },
    { state: "partial" },
    { state: "partial", continuation: "needs_input" },
  ] as const) {
    assert.deepEqual(step(state, { ...routine, outcome }), {
      accepted: false,
      state,
      reason: "not_routine",
    });
  }
}
let state: ContinuationBudget = step(available, routine).state;
state = step(state, { type: "reload" }).state;
state = step(state, { type: "prompt", initial: true }).state;
assert.equal(step(state, routine).accepted, false);
console.log("continuation budget machine tests passed");
