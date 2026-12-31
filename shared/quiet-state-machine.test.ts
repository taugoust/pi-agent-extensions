import test from "node:test";
import assert from "node:assert/strict";
import {
  activityAlreadyRecorded,
  alreadyHandled,
  completionIdentity,
  completionSuperseded,
  hasActivityRetry,
  hasSequence,
  isCompletion,
  isControlRequest,
  isIdleWake,
  step,
  type Event,
  type Item,
  type State,
} from "./quiet-state-machine.ts";
import type { QuietStateReceipt, QuietUpdate } from "./quiet-state.ts";

function item(
  key: string,
  data: QuietUpdate = { kind: "job", id: key, completion: true },
  overrides: Partial<Item> = {},
): Item {
  return { key, revision: `rev-${key}`, bytes: 20, data, queuedAt: 100, ...overrides };
}
function receipt(
  value: Item,
  state: QuietStateReceipt["state"],
  update: QuietUpdate = value.data,
): QuietStateReceipt {
  return { v: 1, key: value.key, revision: value.revision, state, at: 1, update };
}
function state(
  pending: Item[] = [],
  receipts: QuietStateReceipt[] = [],
  retries: Item[] = [],
): State {
  return {
    pending: new Map(pending.map((value) => [value.key, value])),
    receipts: new Map(receipts.map((value) => [value.key, value])),
    activityRetries: new Map(retries.map((value) => [value.key, value])),
  };
}
function snapshot(source: State) {
  return {
    pending: [...source.pending],
    receipts: [...source.receipts],
    activityRetries: [...(source.activityRetries ?? [])],
  };
}
function assertPriorUnchanged(source: State, before: ReturnType<typeof snapshot>) {
  assert.deepEqual(snapshot(source), before);
}

test("pure predicates recognize completions, sequences, wake types, and exact identities", () => {
  const complete = {
    kind: "subagent",
    id: "parent",
    job_id: "job-a",
    child_id: "child-a",
    completion: true,
    through_sequence: 4,
  } as const;
  assert.equal(isCompletion(complete), true);
  assert.equal(isCompletion({ kind: "notification", id: "n", completion: true }), false);
  assert.equal(completionIdentity(complete), "child-a");
  assert.notEqual(
    completionIdentity(complete),
    completionIdentity({ ...complete, child_id: "child-b" }),
  );
  assert.equal(hasSequence({ kind: "watch", id: "w", through_sequence: 0 }), true);
  assert.equal(hasSequence({ kind: "watch", id: "w", through_sequence: 1.5 }), false);
  assert.equal(isIdleWake(complete), true);
  assert.equal(isIdleWake({ kind: "watch", id: "w", through_sequence: 0 }), true);
  assert.equal(
    isIdleWake({ kind: "watch", id: "w", through_sequence: 0, requires_guidance: true }),
    false,
  );
  assert.equal(isIdleWake({ kind: "notification", id: "n", wake_parent: true }), true);
  assert.equal(
    isIdleWake({ kind: "notification", id: "n", wake_parent: true, requires_guidance: true }),
    false,
  );
});

