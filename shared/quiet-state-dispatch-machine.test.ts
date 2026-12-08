import assert from "node:assert/strict";
import { isEvent, type Event, type State } from "./quiet-state-dispatch-machine.js";
import { step, type Item } from "./quiet-state-machine.js";

const item: Item = {
  key: "job:one",
  revision: "r1",
  bytes: 10,
  queuedAt: 0,
  data: { kind: "job", id: "job-one", completion: true },
};
const state: State = { pending: new Map([[item.key, item]]), receipts: new Map() };
const untrusted: Item = {
  ...item,
  key: "notification:untrusted",
  data: { kind: "notification", id: "notice", requires_guidance: true },
};
const controlItem: Item = {
  ...untrusted,
  data: {
    ...untrusted.data,
    child_id: "subagent-child-" + "a".repeat(24),
    admission_control: {
      kind: "idle-decision",
      request_id: "idle:" + "b".repeat(32),
      worker_epoch: "c".repeat(32),
    },
  },
};
const run = (event: Event, source: State = state) => step(source, event);
const gate = {
  ui: false,
  compacting: false,
  pi: true,
  context: true,
  disabled: false,
  held: false,
  admission: false,
};

// Admission cancellation and result handling preserve exact pending revisions.
assert.equal(run({ type: "revoke-consumed-wake", wakeAdmission: false }).abortAdmission, false);
assert.equal(run({ type: "revoke-consumed-wake", wakeAdmission: true }).abortAdmission, false);
assert.equal(isEvent({ type: "claim-completion" }), true);
assert.equal(isEvent({ type: "not-a-dispatch-event" }), false);
assert.equal(run({ type: "guidance-predicate", query: "needs-guidance", item }).predicate, false);
assert.equal(run({ type: "guidance-predicate", query: "pending" }).predicate, false);
assert.equal(run({ type: "guidance-predicate", query: "controls" }).predicate, false);
assert.equal(run({ type: "trusted-updates", items: [item] }).predicate, true);
assert.equal(
  run(
    { type: "guidance-predicate", query: "pending" },
    {
      ...state,
      pending: new Map([[untrusted.key, untrusted]]),
    },
  ).predicate,
  true,
);
assert.equal(run({ type: "trusted-updates", items: [untrusted] }).predicate, false);
assert.equal(run({ type: "poll-delay", delayMs: 200 }).waitMs, 1000);
assert.equal(run({ type: "poll-delay", delayMs: 1500 }).waitMs, 1500);
assert.equal(
  run({ type: "schedule-reconcile", dispatching: false, retryAt: 4, now: 5 }).predicate,
  true,
);
assert.equal(
  run({ type: "schedule-reconcile", dispatching: true, retryAt: 4, now: 5 }).predicate,
  false,
);
assert.equal(run({ type: "completion-writer-current", writerCurrent: false }).decision, "stale");
assert.equal(run({ type: "dispatch-mode", idle: true }).deliverAs, "followUp");
assert.equal(run({ type: "dispatch-mode", idle: false }).deliverAs, "steer");
const dispatchingState: State = {
  ...state,
  receipts: new Map([
    [
      item.key,
      {
        v: 1,
        key: item.key,
        revision: item.revision,
        state: "dispatching",
        at: 1,
        update: item.data,
      },
    ],
  ]),
};
assert.deepEqual(
  run({ type: "dispatch-tail", kind: "completion", items: [item], delayMs: 200 }, dispatchingState),
  {
    state: dispatchingState,
    effects: [],
    startAckTimer: true,
    scheduleKind: "completion",
    scheduleDelayMs: 1000,
  },
);
assert.equal(
  run({ type: "dispatch-tail", kind: "guidance", items: [item], delayMs: 200 }).scheduleDelayMs,
  200,
);
assert.equal(
  run(
    { type: "admission-consume-written", item: untrusted, success: true },
    {
      ...state,
      pending: new Map([[untrusted.key, untrusted]]),
    },
  ).state.pending.has(untrusted.key),
  false,
);
assert.deepEqual(run({ type: "guidance-scheduling-attempt" }).state.stats, {
  guidanceBytes: 0,
  schedulingAttempts: 1,
});
const tracked: State = { ...state, stats: { guidanceBytes: 4, schedulingAttempts: 2 } };
assert.equal(
  step(tracked, { type: "dispatch-start", kind: "guidance", at: 50, child: "child-a", bytes: 6 })
    .state.lastGuidanceAt,
  50,
);
const sent = step(tracked, {
  type: "dispatch-start",
  kind: "guidance",
  at: 50,
  child: "child-a",
  bytes: 6,
});
assert.equal(sent.state.lastGuidanceChild, "child-a");
assert.equal(sent.state.stats?.guidanceBytes, 10);
assert.equal(step(state, { type: "dispatch-state", dispatching: true }).state.dispatching, true);
assert.equal(
  step(state, { type: "claiming-completions", claiming: true, writerCurrent: true }).state
    .claimingCompletions,
  true,
);
assert.equal(
  step(
    { ...state, retryAt: 4 },
    {
      type: "guidance-run-start",
      gate,
      controls: false,
      retryAt: 4,
      now: 5,
      delayMs: 1,
    },
  ).state.retryAt,
  0,
);
assert.equal(
  run({ type: "revoke-consumed-wake", wakeAdmission: true, wakeItems: new Map([[item.key, "r1"]]) })
    .abortAdmission,
  false,
);
assert.equal(
  run({
    type: "revoke-consumed-wake",
    wakeAdmission: true,
    wakeItems: new Map([[item.key, "old"]]),
  }).abortAdmission,
  true,
);
assert.equal(
  run({ type: "admission-start", wakeAdmission: true, context: true }).decision,
  "blocked",
);
assert.equal(
  run({ type: "admission-start", wakeAdmission: false, context: false }).decision,
  "blocked",
);
assert.equal(
  run({ type: "admission-start", wakeAdmission: false, context: true }).decision,
  "allow",
);
assert.equal(run({ type: "admission-failed" }).decision, "retry");
for (const stale of [
  { aborted: true, writerCurrent: true, context: true, sameSession: true },
  { aborted: false, writerCurrent: false, context: true, sameSession: true },
  { aborted: false, writerCurrent: true, context: false, sameSession: true },
  { aborted: false, writerCurrent: true, context: true, sameSession: false },
])
  assert.equal(
    run({
      type: "admission-finish",
      items: [item],
      ...stale,
      decision: "cancel",
    }).decision,
    "stale",
  );
