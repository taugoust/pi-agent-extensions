import assert from "node:assert/strict";
import { step, type State, type Event } from "./worker-interactions-machine.ts";

const identity = {
  ownerSessionId: "owner",
  taskId: "task",
  runtimeId: "runtime",
  childId: "child",
  attempt: 2,
  workerEpoch: "epoch",
};
const initial: State = { identity, interactions: [], idle: {} };
const input = { kind: "permission", title: "Allow", options: ["yes"] } as const;
const ask: Event = {
  identity,
  type: "ask",
  id: "ask",
  now: "now",
  input: { ...input, options: [...input.options] },
  available: true,
};
function accepted(state: State, event: Event): State {
  const before = structuredClone(state);
  const result = step(state, event);
  assert.deepEqual(state, before);
  assert.equal(result.ok, true);
  if (!result.ok) throw new Error("Expected acceptance");
  return result.state;
}
function refused(state: State, event: Event, code: string) {
  const before = structuredClone(state);
  const result = step(state, event);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, code);
  assert.deepEqual(state, before);
}
const pending = accepted(initial, ask);
assert.equal(pending.interactions.length, 1);
const answer: Event = {
  identity,
  type: "answer",
  id: "ask",
  now: "later",
  answer: { kind: "permission", cancelled: false, value: "yes" },
  liveWaiter: true,
};
assert.equal(accepted(pending, answer).interactions[0].resolvedAt, "later");
assert.equal(
  accepted(pending, { identity, type: "abort", id: "ask", now: "abort" }).interactions[0]
    .cancelledAt,
  "abort",
);
assert.deepEqual(
  accepted(pending, { identity, type: "abort", id: "missing", now: "abort" }),
  pending,
);
refused(initial, answer, "stale");
refused(pending, { ...answer, liveWaiter: false }, "stale");
refused(
  pending,
  { ...answer, answer: { kind: "permission", cancelled: false, value: "no" } },
  "invalid",
);
assert.equal(
  accepted(pending, { ...answer, answer: { kind: "permission", cancelled: true } }).interactions[0]
    .answer?.cancelled,
  true,
);
refused(initial, { ...ask, available: false }, "invalid");
refused(initial, { ...ask, input: { kind: "permission", title: "", options: [] } }, "invalid");
const full = {
  ...pending,
  interactions: Array.from({ length: 4 }, (_, n) => ({
    ...pending.interactions[0],
    id: String(n),
  })),
};
refused(full, ask, "busy");
const history = {
  ...pending,
  interactions: Array.from({ length: 64 }, (_, n) => ({
    ...pending.interactions[0],
    id: String(n),
    cancelledAt: "old",
  })),
};
const trimmed = accepted(history, ask);
assert.equal(trimmed.interactions.length, 64);
assert.equal(trimmed.interactions[0].id, "1");
// At the production pending bound, all-unresolved history is refused before eviction.
refused(
  { ...history, interactions: history.interactions.map(({ cancelledAt: _, ...item }) => item) },
  ask,
  "busy",
);
const idle: Event = {
  identity,
  type: "idle_pending",
  id: "idle",
  available: true,
  aborted: false,
  details: { model: "model", idleMinutes: 5, contextPercent: 60 },
};
const waiting = accepted(initial, idle);
refused(waiting, idle, "busy");
refused(initial, { ...idle, available: false }, "invalid");
refused(initial, { ...idle, aborted: true }, "stale");
for (const details of [
  { model: "", idleMinutes: 1, contextPercent: 1 },
  { model: "model", idleMinutes: -1, contextPercent: 1 },
  { model: "model", idleMinutes: NaN, contextPercent: 1 },
  { model: "model", idleMinutes: 1, contextPercent: -1 },
  { model: "model", idleMinutes: 1, contextPercent: Infinity },
  { model: "model", idleMinutes: 1, contextPercent: 10001 },
])
  refused(initial, { ...idle, details }, "invalid");
for (const choice of ["ignore", "compact", "cancel"] as const) {
  const resolve: Event = { identity, type: "idle_resolve", id: "idle", choice };
  assert.deepEqual(accepted(waiting, resolve).idle, {});
  refused(initial, resolve, "stale");
}
for (const event of [
  { identity, type: "idle_abort", id: "idle" },
  { identity, type: "cancel_idle" },
] as Event[]) {
  assert.deepEqual(accepted(waiting, event).idle, {});
  assert.deepEqual(accepted(initial, event), initial);
}
const reap: Event = { identity, type: "reap", active: false, adapterIdle: true };
const admit: Event = {
  identity,
  type: "admit",
  active: false,
  adapterIdle: true,
  queued: false,
  verification: false,
};
for (const state of [initial, pending, waiting]) {
  for (const type of ["disconnect", "reload"] as const)
    assert.deepEqual(accepted(state, { identity, type }), state);
  refused(state, { ...reap, active: true }, "busy");
  refused(state, { ...reap, adapterIdle: false }, "busy");
  refused(state, { ...admit, active: true }, "busy");
  refused(state, { ...admit, adapterIdle: false }, "busy");
  refused(state, { ...admit, queued: true }, "busy");
  refused(state, { ...admit, verification: true }, "busy");
}
accepted(initial, reap);
// Reap intentionally uses live idle/activity evidence, not retained human history.
accepted(pending, reap);
refused(waiting, reap, "busy");
accepted(initial, admit);
accepted(waiting, admit);
refused(pending, admit, "busy");
for (const key of Object.keys(identity) as Array<keyof typeof identity>) {
  const staleIdentity = { ...identity, [key]: key === "attempt" ? 3 : "other" };
  for (const event of [
    ask,
    answer,
    idle,
    reap,
    admit,
    { identity, type: "abort", id: "ask", now: "now" },
    { identity, type: "idle_abort", id: "idle" },
    { identity, type: "cancel_idle" },
    { identity, type: "idle_resolve", id: "idle", choice: "cancel" },
    { identity, type: "reload" },
    { identity, type: "disconnect" },
  ] as Event[])
    refused(pending, { ...event, identity: staleIdentity }, "stale");
}
console.log("worker interaction reducer tests passed");