test("offer rejects resolved, disabled, oversized, duplicate, handled, and full items", () => {
  const value = item("offer");
  const full = Array.from({ length: 512 }, (_, index) => item(`p-${index}`));
  const fullState = state(full);
  const cases: Array<[Event, string | undefined, string | undefined, State]> = [
    [
      { type: "offer", item: value, resolved: true, disabled: false, oversized: false },
      "duplicate",
      undefined,
      state(),
    ],
    [
      { type: "offer", item: value, resolved: false, disabled: true, oversized: false },
      "disabled",
      "disabled",
      state(),
    ],
    [
      { type: "offer", item: value, resolved: false, disabled: false, oversized: true },
      "oversized",
      "oversized",
      state(),
    ],
    [
      { type: "offer", item: value, resolved: false, disabled: false, oversized: false },
      "duplicate",
      undefined,
      state([value]),
    ],
    [
      { type: "offer", item: value, resolved: false, disabled: false, oversized: false },
      "duplicate",
      undefined,
      state([], [receipt(value, "recorded")]),
    ],
    [
      { type: "offer", item: value, resolved: false, disabled: false, oversized: false },
      "full",
      "full",
      fullState,
    ],
  ];
  for (const [event, decision, rejected, prior] of cases) {
    const before = snapshot(prior);
    const result = step(prior, event);
    assert.equal(result.decision, decision);
    assert.equal(result.rejected, rejected);
    assert.deepEqual(result.effects, []);
    assertPriorUnchanged(prior, before);
  }
  const guidance = item("guidance", {
    kind: "job",
    id: "j",
    requires_guidance: true,
    guidance: {
      ownerSessionId: "owner",
      ownerRuntimeEpoch: "runtime",
      taskId: "task",
      childId: "child",
      attempt: 1,
      workerEpoch: "worker",
      workerRuntimeEpoch: "worker-runtime",
      requestId: "request",
    },
  });
  assert.equal(
    step(state([guidance]), {
      type: "offer",
      item: { ...guidance, revision: "new" },
      resolved: false,
      disabled: false,
      oversized: false,
    }).decision,
    "duplicate",
  );
  assert.equal(
    alreadyHandled(
      state([], [receipt({ ...value, key: "guidance:signed" }, "recorded")]),
      "guidance:signed",
      "changed",
    ),
    true,
  );
  const guidanceKey = item("guidance:signed", { kind: "notification", id: "n" });
  assert.equal(
    alreadyHandled(state([], [receipt(guidanceKey, "consumed")]), guidanceKey.key, "different"),
    true,
  );
});

test("offers write queued wakes or recorded routine updates; writes commit only on success", () => {
  const wake = item("wake");
  const prior = state([wake]);
  const before = snapshot(prior);
  const offer = step(prior, {
    type: "offer",
    item: wake,
    resolved: false,
    disabled: false,
    oversized: false,
  });
  assert.equal(offer.decision, "duplicate");
  assertPriorUnchanged(prior, before);

  const wakeItem = item("new-wake");
  const queued = step(state(), {
    type: "offer",
    item: wakeItem,
    resolved: false,
    disabled: false,
    oversized: false,
  });
  assert.deepEqual(queued.effects, [{ type: "write", item: wakeItem, state: "queued" }]);
  const failedBefore = snapshot(queued.state);
  const failed = step(queued.state, {
    type: "offer-written",
    item: wakeItem,
    wake: true,
    success: false,
  });
  assert.equal(failed.rejected, "write-failed");
  assert.deepEqual(snapshot(failed.state), failedBefore);
  const succeeded = step(queued.state, {
    type: "offer-written",
    item: wakeItem,
    wake: true,
    success: true,
  });
  assert.equal(succeeded.state.pending.get(wakeItem.key), wakeItem);
  assert.equal(queued.state.pending.has(wakeItem.key), false);

  const routine = item("routine", { kind: "job", id: "routine", state: "running" });
  const offered = step(state([{ ...routine, revision: "old" }]), {
    type: "offer",
    item: routine,
    resolved: false,
    disabled: false,
    oversized: false,
  });
  assert.deepEqual(offered.effects, [{ type: "write", item: routine, state: "recorded" }]);
  assert.equal(offered.state.pending.has(routine.key), false);
  const routineBefore = snapshot(offered.state);
  const committed = step(offered.state, {
    type: "offer-written",
    item: routine,
    wake: false,
    success: true,
  });
  assert.equal(committed.state.pending.size, 0);
  assertPriorUnchanged(offered.state, routineBefore);
});

