import assert from "node:assert/strict";
import { test } from "node:test";
import { initialState, step, type State, type Event } from "./delegated-goal-machine.ts";
import type { DelegatedGoalEntry } from "./delegated-goals.ts";

const entry: DelegatedGoalEntry = {
  id: "00000000-0000-4000-8000-000000000001",
  revision: 1,
  policyRevision: 1,
  text: "Goal",
  status: "active",
  tasks: [],
  child: { taskId: "task", childId: "child", jobId: "job", attempt: 1 },
  tokenBudget: null,
  tokensUsed: 0,
  automaticTurns: 0,
  noProgressTurns: 0,
  summary: null,
  waiting: null,
};

function reduce(state: State, event: Event) {
  const before = structuredClone(state);
  const result = step(state, event);
  assert.deepEqual(state, before);
  assert.equal(result.ok, true);
  if (!result.ok) throw new Error(result.reason);
  return result;
}

test("observation merges fields, revisions, restart proof and retryable pause evidence", () => {
  const stopped = reduce(initialState(), {
    type: "observed",
    entry,
    observed: { status: "paused", executionStopped: true, tokensUsed: 7 },
    registryRevision: 4,
    at: 123,
    normalization: { id: "event", now: 123 },
    pause: true,
  });
  assert.equal(stopped.entry?.status, "paused");
  assert.equal(stopped.entry?.tokensUsed, 7);
  assert.equal(stopped.entry?.policyRevision, 2);
  assert.equal(stopped.entry?.revision, 2);
  assert.equal(stopped.reconcilePause, true);
  assert.equal(stopped.retryablePause, false);
  assert.deepEqual(stopped.state.observations[entry.id], { state: "current", at: 123 });

  const retryable = reduce(stopped.state, {
    type: "observed",
    entry: { ...entry, status: "active" },
    observed: { status: "active", executionStopped: false },
    registryRevision: 4,
    at: 124,
    normalization: { id: "event-2", now: 124 },
    pause: true,
  });
  assert.equal(retryable.retryablePause, true);
  assert.equal(retryable.reconcilePause, false);
  const unprovenStop = reduce(initialState(), {
    type: "observed",
    entry,
    observed: { status: "blocked" },
    registryRevision: 4,
    at: 125,
    normalization: { id: "event-3", now: 125 },
    pause: true,
  });
  assert.equal(unprovenStop.entry?.status, "blocked");
  assert.equal(unprovenStop.reconcilePause, false);
  assert.equal(unprovenStop.retryablePause, false);
});

test("unavailable observation preserves last-seen time and snapshot projection", () => {
  const current = reduce(initialState(), {
    type: "observed",
    entry,
    observed: { status: "active" },
    registryRevision: 1,
    at: 50,
    normalization: { id: "event", now: 50 },
    pause: false,
  });
  const unavailable = reduce(current.state, {
    type: "observation-unavailable",
    entryId: entry.id,
    reason: "x".repeat(1100),
  });
  assert.deepEqual(unavailable.state.observations[entry.id], {
    state: "unavailable",
    at: 50,
    reason: "x".repeat(1000),
  });
  const projected = reduce(unavailable.state, {
    type: "snapshot",
    goals: { version: 1, revision: 1, entries: [entry] },
  });
  assert.deepEqual(projected.goals?.entries[0].observation, {
    state: "unavailable",
    at: 50,
    reason: "x".repeat(1000),
  });
});