assert.equal(
  run({
    type: "admission-finish",
    items: [item],
    aborted: false,
    writerCurrent: true,
    context: true,
    sameSession: true,
    decision: "continue",
  }).decision,
  "allow",
);
assert.deepEqual(
  run(
    {
      type: "admission-finish",
      items: [untrusted],
      aborted: false,
      writerCurrent: true,
      context: true,
      sameSession: true,
      decision: "cancel",
    },
    { ...state, pending: new Map([[untrusted.key, untrusted]]) },
  ).consumeItems,
  [untrusted],
);
assert.equal(
  run({
    type: "admission-finish",
    items: [item],
    aborted: false,
    writerCurrent: true,
    context: true,
    sameSession: true,
    decision: "cancel",
  }).decision,
  "no-op",
);

const guidanceBase = {
  type: "guidance-timer-blocked" as const,
  gate: { ...gate, timer: false, dispatching: false, guidanceDisabled: false },
  controls: false,
  guidancePending: true,
  retryAt: 0,
};
assert.equal(run(guidanceBase).decision, "ready");
for (const patch of [
  { timer: true },
  { dispatching: true },
  { compacting: true },
  { pi: false },
  { context: false },
  { disabled: true },
])
  assert.equal(
    run({ ...guidanceBase, gate: { ...guidanceBase.gate, ...patch } }).decision,
    "blocked",
  );
for (const patch of [{ ui: true }, { guidanceDisabled: true }, { admission: true }, { held: true }])
  assert.equal(
    run({ ...guidanceBase, gate: { ...guidanceBase.gate, ...patch } }).decision,
    "blocked",
  );
assert.equal(
  run({ ...guidanceBase, controls: true, gate: { ...guidanceBase.gate, held: true } }).decision,
  "ready",
);
assert.equal(run({ ...guidanceBase, guidancePending: false }).decision, "blocked");
assert.equal(run({ ...guidanceBase, guidancePending: false, retryAt: 10 }).decision, "ready");
assert.equal(
  run({
    type: "guidance-wait",
    controls: true,
    delayMs: 50,
    lastGuidanceAt: 0,
    now: 100,
    minIntervalMs: 300,
    retryAt: 200,
  }).waitMs,
  100,
);
assert.equal(
  run({
    type: "guidance-wait",
    controls: false,
    delayMs: 50,
    lastGuidanceAt: 0,
    now: 100,
    minIntervalMs: 300,
    retryAt: 0,
  }).waitMs,
  200,
);
assert.equal(
  run({ type: "busy-for-guidance", idle: false, pendingMessages: false, controls: false }).decision,
  "blocked",
);
assert.equal(
  run({ type: "busy-for-guidance", idle: false, pendingMessages: false, controls: true }).decision,
  "allow",
);
assert.equal(
  run({ type: "busy-for-guidance", idle: true, pendingMessages: true, controls: true }).decision,
  "blocked",
);
assert.equal(
  run({ type: "busy-for-guidance", idle: true, pendingMessages: false, controls: false }).decision,
  "allow",
);
for (const patch of [
  { pi: false },
  { context: false },
  { compacting: true },
  { disabled: true },
  { held: true },
  { ui: true },
])
  assert.equal(
    run({
      type: "guidance-send-blocked",
      gate: { ...gate, ...patch },
      items: [item],
      idle: true,
      pendingMessages: false,
    }).decision,
    "blocked",
  );
