import { test } from "node:test";
import assert from "node:assert/strict";
import { step, type State, type Event } from "./headless-delivery-machine.ts";
import { MAX_PARENT_NOTIFICATION_BYTES } from "../shared/notification-limits.ts";

test("gap recovery selects the durable suffix or falls back to the RPC page", () => {
  const state = { cursor: 3 };
  for (const oldestSequence of [undefined, NaN, 1, 3, 4, 4.5])
    assert.equal(step(state, { type: "page", oldestSequence }).decision, "rpc-page");
  assert.equal(step(state, { type: "page", oldestSequence: 5 }).decision, "read-timeline");
  assert.deepEqual(step(state, { type: "timeline", sequences: [2, 4, 3, 7] }), {
    state,
    decision: "timeline-page",
    indices: [1, 3],
  });
  for (const sequences of [[], [1, 2, 3]])
    assert.equal(step(state, { type: "timeline", sequences }).decision, "rpc-page");
});

test("stale events skip and non-notifications advance without artifact reads", () => {
  const state = { cursor: 3 };
  const event: Event = { type: "event", sequence: 4, kind: "notification", hasNotifier: true };
  for (const sequence of [1, 3])
    assert.deepEqual(step(state, { ...event, sequence }), { state, decision: "skip" });
  for (const changes of [{ kind: "status" }, { hasNotifier: false }])
    assert.deepEqual(step(state, { ...event, ...changes }), {
      state: { cursor: 4 },
      decision: "advance",
    });
  const result = step(state, event);
  assert.equal(result.decision, "read-artifact");
  assert.deepEqual(result.state.pending, { sequence: 4, phase: "artifact" });
  assert.equal(step(result.state, event).rejection, "pending");
});

test("invalid notification artifacts advance and valid artifacts await a delivery receipt", () => {
  const state: State = { cursor: 3, pending: { sequence: 4, phase: "artifact" } };
  const artifact: Event = {
    type: "artifact",
    sequence: 4,
    pathFound: true,
    message: "m".repeat(4741),
    messageBytes: 4741,
    requiresGuidance: true,
  };
  for (const changes of [
    { pathFound: false },
    { message: undefined },
    { message: 1 },
    { messageBytes: undefined },
    { messageBytes: MAX_PARENT_NOTIFICATION_BYTES + 1 },
  ])
    assert.deepEqual(step(state, { ...artifact, ...changes }), {
      state: { cursor: 4 },
      decision: "advance",
    });
  const ready = step(state, artifact);
  assert.equal(ready.decision, "notify");
  assert.equal(ready.message, "m".repeat(4741));
  assert.equal(ready.requiresGuidance, true);
  assert.equal(step(state, { ...artifact, requiresGuidance: "true" }).requiresGuidance, false);
  assert.deepEqual(ready.state.pending, { sequence: 4, phase: "delivery" });
  assert.deepEqual(step(ready.state, { type: "notified", sequence: 4, delivered: true }), {
    state: { cursor: 4 },
    decision: "advance",
  });
  assert.deepEqual(step(ready.state, { type: "notified", sequence: 4, delivered: false }), {
    state: { cursor: 3 },
    decision: "stop",
  });
});

test("artifact and delivery receipts reject missing wrong-phase or mismatched identities", () => {
  const states: State[] = [
    { cursor: 3 },
    { cursor: 3, pending: { sequence: 5, phase: "artifact" } },
    { cursor: 3, pending: { sequence: 4, phase: "delivery" } },
  ];
  for (const state of states)
    assert.deepEqual(step(state, { type: "artifact", sequence: 4, pathFound: false }), {
      state,
      rejection: "artifact",
    });
  for (const state of [
    states[0]!,
    states[1]!,
    { cursor: 3, pending: { sequence: 4, phase: "artifact" as const } },
  ])
    assert.deepEqual(step(state, { type: "notified", sequence: 4, delivered: true }), {
      state,
      rejection: "receipt",
    });
});
