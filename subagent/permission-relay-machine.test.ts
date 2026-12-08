import assert from "node:assert/strict";
import { test } from "node:test";
import {
  initialPermissionRelayState,
  stepPermissionRelay,
  type PermissionRelayEvent,
  type PermissionRelayRejectionCode,
  type PermissionRelayState,
} from "./permission-relay-machine.ts";

const limit = 5;
const authorize = (id: string, cwdMatches = true): PermissionRelayEvent => ({
  type: "authorize",
  id,
  cwdMatches,
  requestLimit: limit,
});

function apply(state: PermissionRelayState, event: PermissionRelayEvent) {
  const result = stepPermissionRelay(state, event);
  assert.ok(!("rejection" in result), "expected accepted event");
  if ("rejection" in result) throw new Error(result.rejection.message);
  return result.state;
}

function rejects(
  state: PermissionRelayState,
  event: PermissionRelayEvent,
  code: PermissionRelayRejectionCode,
) {
  const before = structuredClone(state);
  const result = stepPermissionRelay(state, event);
  assert.ok("rejection" in result);
  if (!("rejection" in result)) throw new Error("expected rejected event");
  assert.equal(result.rejection.code, code);
  assert.deepEqual(result.state, state);
  assert.deepEqual(state, before);
}

test("hello handshake and duplicate or premature event rejections", () => {
  rejects(
    initialPermissionRelayState,
    { type: "admit", id: "a", requestLimit: limit },
    "request-before-hello",
  );
  rejects(initialPermissionRelayState, authorize("a"), "request-before-hello");
  rejects(initialPermissionRelayState, { type: "cancel", id: "a" }, "request-before-hello");
  rejects(initialPermissionRelayState, { type: "goodbye" }, "goodbye-before-hello");
  const hello = apply(initialPermissionRelayState, { type: "hello" });
  assert.equal(hello.hello, true);
  rejects(hello, { type: "hello" }, "duplicate-hello");
});

test("authorization admission rejects limit, concurrency, replay, and cwd mismatch", () => {
  const ready = apply(initialPermissionRelayState, { type: "hello" });
  const pending = apply(ready, authorize("first"));
  rejects(pending, { type: "admit", id: "second", requestLimit: limit }, "concurrent-request");
  rejects(pending, authorize("second"), "concurrent-request");
  rejects(pending, { type: "goodbye" }, "goodbye-pending");
  const completed = apply(pending, { type: "responded", id: "first" });
  rejects(completed, { type: "admit", id: "first", requestLimit: limit }, "duplicate-request-id");
  rejects(completed, authorize("first"), "duplicate-request-id");
  rejects(completed, { type: "admit", id: "next", requestLimit: 1 }, "request-limit");
  rejects(completed, { ...authorize("next"), requestLimit: 1 }, "request-limit");
  rejects(completed, authorize("next", false), "cwd-mismatch");
  assert.deepEqual(completed.seen, new Set(["first"]));
});

test("response eligibility rejects stale results after cancellation and close", () => {
  const ready = apply(initialPermissionRelayState, { type: "hello" });
  const pending = apply(ready, authorize("first"));
  assert.deepEqual(stepPermissionRelay(pending, { type: "can-respond", id: "first" }), {
    state: pending,
  });
  const cancelledStep = stepPermissionRelay(pending, { type: "cancel", id: "first" });
  assert.deepEqual(cancelledStep.effects, [{ type: "abort", id: "first" }]);
  const cancelled = apply(pending, { type: "cancel", id: "first" });
  rejects(cancelled, { type: "can-respond", id: "first" }, "stale-response");
  assert.equal(cancelled.pending, undefined);
  assert.deepEqual(cancelled.seen, new Set(["first"]));
  assert.deepEqual(apply(cancelled, { type: "cancel", id: "first" }), cancelled);
  rejects(cancelled, { type: "cancel", id: "unknown" }, "unknown-cancellation");
  const closed = apply(pending, { type: "close" });
  rejects(closed, { type: "can-respond", id: "first" }, "relay-closed");
  const next = apply(cancelled, authorize("second"));
  const responded = apply(next, { type: "responded", id: "second" });
  rejects(responded, { type: "responded", id: "second" }, "stale-response");
  assert.deepEqual(responded.seen, new Set(["first", "second"]));
});

test("goodbye is terminal for protocol events while close still permits cleanup", () => {
  const ready = apply(initialPermissionRelayState, { type: "hello" });
  const goodbye = apply(ready, { type: "goodbye" });
  assert.equal(goodbye.goodbye, true);
  rejects(goodbye, authorize("after-goodbye"), "relay-goodbye");
  rejects(goodbye, { type: "admit", id: "after-goodbye", requestLimit: limit }, "relay-goodbye");
  const closed = apply(goodbye, { type: "close" });
  assert.equal(closed.closed, true);
  rejects(closed, { type: "cancel", id: "any" }, "relay-closed");
  rejects(closed, { type: "admit", id: "next", requestLimit: limit }, "relay-closed");
  const pending = apply(ready, authorize("active"));
  const closeStep = stepPermissionRelay(pending, { type: "close" });
  assert.deepEqual(closeStep.effects, [{ type: "abort", id: "active" }]);
  const aborted = apply(pending, { type: "close" });
  assert.equal(aborted.closed, true);
  assert.equal(aborted.pending, undefined);
});