test("restored receipts and legacy messages preserve chronological delivery evidence", () => {
  const value = item("history");
  const other = item("other");
  const old = item(value.key, value.data, { revision: "old" });
  const prior = state();
  const before = snapshot(prior);
  const restored = step(prior, {
    type: "restore-history",
    entries: [
      { type: "receipt", receipt: receipt(value, "queued") },
      { type: "message", items: [old] },
    ],
  });
  assert.equal(restored.state.receipts.get(value.key)?.state, "queued");
  const delivered = step(restored.state, {
    type: "restore-history",
    entries: [
      { type: "message", items: [value] },
      { type: "message", items: [other], at: 22 },
    ],
  });
  assert.equal(delivered.state.receipts.get(value.key)?.state, "delivered");
  assert.equal(delivered.state.receipts.get(value.key)?.at, 1);
  assert.equal(delivered.state.receipts.get(other.key)?.at, 22);
  const consumed = step(delivered.state, {
    type: "restore-history",
    entries: [
      { type: "receipt", receipt: receipt(value, "consumed") },
      { type: "message", items: [value], at: 99 },
      { type: "message", items: [item("legacy")] },
    ],
  });
  assert.equal(consumed.state.receipts.get(value.key)?.state, "consumed");
  assert.equal(consumed.state.receipts.get("legacy")?.at, 0);
  assertPriorUnchanged(prior, before);
  assert.equal(restored.state.receipts.get(value.key)?.state, "queued");
});

test("receipt observation replaces by key without mutating prior maps", () => {
  const old = item("r");
  const prior = state([], [receipt(old, "queued")]);
  const before = snapshot(prior);
  const nextReceipt = receipt(old, "delivered");
  const result = step(prior, { type: "receipt-observed", receipt: nextReceipt });
  assert.equal(result.state.receipts.get(old.key), nextReceipt);
  assert.equal(prior.receipts.get(old.key)?.state, "queued");
  assertPriorUnchanged(prior, before);
});

test("activity retries preserve the highest sequence and clear only at durable evidence", () => {
  const key = "activity-key";
  const low = item(key, {
    kind: "subagent",
    id: "s",
    job_id: "j",
    child_id: "c",
    activity: true,
    through_sequence: 2,
  });
  const high = item(key, { ...low.data, through_sequence: 5 }, { revision: "high" });
  const prior = state([], [], [high]);
  const before = snapshot(prior);
  const result = step(prior, { type: "activity", item: low });
  assert.equal(result.effects[0]?.item, high);
  assert.equal(result.state.activityRetries?.get(key), high);
  assertPriorUnchanged(prior, before);
  assert.equal(hasActivityRetry(result.state, completionIdentity(high.data)), true);

  const greater = item("later", { ...high.data, through_sequence: 6 });
  const next = step(result.state, { type: "activity", item: greater });
  assert.equal(next.effects[0]?.item, greater);
  const failure = step(next.state, { type: "activity-written", item: greater, success: false });
  assert.equal(failure.state.activityRetries?.has("later"), true);
  const success = step(failure.state, { type: "activity-written", item: greater, success: true });
  assert.equal(success.state.activityRetries?.has("later"), false);

  const recordedState = state(
    [],
    [receipt(high, "recorded", { ...high.data, activity: true, through_sequence: 5 })],
  );
  assert.equal(
    activityAlreadyRecorded(recordedState, high.key, {
      ...high,
      data: { ...high.data, through_sequence: 5 },
    }),
    true,
  );
  const equal = step(state(), {
    type: "activity",
    item: { ...high, data: { ...high.data, through_sequence: 5 } },
  });
  assert.equal(equal.effects.length, 1);
  assert.equal(step(recordedState, { type: "activity", item: high }).decision, "recorded");
  assert.equal(
    step(state(), { type: "activity", item: high }).state.activityRetries?.has(high.key),
    true,
  );
});