assert.equal(
  run({
    type: "guidance-send-blocked",
    gate: { ...gate, held: true, ui: true },
    items: [controlItem],
    idle: false,
    pendingMessages: true,
  }).decision,
  "allow",
);
assert.equal(
  run({
    type: "guidance-send-blocked",
    gate,
    items: [item],
    idle: true,
    pendingMessages: false,
  }).decision,
  "allow",
);

assert.equal(
  run({
    type: "guidance-run-start",
    gate,
    controls: false,
    retryAt: 0,
    now: 10,
    delayMs: 3,
  }).decision,
  "ready",
);
assert.equal(
  run({
    type: "guidance-run-start",
    gate: { ...gate, ui: true },
    controls: false,
    retryAt: 0,
    now: 10,
    delayMs: 3,
  }).decision,
  "stop",
);
assert.equal(
  run({
    type: "guidance-run-start",
    gate: { ...gate, ui: true },
    controls: true,
    retryAt: 0,
    now: 10,
    delayMs: 3,
  }).decision,
  "ready",
);
assert.equal(
  run({
    type: "guidance-run-start",
    gate: { ...gate, held: true },
    controls: false,
    retryAt: 0,
    now: 10,
    delayMs: 3,
  }).decision,
  "stop",
);
assert.equal(
  run({
    type: "guidance-run-start",
    gate,
    controls: false,
    retryAt: 20,
    now: 10,
    delayMs: 30,
  }).waitMs,
  30,
);
assert.equal(
  run({ type: "guidance-run-after-reconcile", busy: true, pending: true, retryAt: 0 }).decision,
  "wait",
);
assert.equal(
  run({ type: "guidance-run-after-reconcile", busy: false, pending: false, retryAt: 0 }).decision,
  "idle",
);
assert.equal(
  run({ type: "guidance-run-after-reconcile", busy: false, pending: false, retryAt: 1 }).decision,
  "retry",
);
assert.equal(
  run({ type: "guidance-run-after-reconcile", busy: false, pending: true, retryAt: 0 }).decision,
  "attempt",
);
assert.equal(
  run({
    type: "guidance-run-after-admission",
    admitted: false,
    blocked: false,
    items: [item],
    brokerReady: true,
    retryWaitMs: 1,
    normalWaitMs: 2,
  }).decision,
  "retry",
);
assert.equal(
  run({
    type: "guidance-run-after-admission",
    admitted: true,
    blocked: true,
    items: [item],
    brokerReady: true,
    retryWaitMs: 1,
    normalWaitMs: 2,
  }).decision,
  "retry",
);
assert.equal(
  run({
    type: "guidance-run-after-admission",
    admitted: true,
    blocked: false,
    items: [],
    brokerReady: true,
    retryWaitMs: 1,
    normalWaitMs: 2,
  }).decision,
  "retry",
);
assert.equal(
  run({
    type: "guidance-run-after-admission",
    admitted: true,
    blocked: false,
    items: [item],
    brokerReady: true,
    retryWaitMs: 1,
    normalWaitMs: 2,
  }).decision,
  "dispatch",
);

const completionBlock = {
  type: "completion-timer-blocked" as const,
  gate: { ...gate, timer: false, claiming: false },
};
assert.equal(run(completionBlock).decision, "ready");
for (const patch of [
  { timer: true },
  { claiming: true },
  { held: true },
  { admission: true },
  { ui: true },
  { compacting: true },
  { pi: false },
  { context: false },
  { disabled: true },
])
  assert.equal(
    run({ ...completionBlock, gate: { ...completionBlock.gate, ...patch } }).decision,
    "blocked",
  );
assert.equal(
  run({
    type: "completion-send-blocked",
    gate,
    pendingMessages: false,
    idle: true,
    retryAt: 0,
    now: 0,
  }).decision,
  "allow",
);
for (const event of [
  { gate: { ...gate, held: true } },
  { gate: { ...gate, pi: false } },
  { gate: { ...gate, context: false } },
  { gate: { ...gate, ui: true } },
  { gate: { ...gate, compacting: true } },
  { gate: { ...gate, disabled: true } },
  { gate, pendingMessages: true },
  { gate, idle: false },
  { gate, retryAt: 10, now: 0 },
])
  assert.equal(
    run({
      type: "completion-send-blocked",
      pendingMessages: false,
      idle: true,
      retryAt: 0,
      now: 0,
      ...event,
    }).decision,
    "blocked",
  );
