import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

const moduleUrl = pathToFileURL(
  path.join(process.argv[2], "subagent-finalizer/finalizer-machine.js"),
).href;
const { step, MAX_TIMER_DELAY_MS, subagentDeadlineWarningAt } = await import(moduleUrl);

const initial = { warning: "not-warned", deadline: { status: "unarmed" } };
const armed = { warning: "not-warned", deadline: { status: "armed", warningAt: 91000 } };
const warned = { warning: "warned", deadline: { status: "unarmed" } };
const contextWarned = { ...armed, warning: "warned" };
const stopped = { ...initial, deadline: { status: "stopped" } };
const stoppedWarned = { ...warned, deadline: { status: "stopped" } };
const clear = { type: "clear-timer" };
const contextEffect = { type: "warn", reason: "context" };
const deadlineEffect = { type: "warn", reason: "deadline" };
const turn = { type: "turn-end", role: "assistant", stopReason: "toolUse", percent: 91 };

function check(state, event, nextState, effects) {
  const before = structuredClone(state);
  const eventBefore = structuredClone(event);
  assert.deepEqual(step(state, event), { state: nextState, effects });
  assert.deepEqual(state, before);
  assert.deepEqual(event, eventBefore);
  assert.deepEqual(step(state, event), { state: nextState, effects });
}

// Every state accepts restart and shutdown without resetting the process-wide latch.
for (const state of [initial, armed, warned, contextWarned, stopped, stoppedWarned]) {
  const alreadyWarned = state.warning === "warned";
  check(
    state,
    { type: "session-start", now: 1000, deadline: undefined },
    { ...state, deadline: { status: "unarmed" } },
    [clear],
  );
  check(
    state,
    { type: "session-start", now: 1000, deadline: 121000 },
    alreadyWarned ? warned : armed,
    alreadyWarned ? [clear] : [clear, { type: "arm-timer", delayMS: 90000 }],
  );
  check(
    state,
    { type: "session-start", now: 1000, deadline: 999 },
    warned,
    alreadyWarned ? [clear] : [clear, deadlineEffect],
  );
  check(state, { type: "shutdown" }, { ...state, deadline: { status: "stopped" } }, [clear]);

  // An absent timer, early evidence and duplicate warnings are harmless no-ops.
  for (const type of ["timer-slice", "deadline-reached"]) {
    if (state.deadline.status !== "armed") {
      check(state, { type, now: 100000 }, state, []);
    }
  }
  check(state, turn, { ...state, warning: "warned" }, alreadyWarned ? [] : [contextEffect]);
  check(
    state,
    { ...turn, stopReason: "length", percent: 90.01 },
    { ...state, warning: "warned" },
    alreadyWarned ? [] : [contextEffect],
  );
  for (const evidence of [
    { role: "user" },
    { stopReason: "stop" },
    { stopReason: "error" },
    { stopReason: undefined },
    ...[undefined, null, "99", NaN, Infinity, -Infinity, 0, 90].map((percent) => ({ percent })),
  ]) {
    check(state, { ...turn, ...evidence }, state, []);
  }
}

for (const state of [armed, contextWarned]) {
  check(state, { type: "timer-slice", now: 90000 }, state, [{ type: "arm-timer", delayMS: 1000 }]);
  check(state, { type: "deadline-reached", now: 90000 }, state, []);
  for (const type of ["timer-slice", "deadline-reached"]) {
    for (const now of [91000, 100000]) {
      check(state, { type, now }, warned, state.warning === "warned" ? [] : [deadlineEffect]);
    }
  }
}

// Long deadlines retain their absolute target while bounded timer slices rearm.
const farDeadline = 3 * MAX_TIMER_DELAY_MS;
const farWarning = farDeadline - 300000;
const farArmed = { ...initial, deadline: { status: "armed", warningAt: farWarning } };
check(initial, { type: "session-start", now: 0, deadline: farDeadline }, farArmed, [
  clear,
  { type: "arm-timer", delayMS: MAX_TIMER_DELAY_MS },
]);
check(farArmed, { type: "timer-slice", now: MAX_TIMER_DELAY_MS }, farArmed, [
  { type: "arm-timer", delayMS: MAX_TIMER_DELAY_MS },
]);
check(farArmed, { type: "timer-slice", now: 2 * MAX_TIMER_DELAY_MS }, farArmed, [
  { type: "arm-timer", delayMS: MAX_TIMER_DELAY_MS - 300000 },
]);
check(farArmed, { type: "timer-slice", now: farWarning }, warned, [deadlineEffect]);
assert.equal(subagentDeadlineWarningAt(1000, 1001), 1000);
assert.equal(subagentDeadlineWarningAt(1000, 1000), 1000);
assert.equal(subagentDeadlineWarningAt(1000, 999), 1000);

console.log("Finalizer reducer transitions passed");
