import test from "node:test";
import assert from "node:assert/strict";
import {
  step,
  type State,
  type Event,
  type BrokerCandidate,
} from "./quiet-state-policy-machine.ts";
import type { Item } from "./quiet-state-machine.ts";
import type { QuietStateReceipt, QuietUpdate } from "./quiet-state.js";

function item(data: QuietUpdate, key = "guidance:key"): Item {
  return { key, revision: "revision", bytes: 40, data, queuedAt: 12 };
}
function receipt(value: Item, state: QuietStateReceipt["state"], at = 1): QuietStateReceipt {
  return { v: 1, key: value.key, revision: value.revision, state, at, update: value.data };
}
function state(overrides: Partial<State> = {}): State {
  return { pending: new Map(), receipts: new Map(), ...overrides };
}
const guidance: QuietUpdate = {
  kind: "notification",
  id: "legacy-id",
  child_id: "child",
  requires_guidance: true,
  guidance: {
    ownerSessionId: "session",
    ownerRuntimeEpoch: "runtime",
    taskId: "task",
    childId: "child",
    attempt: 2,
    workerEpoch: "worker",
    workerRuntimeEpoch: "worker-runtime",
    requestId: "request",
  },
};

function run(source: State, event: Event) {
  const result = step(source, event);
  assert.notEqual(result.state, source);
  return result;
}

test("diagnostic restore, failure backoff, clearing, and settled-key policy", () => {
  const restored = run(state(), {
    type: "policy-restore-diagnostic",
    data: { cause: "offline", keys: ["k"], attempt: 2, nextRetryAt: 99 },
  });
  assert.equal(restored.state.diagnostic?.cause, "offline");
  assert.equal(restored.state.retryAt, 99);
  assert.equal(
    run(state(), { type: "policy-restore-diagnostic", data: {} }).state.diagnostic,
    undefined,
  );

  const failure = run(restored.state, {
    type: "policy-report-failure",
    cause: "bad\ninput",
    keys: ["missing", "guidance:key"],
    retry: true,
    updates: [{ key: "guidance:key", data: guidance }],
    now: 100,
    maxRetryMs: 300_000,
    maxBatchItems: 16,
  });
  assert.equal(failure.state.diagnostic?.cause, "bad input");
  assert.equal(failure.state.diagnostic?.attempt, 1);
  assert.equal(failure.state.retryAt, 1100);
  assert.deepEqual(failure.affected, [
    {
      key: "guidance:key",
      id: "legacy-id",
      child_id: "child",
      guidance: guidance.guidance,
    },
  ]);
  assert.deepEqual(failure.effects[0], {
    type: "persist-diagnostic",
    diagnostic: failure.state.diagnostic,
  });

  const settled = run(failure.state, {
    type: "policy-diagnostic-keys-settled",
    settledKeys: ["missing", "guidance:key"],
  });
  assert.equal(settled.decision, true);
  assert.equal(
    run(failure.state, {
      type: "policy-diagnostic-keys-settled",
      settledKeys: ["guidance:key"],
    }).decision,
    false,
  );
  const cleared = run(failure.state, { type: "policy-clear-failure" });
  assert.equal(cleared.state.diagnostic, undefined);
  assert.equal(cleared.state.retryAt, 0);
  assert.deepEqual(cleared.effects, [{ type: "persist-resolved-diagnostic" }]);
  const persistFailed = run(failure.state, { type: "policy-diagnostic-persistence-failed" });
  assert.equal(persistFailed.state.diagnostic?.cause, "bad input. Diagnostic persistence failed");
  assert.equal(
    failure.state.diagnostic?.cause,
    "bad input",
    "failure must not mutate prior diagnostic",
  );
});

test("uncertain dispatch excludes unsent and suppresses duplicate reports", () => {
  const first = item(guidance);
  const second = item({ ...guidance, id: "second" }, "guidance:second");
  const source = state({
    pending: new Map([
      [first.key, first],
      [second.key, second],
    ]),
    receipts: new Map([
      [first.key, receipt(first, "dispatching", 1)],
      [second.key, receipt(second, "dispatching", 1)],
    ]),
    unsent: new Map([[second.key, second]]),
  });
  assert.deepEqual(
    run(source, {
      type: "policy-uncertain-dispatch-keys",
      expiredOnly: false,
      now: 5,
      ackTimeoutMs: 10,
      maxBatchItems: 16,
    }).decision,
    [first.key],
  );
  assert.deepEqual(
    run(source, {
      type: "policy-uncertain-dispatch-keys",
      expiredOnly: true,
      now: 10,
      ackTimeoutMs: 10,
      maxBatchItems: 16,
    }).decision,
    [],
  );
  assert.deepEqual(
    run(source, {
      type: "policy-uncertain-dispatch-keys",
      expiredOnly: true,
      now: 11,
      ackTimeoutMs: 10,
      maxBatchItems: 16,
    }).decision,
    [first.key],
  );
  const priorDiagnostic = {
    cause: "Uncertain guidance dispatch retained",
    keys: [first.key],
    at: 1,
    nextRetryAt: 0,
    attempt: 1,
  };
  const duplicate = run(state({ diagnostic: priorDiagnostic }), {
    type: "policy-report-uncertain-dispatch",
    cause: "uncertain",
    keys: [first.key],
  });
  assert.equal(duplicate.decision, true);
  assert.deepEqual(duplicate.effects, []);
  const newReport = run(state(), {
    type: "policy-report-uncertain-dispatch",
    cause: "uncertain",
    keys: [first.key],
  });
  assert.equal(newReport.decision, false);
  assert.deepEqual(newReport.effects, [
    { type: "report-failure", cause: "uncertain", keys: [first.key], retry: false },
  ]);
});