test("launch reconciliation plans and proofs stay inside the reducer", () => {
  const oldChild = { taskId: "task", childId: "old-child", jobId: "old-job", attempt: 1 };
  const intent = {
    requestId: "start",
    action: "goals.resume",
    entryId: entry.id,
    expectedEntryRevision: 1,
    previousChild: oldChild,
    writerEpoch: "old-epoch",
  };
  const state = reduce(initialState(), { type: "prepare", intent }).state;
  const noChild = { ...entry, status: "paused" as const, child: null };
  assert.equal(
    reduce(state, {
      type: "launch-reconcile-plan",
      entry: noChild,
      runtimeEpoch: "current-epoch",
      canVerifyAbsent: true,
      canObserve: true,
    }).launchPlan?.type,
    "verify-absent",
  );
  assert.equal(
    reduce(state, {
      type: "launch-reconcile-plan",
      entry: noChild,
      runtimeEpoch: "old-epoch",
      canVerifyAbsent: true,
      canObserve: true,
    }).launchPlan?.type,
    "none",
  );
  assert.equal(
    reduce(state, {
      type: "launch-reconcile-plan",
      entry: { ...entry, status: "paused" },
      runtimeEpoch: "current-epoch",
      canVerifyAbsent: false,
      canObserve: true,
    }).launchPlan?.type,
    "observe",
  );
  assert.equal(
    reduce(state, {
      type: "launch-reconcile-plan",
      entry: undefined,
      runtimeEpoch: "current-epoch",
      canVerifyAbsent: true,
      canObserve: true,
    }).launchPlan?.type,
    "none",
  );

  const running = reduce(state, {
    type: "launch-observed",
    entry: { ...entry, status: "paused" },
    observed: { status: "active", executionStopped: false },
  });
  assert.equal(running.state.intents.length, 1);
  assert.equal(running.journalChanged, undefined);

  const stopped = reduce(state, {
    type: "launch-observed",
    entry: {
      ...entry,
      status: "paused",
      child: { ...oldChild, childId: "new-child", jobId: "new-job", attempt: 2 },
    },
    observed: { status: "paused", executionStopped: true },
  });
  assert.equal(stopped.entry?.child?.childId, oldChild.childId);
  assert.equal(stopped.state.intents.length, 0);
  assert.equal(stopped.journalChanged, true);

  const unknown = reduce(state, {
    type: "launch-observed",
    entry: { ...entry, status: "paused" },
    observed: null,
    unavailableReason: "unavailable",
  });
  assert.equal(unknown.state.intents.length, 1);
  assert.equal(unknown.state.observations[entry.id].state, "unavailable");
});

test("candidate selection, intent release and no-effect evidence are reducer-owned", () => {
  const prepared = reduce(initialState(), {
    type: "prepare",
    intent: {
      requestId: "r",
      action: "goals.pause",
      entryId: entry.id,
      expectedEntryRevision: 1,
    },
  });
  const candidates = reduce(prepared.state, {
    type: "observe-candidates",
    goals: { version: 1, revision: 1, entries: [entry] },
  });
  assert.deepEqual(
    candidates.candidates?.map((candidate) => [candidate.entry.id, candidate.pause]),
    [[entry.id, true]],
  );
  const outcome = reduce(prepared.state, {
    type: "effect-outcome",
    entryId: entry.id,
    noEffect: true,
  });
  assert.equal(outcome.journalChanged, true);
  assert.equal(outcome.state.intents.length, 0);
  const retryable = reduce(prepared.state, { type: "retryable-pauses", entryIds: [entry.id] });
  assert.equal(retryable.state.intents[0].phase, "retryable");
  const released = reduce(retryable.state, { type: "release", entryId: entry.id });
  assert.deepEqual(released.state.retryablePauses, []);
  const restored = reduce(retryable.state, { type: "restore", intents: [] });
  assert.deepEqual(restored.state.retryablePauses, []);
  const absent = reduce(prepared.state, { type: "launch-absent", entryId: entry.id });
  assert.equal(absent.journalChanged, true);
  assert.equal(absent.state.intents.length, 0);
  assert.equal(
    reduce(initialState(), { type: "launch-absent", entryId: entry.id }).journalChanged,
    false,
  );
  assert.equal(
    reduce(prepared.state, {
      type: "request-reconcile-plan",
      request: { action: "goals.pause", requestId: "p", expectedGoalId: entry.id },
    }).requestPlan?.type,
    "observe-pause",
  );
  assert.equal(
    reduce(prepared.state, {
      type: "pause-reconciled",
      request: { action: "goals.pause", requestId: "r", expectedGoalId: entry.id },
      entryId: entry.id,
    }).noop,
    false,
  );
  assert.equal(
    reduce(absent.state, {
      type: "pause-reconciled",
      request: { action: "goals.pause", requestId: "r", expectedGoalId: entry.id },
      entryId: entry.id,
    }).noop,
    true,
  );
});

test("observations reject forbidden child clear evidence", () => {
  const before = initialState();
  const result = step(before, {
    type: "observed",
    entry,
    observed: { status: "cleared" },
    registryRevision: 1,
    at: 1,
    normalization: { id: "event", now: 1 },
    pause: false,
  });
  assert.deepEqual(result, { ok: false, reason: "Child cannot clear parent goal history" });
});
