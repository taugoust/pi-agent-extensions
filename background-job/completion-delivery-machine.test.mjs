import assert from "node:assert/strict";
import { step } from "./completion-removal-machine.mjs";
import { initialDeliveryState } from "./completion-delivery-machine.mjs";

const run = (state, event) => step(state, event);
const accepted = (result) => assert.equal(result.accepted, true);
const rejected = (result, reason) => {
  assert.equal(result.accepted, false);
  assert.equal(result.reason, reason);
};

// A new session owns its polling timer and receives one immediate poll.
let state = {
  kind: "delivery",
  sessionId: undefined,
  generation: 0,
  nextToken: 1,
  timerGeneration: undefined,
  pollToken: undefined,
  pollGeneration: undefined,
  expiryToken: undefined,
};
assert.deepEqual(initialDeliveryState(), state);
let result = run(state, { type: "session-start", sessionId: "s1" });
accepted(result);
assert.equal(result.state.kind, "delivery");
assert.equal(result.state.sessionId, "s1");
assert.equal(result.state.generation, 1);
assert.equal(result.state.timerGeneration, 1);
assert.equal(result.state.pollToken, 1);
assert.equal(result.state.pollGeneration, 1);
assert.deepEqual(result.effects, [
  { type: "start-poll-timer", generation: 1 },
  { type: "poll-session", sessionId: "s1", generation: 1, token: 1 },
]);
state = result.state;

// Poll currency is decided by the reducer using identity facts observed by the shell.
accepted(
  run(state, {
    type: "poll-current",
    token: 1,
    generation: 1,
    activeSession: true,
    aborted: false,
  }),
);
for (const patch of [{ token: 2 }, { generation: 0 }, { activeSession: false }, { aborted: true }])
  rejected(
    run(state, {
      type: "poll-current",
      token: 1,
      generation: 1,
      activeSession: true,
      aborted: false,
      ...patch,
    }),
    "poll is not current",
  );

// A second tick cannot overlap the immediate poll.
rejected(run(state, { type: "poll-tick" }), "poll already running");

// A matching non-aborted poll starts expiry exactly once if the reservation is available.
result = run(state, {
  type: "poll-finished",
  token: 1,
  generation: 1,
  aborted: false,
  reapAvailable: true,
  now: 1234,
});
accepted(result);
assert.equal(result.state.pollToken, undefined);
assert.equal(result.state.expiryToken, 2);
assert.deepEqual(result.effects, [{ type: "expire-retrieved-jobs", token: 2, now: 1234 }]);
state = result.state;

// Polling stays session-bound and expiry suppresses overlapping sweeps.
result = run(state, { type: "poll-tick" });
accepted(result);
assert.deepEqual(result.effects, [
  { type: "poll-session", sessionId: "s1", generation: 1, token: 3 },
]);
state = result.state;
result = run(state, {
  type: "poll-finished",
  token: 3,
  generation: 1,
  aborted: false,
  reapAvailable: true,
  now: 4567,
});
accepted(result);
assert.equal(result.state.expiryToken, 2);
assert.deepEqual(result.effects, []);
state = result.state;

// Expiry completion releases suppression, and stale completions cannot do so.
rejected(run(state, { type: "expiry-finished", token: 99 }), "stale expiry completion");
result = run(state, { type: "expiry-finished", token: 2 });
accepted(result);
assert.equal(result.state.expiryToken, undefined);
state = result.state;

// Reservation contention and interrupted polls do not start a sweep.
result = run(state, { type: "poll-tick" });
state = result.state;
result = run(state, {
  type: "poll-finished",
  token: 4,
  generation: 1,
  aborted: false,
  reapAvailable: false,
  now: 5,
});
accepted(result);
assert.deepEqual(result.effects, []);
state = result.state;
result = run(state, { type: "poll-tick" });
state = result.state;
result = run(state, {
  type: "poll-finished",
  token: 5,
  generation: 1,
  aborted: true,
  reapAvailable: true,
  now: 6,
});
accepted(result);
assert.deepEqual(result.effects, []);
state = result.state;

// The current session alone may deliver terminal, non-infrastructure jobs.
for (const candidate of [
  {
    sessionId: "s2",
    storedSession: "s2",
    activeSession: true,
    terminal: true,
    infrastructure: false,
    outputRead: false,
  },
  {
    sessionId: "s1",
    storedSession: "s1",
    activeSession: false,
    terminal: true,
    infrastructure: false,
    outputRead: false,
  },
])
  rejected(
    run(state, { type: "completion-candidate", ...candidate }),
    "session does not own completion",
  );