test("broker snapshot keeps unavailable distinct from an available empty snapshot", () => {
  const previous = state({
    brokerReady: true,
    brokerPending: 4,
    brokerUpdates: new Map([["old", guidance]]),
  });
  const unavailable = run(previous, {
    type: "policy-broker-snapshot",
    available: false,
    maxInventory: 1024,
  });
  assert.equal(unavailable.state.brokerReady, false);
  assert.equal(unavailable.state.brokerPending, 4);
  assert.equal(unavailable.state.brokerUpdates?.has("old"), true);
  const empty = run(previous, {
    type: "policy-broker-snapshot",
    available: true,
    updates: [],
    ownerSessionId: "session",
    maxInventory: 1024,
  });
  assert.equal(empty.state.brokerReady, true);
  assert.equal(empty.state.brokerPending, 0);
  assert.equal(empty.state.brokerUpdates?.size, 0);
  const matching = { ...guidance, guidance: { ...guidance.guidance!, ownerSessionId: "session" } };
  const other = {
    ...guidance,
    id: "other",
    guidance: { ...guidance.guidance!, ownerSessionId: "other" },
  };
  const filtered = run(state(), {
    type: "policy-broker-snapshot",
    available: true,
    updates: [
      { data: matching, item: item(matching, "match"), batchBytes: 40 },
      { data: other, item: item(other, "other"), batchBytes: 40 },
    ],
    ownerSessionId: "session",
    maxInventory: 2,
  });
  assert.deepEqual(
    filtered.brokerSnapshot?.map(({ data }) => data),
    [matching],
  );
  const settled = run(
    state({
      diagnostic: { cause: "offline", keys: ["guidance:key"], at: 1, nextRetryAt: 0, attempt: 1 },
      receipts: new Map([["guidance:key", receipt(item(guidance), "consumed")]]),
    }),
    { type: "policy-broker-diagnostic-keys-settled", live: [] },
  );
  assert.equal(settled.decision, true);
  const live = run(
    state({
      diagnostic: { cause: "offline", keys: ["guidance:key"], at: 1, nextRetryAt: 0, attempt: 1 },
    }),
    { type: "policy-broker-diagnostic-keys-settled", live: ["guidance:key"] },
  );
  assert.equal(live.decision, false);
  const overLimit = run(state(), {
    type: "policy-broker-snapshot",
    available: true,
    updates: [
      { data: matching, item: item(matching), batchBytes: 40 },
      {
        data: { ...matching, id: "second" },
        item: item({ ...matching, id: "second" }),
        batchBytes: 40,
      },
    ],
    ownerSessionId: "session",
    maxInventory: 1,
  });
  assert.equal(overLimit.state.brokerReady, false);
  assert.deepEqual(overLimit.effects, [
    {
      type: "broker-failure",
      cause: "Broker snapshot exceeds bounded request inventory",
      key: "",
    },
  ]);
});

test("broker request ordering remains round-robin after the last served worker", () => {
  const updates = [guidance, { ...guidance, id: "two" }, { ...guidance, id: "three" }];
  const candidates = updates.map((data, index) => ({
    data,
    item: item(data, `k-${index}`),
    batchBytes: 20,
  }));
  const result = run(state(), {
    type: "policy-order-broker-updates",
    updates: candidates,
    groups: ["a", "b", "a"],
    after: "a",
  });
  assert.deepEqual(result.ordered, [candidates[1], candidates[0], candidates[2]]);
});