test("activity and handled terminals supersede older completion wakes", () => {
  const update = {
    kind: "job",
    id: "same",
    job_id: "job",
    child_id: "child",
    completion: true,
    through_sequence: 4,
  } as const;
  const completion = item("completion", update);
  const activity = item("activity", {
    ...update,
    completion: undefined,
    activity: true,
    through_sequence: 5,
  });
  const activityReceipt = receipt(activity, "recorded");
  assert.equal(completionSuperseded(state([], [activityReceipt]), update), true);
  assert.equal(completionSuperseded(state([], [receipt(completion, "consumed")]), update), true);
  assert.equal(completionSuperseded(state([], [receipt(completion, "delivered")]), update), true);
  assert.equal(completionSuperseded(state([], [receipt(activity, "queued")]), update), false);
  const queued = item("queued", { ...update, through_sequence: 4 });
  const prior = state([queued], [activityReceipt]);
  const before = snapshot(prior);
  assert.equal(step(prior, { type: "supersede" }).state.pending.size, 0);
  assertPriorUnchanged(prior, before);
  const sweep = step(prior, { type: "activity-written", item: activity, success: false });
  assert.equal(sweep.state.pending.size, 0);
  assertPriorUnchanged(prior, before);
});

test("worker activity does not supersede a guidance notification (#1143)", () => {
  const question = item("question", {
    kind: "notification",
    id: "question",
    child_id: "child",
    requires_guidance: true,
    wake_parent: true,
    through_sequence: 4,
  });
  const activity = item("activity", {
    kind: "subagent",
    id: "activity",
    child_id: "child",
    activity: true,
    through_sequence: 5,
  });
  for (const prior of [state([], [receipt(activity, "recorded")]), state([], [], [activity])]) {
    assert.equal(completionSuperseded(prior, question.data), false);
    const offered = step(prior, {
      type: "offer",
      item: question,
      resolved: false,
      disabled: false,
      oversized: false,
    });
    assert.equal(offered.decision, "write");
    assert.deepEqual(offered.effects, [{ type: "write", item: question, state: "queued" }]);
  }
  const prior = state([question], [receipt(activity, "recorded")]);
  assert.equal(step(prior, { type: "supersede" }).state.pending.has(question.key), true);
  assert.equal(
    step(prior, { type: "activity-written", item: activity, success: true }).state.pending.has(
      question.key,
    ),
    true,
  );
  const batch = step(prior, {
    type: "guidance-batch",
    admission: false,
    offered: new Map(),
    prefixBytes: { structured: 0, legacy: 0 },
  });
  assert.deepEqual(batch.items, [question]);
});

test("a queued wake notice survives later activity from its child (#1230)", () => {
  // The session log order. The notice is queued first, then the still-working child
  // reports activity at a higher sequence.
  const notice = item("notice", {
    kind: "notification",
    id: "job:child:1490",
    child_id: "child",
    requires_guidance: false,
    wake_parent: true,
    through_sequence: 1490,
  });
  const activity = item("activity", {
    kind: "subagent",
    id: "job:child:activity",
    job_id: "job",
    child_id: "child",
    activity: true,
    completion: false,
    requires_guidance: false,
    through_sequence: 1492,
  });
  const queued = state([notice], [receipt(notice, "queued"), receipt(activity, "recorded")]);
  const written = step(queued, { type: "activity-written", item: activity, success: true });
  assert.deepEqual([...written.state.pending.keys()], [notice.key]);
  assert.deepEqual([...step(queued, { type: "supersede" }).state.pending.keys()], [notice.key]);
  assert.deepEqual(step(queued, { type: "collect-wakes" }).items, [notice]);
  assert.equal(completionSuperseded(queued, notice.data), false);
});

test(
  "consume failures preserve pending entries; success removes exact and optionally superseded " +
    "entries",
  () => {
    const target = item("target");
    const older = item("older", { ...target.data, through_sequence: 1 });
    const newer = item("newer", { ...target.data, through_sequence: 3 });
    const activity = item("activity", {
      ...target.data,
      completion: undefined,
      activity: true,
      through_sequence: 2,
    });
    const prior = state([target, older, newer], [receipt(activity, "recorded")]);
    const before = snapshot(prior);
    const failed = step(prior, {
      type: "consume-written",
      item: target,
      success: false,
      supersede: true,
    });
    assert.equal(failed.rejected, "write-failed");
    assertPriorUnchanged(prior, before);
    const removedOne = step(prior, {
      type: "consume-written",
      item: target,
      success: true,
      supersede: false,
    });
    assert.deepEqual([...removedOne.state.pending.keys()], ["older", "newer"]);
    assertPriorUnchanged(prior, before);
    const removedSuperseded = step(prior, {
      type: "consume-written",
      item: target,
      success: true,
      supersede: true,
    });
    assert.deepEqual([...removedSuperseded.state.pending.keys()], ["newer"]);
  },
);

