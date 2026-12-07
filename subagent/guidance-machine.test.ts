import { test } from "node:test";
import assert from "node:assert/strict";
import { step, rebind, type Event, type State } from "./guidance-machine.ts";
import type { GuidanceRecord } from "./guidance.ts";
const record: GuidanceRecord = {
  version: 1,
  ownerSessionId: "owner",
  ownerRuntimeEpoch: "epoch",
  taskId: "task",
  childId: "child",
  attempt: 1,
  workerEpoch: "worker",
  requestId: "request",
  workerRuntimeEpoch: "runtime",
  revision: 1,
  createdAt: "time",
  input: { kind: "guidance", prompt: "help" },
  status: "pending",
};
const target = { ...record, expectedRevision: 1 };
const settle: Event = {
  type: "settle",
  target,
  epoch: "epoch",
  live: true,
  replyId: "reply",
  fingerprint: "digest",
  answer: { kind: "guidance", guidance: "yes" },
  at: "later",
};
function apply(state: State, event: Event): GuidanceRecord {
  const before = structuredClone(state);
  const result = step(state, event);
  assert.deepEqual(state, before);
  assert.equal(result.ok, true);
  if (!result.ok || !result.state) throw Error("rejected");
  return result.state;
}
test("request creation and duplicate rejection", () => {
  assert.deepEqual(apply(undefined, { type: "request", record }), record);
  assert.equal(step(record, { type: "request", record }).ok, false);
  assert.equal(step(undefined, settle).ok, false);
});
test("settlement, exact retry, conflict and durability uncertainty", () => {
  const answered = apply(record, settle);
  assert.equal(answered.status, "answered");
  assert.equal(answered.revision, 2);
  assert.deepEqual(apply(answered, settle), answered);
  assert.equal(step(answered, { ...settle, replyId: "other" }).ok, false);
  assert.equal(step(answered, { ...settle, fingerprint: "other" }).ok, false);
  const lost = apply(answered, { type: "durability-failed", reason: "uncertain" });
  assert.equal(step(lost, settle).ok, false);
});
test("settlement fencing rejects every stale observation", () => {
  for (const event of [
    { ...settle, live: false },
    { ...settle, epoch: "old" },
    { ...settle, target: { ...target, expectedRevision: 2 } },
    ...[
      "ownerSessionId",
      "ownerRuntimeEpoch",
      "taskId",
      "childId",
      "attempt",
      "workerEpoch",
      "goalId",
      "requestId",
      "workerRuntimeEpoch",
    ].map((key) => ({ ...settle, target: { ...target, [key]: "foreign" } })),
  ])
    assert.equal(step(record, event as Event).ok, false);
  for (const status of ["cancelled", "unavailable"] as const) {
    const ended = apply(record, { type: "end", status, reason: "socket or owner ended" });
    assert.equal(ended.status, status);
    assert.equal(ended.revision, 2);
    assert.deepEqual(apply(ended, { type: "end", status, reason: "again" }), ended);
    assert.equal(step(ended, settle).ok, false);
  }
});
test("human cancellation receipt is retryable", () => {
  const event: Event = { ...settle, answer: { kind: "human", answer: { cancelled: true } } };
  const cancelled = apply(record, event);
  assert.equal(cancelled.status, "cancelled");
  assert.deepEqual(apply(cancelled, event), cancelled);
});
test("forward, clear and all escalation fences", () => {
  const event: Event = {
    type: "forward",
    target,
    epoch: "epoch",
    available: true,
    inFlight: false,
    forwarded: { requestId: "capability-from-shell" },
  };
  const forwarded = apply(record, event);
  assert.deepEqual(forwarded.forwarded, event.forwarded);
  assert.equal(apply(forwarded, settle).status, "answered");
  assert.equal(apply(forwarded, { type: "unforward" }).forwarded, undefined);
  const ended = apply(forwarded, { type: "end", status: "cancelled", reason: "end" });
  assert.deepEqual(apply(ended, { type: "unforward" }), ended);
  for (const patch of [
    { available: false },
    { inFlight: true },
    { epoch: "old" },
    { target: { ...target, expectedRevision: 2 } },
  ])
    assert.equal(step(record, { ...event, ...patch }).ok, false);
  assert.equal(step(ended, event).ok, false);
});
test("rebind accepts only exact worker identity and supplied capability", () => {
  const current = { socket: "/old", token: "a".repeat(64), scope: record };
  const next = {
    socket: "/new",
    token: "b".repeat(64),
    scope: { ...record, ownerRuntimeEpoch: "new" },
  };
  assert.equal(rebind(current, next).ok, true);
  assert.equal(rebind(undefined, next).ok, false);
  assert.equal(rebind(current, { ...next, token: "bad" }).ok, false);
  assert.equal(rebind(current, { ...next, socket: undefined } as any).ok, false);
  assert.equal(
    rebind(current, { ...next, scope: { ...next.scope, ownerRuntimeEpoch: undefined } } as any).ok,
    false,
  );
  for (const key of ["ownerSessionId", "taskId", "childId", "attempt", "workerEpoch", "goalId"])
    assert.equal(rebind(current, { ...next, scope: { ...next.scope, [key]: "other" } }).ok, false);
});