test("legacy migration preserves replacement-before-retirement and full identity", () => {
  const legacy: QuietUpdate = {
    kind: "notification",
    id: "guidance:request",
    child_id: "child",
    requires_guidance: true,
  };
  const old = item(legacy, "notification:request");
  const replacement = {
    ...guidance,
    child_id: "child",
    guidance: { ...guidance.guidance!, requestId: "guidance:request" },
  };
  const candidate: BrokerCandidate = { data: replacement, item: item(replacement), batchBytes: 40 };
  const source = state({
    pending: new Map([[old.key, old]]),
    receipts: new Map([[old.key, receipt(old, "dispatching")]]),
  });
  const plan = run(source, {
    type: "policy-retire-stale-guidance",
    live: [],
    updates: [candidate],
  });
  assert.deepEqual(
    plan.effects.map((effect) => effect.type),
    ["broker-replace"],
  );
  assert.equal(plan.effects[0]?.type === "broker-replace" && plan.effects[0].state, "dispatching");
  assert.equal(plan.effects[0]?.type === "broker-replace" && plan.effects[0].retiring, old);
  const failed = run(plan.state, {
    type: "policy-broker-replacement-written",
    item: plan.effects[0]!.type === "broker-replace" ? plan.effects[0]!.item : old,
    state: "dispatching",
    success: false,
    retiring: old,
  });
  assert.deepEqual(failed.effects, []);
  assert.equal(plan.state.pending.get(old.key), old);
  const completed = run(plan.state, {
    type: "policy-broker-replacement-written",
    item: plan.effects[0]!.type === "broker-replace" ? plan.effects[0]!.item : old,
    state: "dispatching",
    success: true,
    retiring: old,
  });
  assert.deepEqual(completed.effects, [{ type: "broker-consume", item: old }]);

  const noUpgrade = run(source, { type: "policy-upgrade-legacy-request", item: old, updates: [] });
  assert.equal(noUpgrade.decision, true);
  const upgrade = run(source, {
    type: "policy-upgrade-legacy-request",
    item: old,
    updates: [candidate],
  });
  assert.equal(upgrade.decision, false);
  assert.equal(upgrade.effects[0]?.type, "broker-replace");
});

test("broker write outcomes commit queue only after persistence succeeds", () => {
  const value = item(guidance);
  const prior = state();
  const queued = run(prior, { type: "policy-broker-queue-written", item: value, success: true });
  assert.equal(queued.state.pending.get(value.key), value);
  assert.equal(prior.pending.size, 0, "successful queue write must not mutate the input state");
  const failedQueue = run(state(), {
    type: "policy-broker-queue-written",
    item: value,
    success: false,
  });
  assert.equal(failedQueue.state.pending.size, 0);
  assert.equal(failedQueue.rejected, "write-failed");
  const replacementPrior = state();
  const replaced = run(replacementPrior, {
    type: "policy-broker-replacement-written",
    item: value,
    state: "queued",
    success: true,
  });
  assert.equal(replaced.state.pending.get(value.key), value);
  assert.equal(
    replacementPrior.pending.size,
    0,
    "successful replacement must not mutate the input state",
  );
  const adopted = run(state(), {
    type: "policy-broker-replacement-written",
    item: value,
    state: "delivered",
    success: true,
  });
  assert.equal(adopted.state.pending.size, 0);
  const failedReplacement = run(state(), {
    type: "policy-broker-replacement-written",
    item: value,
    state: "queued",
    success: false,
  });
  assert.equal(failedReplacement.state.pending.size, 0);
});

test("broker queue rejects oversized/full inventory and adopts matching legacy receipts", () => {
  const value = item(guidance);
  const oversized = run(state(), {
    type: "policy-queue-new-broker-requests",
    updates: [{ data: guidance, item: value, batchBytes: 5000 }],
    maxPending: 5,
    maxUpdateBytes: 1,
    maxBatchBytes: 1,
  });
  assert.equal(oversized.effects[0]?.type, "broker-failure");
  const duplicate = run(state(), {
    type: "policy-queue-new-broker-requests",
    updates: [
      { data: guidance, item: value, batchBytes: 40 },
      { data: guidance, item: value, batchBytes: 40 },
    ],
    maxPending: 5,
    maxUpdateBytes: 5000,
    maxBatchBytes: 5000,
  });
  assert.equal(duplicate.effects.filter((effect) => effect.type === "broker-queue").length, 1);
  const full = run(state({ pending: new Map([["other", value]]) }), {
    type: "policy-queue-new-broker-requests",
    updates: [
      {
        data: { ...guidance, id: "another" },
        item: item({ ...guidance, id: "another" }, "guidance:another"),
        batchBytes: 40,
      },
    ],
    maxPending: 1,
    maxUpdateBytes: 5000,
    maxBatchBytes: 5000,
  });
  assert.equal(full.effects[0]?.type, "broker-failure");

  const legacyReceipt = receipt(
    item({ ...guidance, guidance: undefined }, "notification:request"),
    "delivered",
  );
  const adopt = run(state({ receipts: new Map([[legacyReceipt.key, legacyReceipt]]) }), {
    type: "policy-adopt-legacy-receipt",
    data: guidance,
    item: value,
  });
  assert.equal(adopt.decision, "adopted");
  assert.equal(adopt.effects[0]?.type, "broker-replace");
  const reject = run(state(), { type: "policy-adopt-legacy-receipt", data: guidance, item: value });
  assert.equal(reject.decision, false);
});