test("delivery observation removes pending work regardless of receipts", () => {
  const value = item("delivery");
  const prior = state([value]);
  const before = snapshot(prior);
  const result = step(prior, { type: "delivery-observed", item: value });
  assert.equal(result.state.pending.has(value.key), false);
  assertPriorUnchanged(prior, before);
});

test("restore clears queues for reload, restart and branch moves", () => {
  const queued = item("queued");
  const prior = state([queued], [receipt(queued, "delivered")], [queued]);
  const before = snapshot(prior);
  const begun = step(prior, { type: "restore-begin", reason: "reload" });
  assert.equal(begun.state.pending.size, 0);
  assert.equal(begun.state.receipts.size, 0);
  assert.equal(begun.state.activityRetries?.size, 1);
  assertPriorUnchanged(prior, before);
  for (const reason of ["reload", "restart", "branch-move"] as const) {
    const result = step(state([queued], [receipt(queued, "delivered")]), {
      type: "restore-begin",
      reason,
    });
    assert.equal(result.state.pending.size, 0);
    assert.equal(result.state.receipts.size, 0);
  }
  const restored = step(state(), {
    type: "restore-open",
    item: queued,
    receipt: receipt(queued, "queued"),
  });
  assert.deepEqual(restored.effects, []);
  assert.equal(restored.state.pending.get(queued.key), queued);
  const closed = step(state(), {
    type: "restore-open",
    item: queued,
    receipt: receipt(queued, "delivered"),
  });
  assert.equal(closed.state.pending.size, 0);
  const routine = item("routine", { kind: "job", id: "routine" });
  const notWake = step(state(), {
    type: "restore-open",
    item: routine,
    receipt: receipt(routine, "queued"),
  });
  assert.equal(notWake.state.pending.size, 0);
  assert.equal(notWake.effects.length, 0);
});

test(
  "collect-wakes coalesces by completion identity, honors sequence high water, and excludes " +
    "blocked work",
  () => {
    const old = item(
      "old",
      { kind: "job", id: "j", job_id: "j", child_id: "c", completion: true, through_sequence: 1 },
      { queuedAt: 5 },
    );
    const latest = item("latest", { ...old.data, through_sequence: 2 }, { queuedAt: 2 });
    const other = item("other", { ...old.data, child_id: "different", through_sequence: 1 });
    const waiting = item("waiting", { ...old.data, child_id: "retry" });
    const retry = item("retry", {
      ...waiting.data,
      completion: undefined,
      activity: true,
      through_sequence: 1,
    });
    const superseded = item("superseded", { ...old.data, child_id: "sup", through_sequence: 1 });
    const activity = item("sup-activity", {
      ...superseded.data,
      completion: undefined,
      activity: true,
      through_sequence: 2,
    });
    const prior = state(
      [old, latest, other, waiting, superseded],
      [receipt(activity, "recorded")],
      [retry],
    );
    const before = snapshot(prior);
    const result = step(prior, { type: "collect-wakes" });
    assert.deepEqual(result.items?.map((value) => value.key).sort(), ["latest", "other"]);
    assert.equal(result.state.pending.has("superseded"), false);
    assert.equal(result.state.pending.has("waiting"), true);
    assertPriorUnchanged(prior, before);
  },
);

