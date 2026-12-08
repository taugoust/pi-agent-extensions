import test from "node:test";
import assert from "node:assert/strict";
import { step, type State } from "./quiet-state-ack-machine.ts";
import type { Item } from "./quiet-state-machine.ts";
import type { QuietStateReceipt } from "./quiet-state.ts";

function item(key: string, revision = `r-${key}`): Item {
  return {
    key,
    revision,
    bytes: 10,
    queuedAt: 0,
    data: { kind: "job", id: key, completion: true },
  };
}
function receipt(value: Item, state: QuietStateReceipt["state"], at = 0): QuietStateReceipt {
  return { v: 1, key: value.key, revision: value.revision, state, at, update: value.data };
}
function state(
  options: {
    pending?: Item[];
    receipts?: QuietStateReceipt[];
    unsent?: Item[];
    activityRetries?: Item[];
    guidanceDelivered?: number;
  } = {},
): State {
  return {
    pending: new Map((options.pending ?? []).map((value) => [value.key, value])),
    receipts: new Map((options.receipts ?? []).map((value) => [value.key, value])),
    unsent: new Map((options.unsent ?? []).map((value) => [value.key, value])),
    activityRetries: new Map((options.activityRetries ?? []).map((value) => [value.key, value])),
    stats:
      options.guidanceDelivered === undefined
        ? undefined
        : { guidanceDelivered: options.guidanceDelivered },
  };
}

test("activity retry write outcomes release only durable retries without mutating input", () => {
  const value = item("activity");
  const prior = state({ activityRetries: [value] });
  assert.equal(
    step(prior, { type: "ack-activity-retry-written", item: value, success: false }).state
      .activityRetries?.size,
    1,
  );
  assert.equal(
    step(prior, { type: "ack-activity-retry-written", item: value, success: true }).state
      .activityRetries?.size,
    0,
  );
  assert.equal(prior.activityRetries?.size, 1);
});
test("producer callback retirement is selected only for an acknowledged key", () => {
  assert.deepEqual(
    step(state(), { type: "ack-producer-acknowledged", key: "k", callbackKeys: ["k"] }).effects,
    [{ type: "invoke-producer", key: "k" }],
  );
  assert.deepEqual(
    step(state(), { type: "ack-producer-acknowledged", key: "k", callbackKeys: [] }).effects,
    [],
  );
});

test("queued receipt outcomes update unsent retries without mutating prior state", () => {
  const value = item("queued");
  const before = state();
  assert.equal(
    step(before, { type: "ack-requeue-written", item: value, success: false }).state.unsent?.get(
      value.key,
    ),
    value,
  );
  const retryState = state({ unsent: [value] });
  const settled = step(retryState, {
    type: "ack-requeue-written",
    item: value,
    success: true,
  });
  assert.equal(settled.state.unsent?.size, 0);
  assert.equal(before.unsent?.size, 0);
});

test("activity retries drop recorded generations and retain unresolved writes", () => {
  const old = item("old", "r1");
  const latest = item("new", "r2");
  const recorded = {
    ...old,
    data: { kind: "job" as const, id: "old", activity: true, through_sequence: 4 },
  };
  const prior = state({
    activityRetries: [recorded, latest],
    receipts: [receipt(recorded, "recorded")],
  });
  const result = step(prior, { type: "ack-retry-activity" });
  assert.deepEqual(result.retryRecorded, [latest]);
  assert.equal(result.state.activityRetries?.has(old.key), false);
  assert.equal(prior.activityRetries?.has(old.key), true);
});

test("unsent retries wait for backoff and discard handled entries", () => {
  const handled = item("handled");
  const retry = item("retry");
  const prior = state({
    unsent: [handled, retry],
    receipts: [receipt(handled, "delivered")],
  });
  const early = step(prior, { type: "ack-retry-unsent", now: 9, retryAt: 10 });
  assert.deepEqual(early.requeue, []);
  assert.equal(early.state.unsent?.has(handled.key), false);
  const ready = step(prior, { type: "ack-retry-unsent", now: 10, retryAt: 10 });
  assert.deepEqual(ready.requeue, [retry]);
});

test("logged acknowledgement requires dispatching receipt and exact journal identity", () => {
  const first = item("same", "rev-1");
  const otherRevision = item("same", "rev-2");
  const unrelated = item("other");
  const prior = state({ pending: [first, unrelated], receipts: [receipt(first, "dispatching")] });
  const match = step(prior, {
    type: "ack-logged-dispatches",
    loggedItems: [otherRevision],
  });
  assert.deepEqual(match.loggedDispatches, []);
  const accepted = step(prior, {
    type: "ack-logged-dispatches",
    loggedItems: [first],
  });
  assert.deepEqual(accepted.loggedDispatches, [first]);
  assert.deepEqual(
    step(state({ pending: [first], receipts: [receipt(first, "queued")] }), {
      type: "ack-logged-dispatches",
      loggedItems: [first],
    }).loggedDispatches,
    [],
  );
});

test("guidance journal acknowledgement matches its full key even after revision changes", () => {
  const guidance: Item = {
    ...item("guidance:key", "current"),
    data: {
      kind: "notification",
      id: "request-id",
      guidance: {
        ownerSessionId: "owner",
        ownerRuntimeEpoch: "owner-epoch",
        taskId: "task",
        childId: "child",
        attempt: 1,
        workerEpoch: "worker",
        workerRuntimeEpoch: "worker-epoch",
        requestId: "request-id",
      },
    },
  };
  const journal = { ...guidance, revision: "older" };
  const prior = state({ pending: [guidance], receipts: [receipt(guidance, "dispatching")] });
  assert.deepEqual(
    step(prior, { type: "ack-logged-dispatches", loggedItems: [journal] }).loggedDispatches,
    [guidance],
  );
  assert.deepEqual(
    step(prior, {
      type: "ack-logged-dispatches",
      loggedItems: [{ ...journal, key: "notification:request-id" }],
    }).loggedDispatches,
    [],
  );
});