result = run(state, {
  type: "completion-candidate",
  sessionId: "s1",
  storedSession: "another-session",
  activeSession: true,
  terminal: true,
  infrastructure: false,
  outputRead: false,
});
rejected(result, "session does not own completion");
result = run(state, {
  type: "completion-candidate",
  sessionId: "s1",
  storedSession: "s1",
  activeSession: true,
  terminal: true,
  infrastructure: false,
  outputRead: false,
});
accepted(result);
assert.deepEqual(result.effects, [{ type: "read-completion", sessionId: "s1" }]);
rejected(
  run(state, {
    type: "completion-candidate",
    sessionId: "s1",
    storedSession: "s1",
    activeSession: false,
    terminal: true,
    infrastructure: false,
    outputRead: true,
  }),
  "session does not own completion",
);
rejected(
  run(state, {
    type: "completion-candidate",
    sessionId: "s1",
    storedSession: "s1",
    activeSession: true,
    terminal: false,
    infrastructure: false,
    outputRead: true,
  }),
  "job is not terminal",
);
rejected(
  run(state, {
    type: "completion-candidate",
    sessionId: "s1",
    storedSession: "s1",
    activeSession: true,
    terminal: true,
    infrastructure: true,
    outputRead: true,
  }),
  "infrastructure job is silent",
);
result = run(state, {
  type: "completion-candidate",
  sessionId: "s1",
  storedSession: "s1",
  activeSession: true,
  terminal: true,
  infrastructure: false,
  outputRead: true,
});
accepted(result);
assert.deepEqual(result.effects, [{ type: "deliver-completion", sessionId: "s1" }]);
assert.equal(result.state, state);

// Session replacement clears the old timer and starts a fresh generation.
result = run(state, { type: "session-start", sessionId: "s2" });
accepted(result);
assert.equal(result.state.generation, 2);
assert.equal(result.state.pollToken, 6);
assert.deepEqual(result.effects, [
  { type: "clear-poll-timer" },
  { type: "start-poll-timer", generation: 2 },
  { type: "poll-session", sessionId: "s2", generation: 2, token: 6 },
]);
state = result.state;
rejected(
  run(state, {
    type: "poll-finished",
    token: 1,
    generation: 1,
    aborted: false,
    reapAvailable: true,
    now: 0,
  }),
  "stale poll completion",
);
rejected(run(state, { type: "session-shutdown", sessionId: "s1" }), "session is not current");

// Shutdown invalidates poll ownership, clears timers, and asks the shell to abort/wait for expiry.
result = run(state, {
  type: "poll-finished",
  token: 6,
  generation: 2,
  aborted: false,
  reapAvailable: true,
  now: 7,
});
state = result.state;
result = run(state, { type: "session-shutdown", sessionId: "s2" });
accepted(result);
assert.equal(result.state.sessionId, undefined);
assert.equal(result.state.timerGeneration, undefined);
assert.equal(result.state.pollToken, undefined);
assert.deepEqual(result.effects, [
  { type: "clear-poll-timer" },
  { type: "abort-expiry-and-wait", token: 7 },
]);
state = result.state;
rejected(run(state, { type: "poll-tick" }), "no active session");
rejected(run(state, { type: "expiry-finished", token: 99 }), "stale expiry completion");
result = run(state, { type: "expiry-finished", token: 7 });
accepted(result);
assert.equal(result.state.expiryToken, undefined);

// A session start during an old poll preserves the single-poll gate.
let overlapState = {
  kind: "delivery",
  sessionId: undefined,
  generation: 0,
  nextToken: 1,
  timerGeneration: undefined,
  pollToken: undefined,
  pollGeneration: undefined,
  expiryToken: undefined,
};
overlapState = run(overlapState, { type: "session-start", sessionId: "old" }).state;
result = run(overlapState, { type: "session-start", sessionId: "new" });
accepted(result);
assert.equal(result.state.pollToken, 1);
assert.equal(result.state.pollGeneration, 1);
assert.deepEqual(result.effects, [
  { type: "clear-poll-timer" },
  { type: "start-poll-timer", generation: 2 },
]);
overlapState = result.state;
result = run(overlapState, {
  type: "poll-finished",
  token: 1,
  generation: 1,
  aborted: false,
  reapAvailable: true,
  now: 10,
});
accepted(result);
assert.deepEqual(result.effects, []);
assert.equal(result.state.expiryToken, undefined);
result = run(result.state, { type: "poll-tick" });
accepted(result);
assert.deepEqual(result.effects, [
  { type: "poll-session", sessionId: "new", generation: 2, token: 2 },
]);
result = run(result.state, { type: "session-shutdown", sessionId: "new" });
accepted(result);
assert.deepEqual(result.effects, [{ type: "clear-poll-timer" }, { type: "wait-poll", token: 2 }]);

// Unknown events are explicit rejections and never mutate state.
rejected(run(state, { type: "not-an-event" }), "invalid delivery event");
console.log("completion delivery reducer transition tests passed");
