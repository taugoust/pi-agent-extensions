import assert from "node:assert/strict";
import { test } from "node:test";
import { step } from "./continuation-machine.ts";
import { GoalWaitTimer } from "./wait.ts";

test("timer shell ignores revoked callbacks and rearms early callbacks", (t) => {
  const callbacks: (() => void)[] = [];
  const delays: number[] = [];
  let now = 10;
  let wakes = 0;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "setTimeout", (callback: () => void, delay: number) => {
    callbacks.push(callback);
    delays.push(delay);
    return callbacks.length as unknown as NodeJS.Timeout;
  });
  t.mock.method(globalThis, "clearTimeout", () => {});
  const timer = new GoalWaitTimer();
  timer.schedule(100, () => wakes++);
  timer.clear();
  callbacks[0]();
  assert.equal(wakes, 0);
  timer.schedule(100, () => wakes++);
  callbacks[1]();
  assert.deepEqual(delays, [90, 90, 90]);
  now = 100;
  callbacks[2]();
  assert.equal(wakes, 1);
});

test("clear revokes both scheduled and absent timers", () => {
  for (const state of [{ generation: 3 }, { generation: 3, deadline: 100 }]) {
    assert.deepEqual(step(state, { type: "clear" }), {
      state: { generation: 4 },
      effects: [{ type: "cancel_timer" }],
    });
  }
});

test("schedule replaces identity and clamps delay without changing deadline", () => {
  for (const [deadline, delay] of [
    [5, 0],
    [15, 5],
    [100, 20],
  ]) {
    assert.deepEqual(
      step({ generation: 3, deadline: 50 }, { type: "schedule", deadline, now: 10, maxDelay: 20 }),
      {
        state: { generation: 4, deadline },
        effects: [{ type: "cancel_timer" }, { type: "schedule_timer", generation: 4, delay }],
      },
    );
  }
});

test("early timer rearms after clock correction or capped delay", () => {
  assert.deepEqual(
    step(
      { generation: 3, deadline: 100 },
      {
        type: "timer",
        generation: 3,
        now: 10,
        maxDelay: 20,
      },
    ),
    {
      state: { generation: 4, deadline: 100 },
      effects: [{ type: "cancel_timer" }, { type: "schedule_timer", generation: 4, delay: 20 }],
    },
  );
});

test("due timer consumes its wake at or after the absolute deadline", () => {
  for (const now of [100, 101]) {
    assert.deepEqual(
      step({ generation: 3, deadline: 100 }, { type: "timer", generation: 3, now, maxDelay: 20 }),
      { state: { generation: 3 }, effects: [{ type: "wake_due" }] },
    );
  }
});

test("stale, cleared, and consumed callbacks are rejected without effects", () => {
  for (const state of [{ generation: 4, deadline: 100 }, { generation: 3 }]) {
    const result = step(state, { type: "timer", generation: 3, now: 100, maxDelay: 20 });
    assert.equal(result.state, state);
    assert.equal(result.rejection, "stale_timer");
    assert.deepEqual(result.effects, []);
  }
});