test("fit-batch respects count and byte limits in input order", () => {
  const values = Array.from({ length: 18 }, (_, index) => item(`batch-${index}`));
  const firstSixteen = step(state(), {
    type: "fit-batch",
    items: values,
    batchBytes: values.map(() => 6000),
  });
  assert.deepEqual(firstSixteen.items, values.slice(0, 16));
  const oversized = step(state(), {
    type: "fit-batch",
    items: values.slice(0, 4),
    batchBytes: [1, 6000, 6001, 1],
  });
  assert.deepEqual(oversized.items, values.slice(0, 2));
  const alone = step(state(), {
    type: "fit-batch",
    items: values.slice(0, 2),
    batchBytes: [7000, 7001],
  });
  assert.deepEqual(alone.items, values.slice(0, 1), "a large first wake must still go out");
  assert.deepEqual(
    step(state(), { type: "fit-batch", items: values, batchBytes: [] }).items,
    values.slice(0, 16),
  );
});

test("control requests are authenticated from the complete idle-decision identity", () => {
  const valid = {
    kind: "notification" as const,
    id: "notice",
    child_id: `subagent-child-${"a".repeat(24)}`,
    requires_guidance: true,
    admission_control: {
      kind: "idle-decision" as const,
      request_id: `idle:${"b".repeat(32)}`,
      worker_epoch: "c".repeat(32),
    },
  };
  assert.equal(isControlRequest(valid), true);
  assert.equal(isControlRequest({ ...valid, child_id: "forged-child" }), false);
  assert.equal(
    isControlRequest({
      ...valid,
      admission_control: { ...valid.admission_control, request_id: "forged" },
    }),
    false,
  );
  assert.equal(
    isControlRequest({
      ...valid,
      admission_control: { ...valid.admission_control, kind: "idle-decision-resolved" },
    }),
    false,
  );
});

test("guidance batches rotate fairly and honor admission and control gates", () => {
  const childA = `subagent-child-${"a".repeat(24)}`;
  const childB = `subagent-child-${"b".repeat(24)}`;
  const childC = `subagent-child-${"c".repeat(24)}`;
  const make = (key: string, child: string, seq: number): Item =>
    item(
      key,
      {
        kind: "notification",
        id: key,
        child_id: child,
        requires_guidance: true,
      },
      { queuedAt: seq },
    );
  const a1 = make("a1", childA, 1);
  const a2 = make("a2", childA, 2);
  const b1 = make("b1", childB, 3);
  const c1 = make("c1", childC, 4);
  const prior = state([a1, a2, b1, c1]);
  const before = snapshot(prior);
  const rotated = step(prior, {
    type: "guidance-batch",
    admission: false,
    offered: new Map(),
    after: childA,
    prefixBytes: { structured: 0, legacy: 0 },
  });
  assert.deepEqual(
    rotated.items?.map((value) => value.key),
    ["b1", "c1", "a1", "a2"],
  );
  assertPriorUnchanged(prior, before);

  const admitted = step(prior, {
    type: "guidance-batch",
    admission: true,
    offered: new Map(),
    prefixBytes: { structured: 0, legacy: 0 },
  });
  assert.deepEqual(admitted.items, []);
  const pendingBatch = state([a1, b1], [receipt(a1, "queued")]);
  const dispatchedBatch = step(pendingBatch, {
    type: "guidance-batch",
    admission: false,
    offered: new Map(),
    prefixBytes: { structured: 0, legacy: 0 },
  });
  assert.deepEqual(
    dispatchedBatch.items?.map((value) => value.key),
    ["a1", "b1"],
  );

  const control = item("control", {
    kind: "notification",
    id: "control",
    child_id: childC,
    requires_guidance: true,
    admission_control: {
      kind: "idle-decision",
      request_id: `idle:${"d".repeat(32)}`,
      worker_epoch: "e".repeat(32),
    },
  });
  const mixed = state([a1, control]);
  const controls = step(mixed, {
    type: "guidance-batch",
    admission: true,
    offered: new Map(),
    prefixBytes: { structured: 0, legacy: 0 },
  });
  assert.deepEqual(
    controls.items?.map((value) => value.key),
    ["control"],
  );
  assertPriorUnchanged(mixed, snapshot(mixed));
});