assert.equal(
  run({ type: "completion-run-start", gate, claiming: false, idle: true, pendingMessages: false })
    .decision,
  "ready",
);
assert.equal(
  run({ type: "completion-run-start", gate, claiming: true, idle: true, pendingMessages: false })
    .decision,
  "stop",
);
assert.equal(
  run({ type: "completion-run-start", gate, claiming: false, idle: false, pendingMessages: false })
    .decision,
  "wait",
);
assert.equal(
  run({ type: "completion-run-start", gate, claiming: false, idle: true, pendingMessages: true })
    .decision,
  "wait",
);
assert.equal(run({ type: "completion-run-after-settle", waitMs: 1, count: 1 }).decision, "wait");
assert.equal(run({ type: "completion-run-after-settle", waitMs: 0, count: 0 }).decision, "idle");
assert.equal(run({ type: "completion-run-after-settle", waitMs: 0, count: 1 }).decision, "attempt");
assert.equal(
  run({ type: "completion-run-after-admission", items: [item], sendBlocked: true }).decision,
  "retry",
);
assert.equal(
  run({ type: "completion-run-after-admission", items: [item], sendBlocked: true }).decision,
  "retry",
);
assert.equal(
  run({ type: "completion-run-after-admission", items: [], sendBlocked: false }).decision,
  "retry",
);
assert.equal(
  run({ type: "completion-run-after-admission", items: [item], sendBlocked: false }).decision,
  "claim",
);
assert.equal(
  run({ type: "completion-run-after-claim", items: [], blocked: false }).decision,
  "retry",
);
assert.equal(
  run({ type: "completion-run-after-claim", items: [item], blocked: true }).decision,
  "retry",
);
assert.equal(
  run({ type: "completion-run-after-claim", items: [item], blocked: false }).decision,
  "dispatch",
);
assert.equal(
  run({ type: "completion-admission-gate", admitted: false, claiming: false }).decision,
  "retry",
);
assert.equal(
  run({ type: "completion-admission-gate", admitted: true, claiming: true }).decision,
  "retry",
);
assert.equal(
  run({ type: "completion-admission-gate", admitted: true, claiming: false }).decision,
  "check",
);
assert.equal(run({ type: "completion-batch-work", items: [] }).decision, "idle");
assert.equal(run({ type: "completion-batch-work", items: [item] }).decision, "attempt");
assert.equal(run({ type: "completion-filter", items: [item] }).decision, "attempt");
assert.equal(
  run({ type: "completion-filter", items: [item] }, { ...state, pending: new Map() }).decision,
  "retry",
);
const newer: Item = { ...item, revision: "r2" };
assert.deepEqual(run({ type: "completion-superseded-items", latest: [newer] }).items, [item]);
assert.equal(
  run({ type: "schedule-guidance", blocked: true, delayMs: 3, waitMs: 5 }).decision,
  "blocked",
);
assert.equal(run({ type: "schedule-guidance", blocked: false, delayMs: 3, waitMs: 5 }).waitMs, 5);
assert.equal(run({ type: "schedule-completions", blocked: true, delayMs: 3 }).decision, "blocked");
assert.equal(
  run(
    { type: "schedule-completions", blocked: false, delayMs: 3 },
    { ...state, pending: new Map() },
  ).decision,
  "blocked",
);
assert.equal(run({ type: "schedule-completions", blocked: false, delayMs: 3 }).decision, "ready");

assert.equal(run({ type: "claim-source", item, available: false }).decision, "skip");
assert.equal(run({ type: "claim-source", item, available: true }).decision, "call");
const notice: Item = { ...item, key: "notice:one", data: { kind: "notification", id: "notice" } };
assert.equal(run({ type: "claim-source", item: notice, available: false }).decision, "claim");
assert.equal(run({ type: "claim-completion", item, writerCurrent: false }).decision, "stale");
assert.equal(
  run({ type: "claim-completion", item, writerCurrent: true }, { ...state, pending: new Map() })
    .decision,
  "skip",
);
assert.equal(
  run({ type: "claim-completion", item, writerCurrent: true, decision: "send" }).decision,
  "claim",
);
assert.equal(
  run({
    type: "claim-completion",
    item,
    writerCurrent: true,
    decision: "already delivered",
  }).decision,
  "consume",
);
assert.equal(
  run({
    type: "claim-completion",
    item,
    writerCurrent: true,
    decision: "retry later",
  }).decision,
  "skip",
);
assert.equal(
  run({ type: "claim-completion", item: notice, writerCurrent: true }).decision,
  "claim",
);
const consumed = run({ type: "claim-consume-written", item, success: true });
assert.equal(consumed.state.pending.has(item.key), false);
assert.deepEqual(consumed.effects, [{ type: "retire-callback", key: item.key }]);
assert.equal(
  run({ type: "claim-consume-written", item, success: false }).state.pending.has(item.key),
  true,
);

console.log("quiet-state dispatch machine tests passed");