test("delivery observation increments only the guidance-delivered counter", () => {
  const guidance: Item = {
    ...item("guidance-counter"),
    data: { kind: "notification", id: "guidance-counter", requires_guidance: true },
  };
  const prior = state({ guidanceDelivered: 3 });
  const next = step(prior, { type: "ack-delivery-observed", item: guidance });
  assert.equal(next.state.stats?.guidanceDelivered, 4);
  assert.equal(prior.stats?.guidanceDelivered, 3);
  const routine = step(prior, {
    type: "ack-delivery-observed",
    item: item("routine"),
  });
  assert.equal(routine.state.stats?.guidanceDelivered, 3);
});

test("failed dispatch preparation requeues only earlier prepared items", () => {
  const first = item("first");
  const second = item("second");
  const third = item("third");
  const partial = step(state(), {
    type: "ack-mark-dispatching",
    items: [first, second, third],
    failedAt: 2,
  });
  assert.equal(partial.prepared, false);
  assert.deepEqual(partial.requeue, [first, second]);
  const rejected = step(state(), { type: "ack-mark-dispatching", items: [first], failedAt: 0 });
  assert.equal(rejected.prepared, false);
  assert.deepEqual(rejected.requeue, []);
  assert.equal(step(state(), { type: "ack-mark-dispatching", items: [first] }).prepared, true);
});

test("send errors retry only pending items and only for proven pre-acceptance rejection", () => {
  const pending = item("pending");
  const removed = item("removed");
  const prior = state({ pending: [pending] });
  const safe = step(prior, {
    type: "ack-send-error",
    items: [pending, removed],
    safe: true,
  });
  assert.deepEqual(safe.requeue, [pending, removed]);
  assert.deepEqual(safe.items, [pending, removed]);
  const uncertain = step(prior, {
    type: "ack-send-error",
    items: [pending],
    safe: false,
  });
  assert.equal(uncertain.requeue, undefined);
  assert.deepEqual(uncertain.effects, [
    { type: "report-send-error", items: [pending], safe: false },
  ]);
  const rejected = step(state(), {
    type: "ack-send-error",
    items: [removed],
    safe: true,
  });
  assert.equal(rejected.rejected, "nothing-to-do");
  assert.deepEqual(rejected.effects, []);
});

test("ack checks settled receipts, retry gates, and expired uncertain dispatches", () => {
  const delivered = item("delivered");
  const uncertain = item("uncertain");
  const prior = state({
    pending: [uncertain],
    receipts: [receipt(delivered, "delivered"), receipt(uncertain, "dispatching", 1)],
  });
  const result = step(prior, {
    type: "ack-check",
    now: 12_000,
    retryAt: 0,
    safeBoundary: true,
    diagnosticKeys: [delivered.key],
  });
  assert.equal(result.clearFailure, true);
  assert.deepEqual(result.uncertainKeys, [uncertain.key]);
  const blocked = step(prior, {
    type: "ack-check",
    now: 12_000,
    retryAt: 20_000,
    safeBoundary: true,
    diagnosticKeys: ["missing"],
  });
  assert.equal(blocked.clearFailure, false);
  assert.deepEqual(blocked.uncertainKeys, []);
});

test("ack timer selection and expiry reject settled or removed dispatches", () => {
  const pending = item("timer");
  const prior = state({ pending: [pending], receipts: [receipt(pending, "dispatching")] });
  assert.deepEqual(step(prior, { type: "ack-start-timer", items: [pending] }).items, [pending]);
  const removed = step(state(), { type: "ack-start-timer", items: [pending] });
  assert.deepEqual(removed.items, [pending]);
  assert.deepEqual(removed.effects, [{ type: "arm-ack-timer", items: [pending] }]);
  assert.deepEqual(step(prior, { type: "ack-timer-expired", items: [pending] }).uncertainKeys, [
    pending.key,
  ]);
  assert.deepEqual(
    step(state(), { type: "ack-timer-expired", items: [pending] }).uncertainKeys,
    [],
  );
});

test("activity timer gate and older wake revision selection are pure", () => {
  const retry = item("activity");
  assert.equal(
    step(state(), {
      type: "ack-schedule-activity",
      timerExists: false,
      retryCount: 1,
      available: true,
    }).schedule,
    true,
  );
  for (const event of [
    { timerExists: true, retryCount: 1, available: true },
    { timerExists: false, retryCount: 0, available: true },
    { timerExists: false, retryCount: 1, available: false },
  ])
    assert.equal(step(state(), { type: "ack-schedule-activity", ...event }).schedule, false);

  const old = item("wake", "old");
  const newest = item("wake", "new");
  const prior = state({ pending: [old] });
  const consumed = step(prior, {
    type: "ack-consume-older-wakes",
    latest: new Map([[JSON.stringify(["job", "wake", "wake"]), newest]]),
  });
  assert.deepEqual(consumed.items, [old]);
  assert.equal(prior.pending.has(old.key), true);
  assert.deepEqual(step(prior, { type: "ack-consume-older-wakes", latest: new Map() }).items, []);
});
