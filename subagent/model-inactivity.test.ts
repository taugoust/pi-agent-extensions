import assert from "node:assert/strict";
import { test } from "node:test";
import { ModelInactivityWatch } from "./model-inactivity.ts";

type Pending = { at: number; run: () => void };

/** A manual clock so deadline order never depends on scheduler timing. */
function manualClock() {
  let now = 0;
  let nextId = 1;
  const pending = new Map<number, Pending>();
  const setTimer = ((run: () => void, ms: number) => {
    const id = nextId++;
    pending.set(id, { at: now + ms, run });
    return id;
  }) as unknown as typeof setTimeout;
  const clearTimer = ((id: number) => {
    pending.delete(id);
  }) as unknown as typeof clearTimeout;
  const advance = (ms: number) => {
    const target = now + ms;
    for (;;) {
      const due = [...pending].filter(([, timer]) => timer.at <= target);
      if (!due.length) break;
      due.sort(([, a], [, b]) => a.at - b.at);
      const [id, timer] = due[0];
      pending.delete(id);
      now = timer.at;
      timer.run();
    }
    now = target;
  };
  return { setTimer, clearTimer, advance, pending: () => pending.size };
}

test(
  "model inactivity timer resets on stream progress, warns once, and stops at turn " + "end",
  () => {
    const clock = manualClock();
    let warnings = 0;
    const watch = new ModelInactivityWatch(() => warnings++, 15, clock.setTimer, clock.clearTimer);
    watch.start();
    clock.advance(8);
    watch.progress();
    clock.advance(14);
    assert.equal(warnings, 0, "progress moved the deadline");
    clock.advance(1);
    assert.equal(warnings, 1);
    clock.advance(100);
    assert.equal(warnings, 1, "a stall warns once");
    watch.progress();
    clock.advance(15);
    assert.equal(warnings, 2, "progress starts a fresh inactivity window");
    watch.end();
    watch.start();
    clock.advance(15);
    assert.equal(warnings, 3, "a new turn gets a fresh warning window");
    watch.shutdown();
    clock.advance(100);
    assert.equal(warnings, 3, "shutdown clears the pending timer");
    assert.equal(clock.pending(), 0);
  },
);

test("persistent warning status clears on progress, new turn, end, and shutdown", () => {
  const statuses: string[] = [];
  const clock = manualClock();
  const watch = new ModelInactivityWatch(
    () => {},
    1000,
    clock.setTimer,
    clock.clearTimer,
    () => statuses.push("clear"),
  );
  watch.start();
  watch.progress();
  watch.end();
  watch.start();
  watch.shutdown();
  assert.equal(statuses.length, 5);
});

test("stale callbacks cannot warn or discard the current timer", () => {
  const callbacks: (() => void)[] = [];
  const cleared: number[] = [];
  let warnings = 0;
  const setTimer = ((run: () => void) => callbacks.push(run)) as unknown as typeof setTimeout;
  const clearTimer = ((id: number) => cleared.push(id)) as unknown as typeof clearTimeout;
  const watch = new ModelInactivityWatch(() => warnings++, 15, setTimer, clearTimer);
  watch.start();
  watch.progress();
  callbacks[0]();
  assert.equal(warnings, 0);
  watch.end();
  assert.deepEqual(cleared, [1, 2], "ending clears the current timer after stale callbacks run");
  watch.start();
  callbacks[1]();
  assert.equal(warnings, 0);
  callbacks[2]();
  callbacks[2]();
  assert.equal(warnings, 1);
  watch.shutdown();
  callbacks[2]();
  assert.equal(warnings, 1);
});

test("turn end and shutdown clear pending inactivity timers", () => {
  const clock = manualClock();
  let warnings = 0;
  const watch = new ModelInactivityWatch(() => warnings++, 15, clock.setTimer, clock.clearTimer);
  watch.start();
  watch.end();
  clock.advance(20);
  assert.equal(warnings, 0);
  watch.start();
  watch.shutdown();
  clock.advance(20);
  assert.equal(warnings, 0);
  assert.equal(clock.pending(), 0);
});
