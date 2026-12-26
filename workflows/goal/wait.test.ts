import assert from "node:assert/strict";
import { test } from "node:test";
import { createLifetime } from "../../shared/runtime-lifetime.ts";
import { GoalWaitTimer, MAX_GOAL_WAIT_DELAY_MS } from "./wait.ts";

test("wait deadlines rearm after clock correction and cap the native delay", async (t) => {
  const callbacks: { fire(): void; delay: number }[] = [];
  let now = 10,
    wakes = 0;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "setTimeout", (fire: () => void, delay: number) => {
    callbacks.push({ fire, delay });
    return callbacks.length as unknown as NodeJS.Timeout;
  });
  t.mock.method(globalThis, "clearTimeout", () => {});
  const lifetime = createLifetime();
  const timer = new GoalWaitTimer(() => lifetime);
  timer.schedule(100, () => wakes++);
  callbacks[0].fire();
  assert.equal(wakes, 0);
  assert.equal(callbacks[1].delay, 90);
  now = 100;
  callbacks[1].fire();
  assert.equal(wakes, 1);
  timer.schedule(MAX_GOAL_WAIT_DELAY_MS + 200, () => assert.fail());
  assert.equal(callbacks[2].delay, MAX_GOAL_WAIT_DELAY_MS);
  await lifetime.stop();
});