test("guidance batches bound items and bytes and send oversized payloads alone", () => {
  const values = Array.from({ length: 18 }, (_, index) =>
    item(
      `g-${index}`,
      {
        kind: "notification",
        id: `g-${index}`,
        requires_guidance: true,
      },
      { queuedAt: index },
    ),
  );
  const limited = step(state(values), {
    type: "guidance-batch",
    admission: false,
    offered: new Map(),
    prefixBytes: { structured: 0, legacy: 0 },
  });
  assert.equal(limited.items?.length, 16);
  const offered = new Map(values.slice(0, 16).map((value) => [value.key, value.revision]));
  const withOfferedBatch = step(state(values), {
    type: "guidance-batch",
    admission: false,
    offered,
    prefixBytes: { structured: 0, legacy: 0 },
  });
  assert.deepEqual(withOfferedBatch.items, values.slice(16));
  const changedFinal = { ...values[0], revision: "new-final" };
  assert.deepEqual(
    step(state([changedFinal]), {
      type: "guidance-batch",
      admission: false,
      offered,
      prefixBytes: { structured: 0, legacy: 0 },
    }).items,
    [changedFinal],
  );
  const huge = item(
    "huge",
    { kind: "notification", id: "huge", requires_guidance: true },
    { bytes: 4000 },
  );
  const small = item(
    "small",
    { kind: "notification", id: "small", requires_guidance: true },
    { bytes: 20 },
  );
  const result = step(state([huge, small]), {
    type: "guidance-batch",
    admission: false,
    offered: new Map(),
    prefixBytes: { structured: 0, legacy: 0 },
  });
  assert.deepEqual(result.items, [huge]);
  const later = step(state([small, huge]), {
    type: "guidance-batch",
    admission: false,
    offered: new Map(),
    prefixBytes: { structured: 0, legacy: 0 },
  });
  assert.deepEqual(later.items, [small], "an oversized payload never joins a batch");
  const prefixOversized = step(state([small]), {
    type: "guidance-batch",
    admission: false,
    offered: new Map(),
    prefixBytes: { structured: 6000, legacy: 6000 },
  });
  assert.deepEqual(prefixOversized.items, [small]);
});

test("authenticated guidance identities remain distinct when keys differ", () => {
  const authA = {
    ownerSessionId: "owner",
    ownerRuntimeEpoch: "runtime",
    taskId: "task-a",
    childId: "child-a",
    attempt: 1,
    workerEpoch: "worker",
    workerRuntimeEpoch: "worker-runtime",
    requestId: "request-a",
  };
  const authB = { ...authA, taskId: "task-b", childId: "child-b", requestId: "request-b" };
  const first = item("guidance:request-a", {
    kind: "notification",
    id: "same",
    requires_guidance: true,
    guidance: authA,
  });
  const second = item("guidance:request-b", {
    kind: "notification",
    id: "same",
    requires_guidance: true,
    guidance: authB,
  });
  const acceptedA = step(state(), {
    type: "offer",
    item: first,
    resolved: false,
    disabled: false,
    oversized: false,
  });
  const acceptedB = step(acceptedA.state, {
    type: "offer",
    item: second,
    resolved: false,
    disabled: false,
    oversized: false,
  });
  assert.equal(acceptedB.decision, "write");
  const writes = step(acceptedB.state, {
    type: "offer-written",
    item: first,
    wake: true,
    success: true,
  });
  const secondWrite = step(writes.state, {
    type: "offer-written",
    item: second,
    wake: true,
    success: true,
  });
  assert.deepEqual([...secondWrite.state.pending.keys()].sort(), [first.key, second.key]);
  assert.notEqual(first.data.guidance?.requestId, second.data.guidance?.requestId);
  assert.equal(
    step(secondWrite.state, {
      type: "offer",
      item: { ...first, revision: "changed" },
      resolved: false,
      disabled: false,
      oversized: false,
    }).decision,
    "duplicate",
  );
});
