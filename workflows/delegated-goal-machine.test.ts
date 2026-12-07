import assert from "node:assert/strict";
import { test } from "node:test";
import { initialState, step, type State, type Event } from "./delegated-goal-machine.ts";
import type { DelegatedGoalEntry, DelegatedGoalRequest } from "./delegated-goals.ts";

const entry: DelegatedGoalEntry = {
  id: "goal",
  revision: 1,
  policyRevision: 2,
  text: "Goal",
  status: "paused",
  tasks: [],
  child: null,
  tokenBudget: null,
  tokensUsed: 0,
  automaticTurns: 0,
  noProgressTurns: 0,
  summary: null,
  waiting: null,
};
const request: DelegatedGoalRequest = {
  action: "goals.start",
  requestId: "request",
  expectedGoalId: "goal",
  expectedEntryRevision: 1,
};
const intent = {
  requestId: "request",
  action: "goals.start",
  entryId: "goal",
  expectedEntryRevision: 1,
};
function accepted(state: State, event: Event): State {
  const before = structuredClone(state);
  const result = step(state, event);
  assert.deepEqual(state, before);
  assert.equal(result.ok, true);
  if (!result.ok) throw new Error("Rejected");
  return result.state;
}
function rejected(state: State, event: Event) {
  const before = structuredClone(state);
  assert.equal(step(state, event).ok, false);
  assert.deepEqual(state, before);
}
test("request admission, exact replay, conflicts, session and bounded dedupe", () => {
  const event: Event = {
    type: "request",
    session: "s",
    expectedSession: "s",
    requestId: "r",
    fingerprint: "f",
  };
  const state = accepted(initialState(), event);
  assert.equal(step(state, event).ok, true);
  rejected(state, { ...event, fingerprint: "other" });
  rejected(state, { ...event, session: "old" });
  rejected(state, { ...event, requestId: "" });
  rejected(
    { ...state, requests: Object.fromEntries(Array.from({ length: 2048 }, (_, n) => [n, "f"])) },
    event,
  );
  accepted(initialState(), { ...event, requestId: "__proto__" });
});
test("durable intents, every effect outcome, restart and pause retry admission", () => {
  let state = accepted(initialState(), { type: "prepare", intent });
  accepted(state, { type: "prepare", intent });
  rejected(state, { type: "admit", request, retryablePause: false });
  for (const phase of ["in_flight", "committed", "retryable", "unresolved"] as const) {
    state = accepted(state, { type: "effect", entryId: "goal", phase });
    assert.equal(state.intents[0].phase, phase);
  }
  rejected(state, { type: "effect", entryId: "other", phase: "committed" });
  state = accepted(state, { type: "restore", intents: [{ ...intent, action: "goals.pause" }] });
  assert.equal(state.intents[0].phase, "unresolved");
  const pause = { ...request, action: "goals.pause" as const };
  rejected(state, { type: "admit", request: pause, retryablePause: false });
  accepted(state, { type: "admit", request: pause, retryablePause: true });
  rejected(state, { type: "admit", request, retryablePause: true });
  state = accepted(state, { type: "release", entryId: "goal" });
  accepted(state, { type: "admit", request, retryablePause: false });
});
test("pause receipts preserve independently stopped outcomes", () => {
  const state = initialState();
  rejected(state, { type: "pause", entry });
  const active = {
    ...entry,
    status: "active" as const,
    child: { taskId: "t", childId: "c", jobId: "j", attempt: 1 },
    waiting: "wake",
  };
  accepted(state, { type: "pause", entry: active });
  rejected(state, { type: "pause", entry: { ...active, child: null } });
  rejected(state, { type: "paused", entry: { ...active, status: "complete" } });
  for (const observedStatus of [
    undefined,
    "active",
    "paused",
    "blocked",
    "usage_limited",
    "budget_limited",
    "complete",
    "cleared",
  ] as const) {
    const result = step(state, { type: "paused", entry: active, observedStatus });
    assert.equal(result.ok, true);
    if (!result.ok) throw new Error("Rejected");
    assert.equal(
      result.entry?.status,
      !observedStatus || observedStatus === "active" ? "paused" : observedStatus,
    );
    assert.equal(result.entry?.waiting, observedStatus === "complete" ? null : "wake");
    assert.equal(active.waiting, "wake");
  }
});
test("revision authority and launch guards", () => {
  const state = initialState();
  accepted(state, { type: "revision", request, entry });
  rejected(state, { type: "revision", request, entry: undefined });
  rejected(state, { type: "revision", request, entry: { ...entry, revision: 2 } });
  const limits = { ...request, action: "goals.limits" as const, expectedPolicyRevision: 2 };
  accepted(state, { type: "revision", request: limits, entry });
  rejected(state, { type: "revision", request: { ...limits, expectedPolicyRevision: 3 }, entry });
  accepted(state, { type: "launch", action: "goals.start", entry });
  rejected(state, { type: "launch", action: "goals.start", entry: { ...entry, status: "active" } });
  rejected(state, {
    type: "launch",
    action: "goals.start",
    entry: { ...entry, tokenBudget: 1, tokensUsed: 1 },
  });
  rejected(state, { type: "launch", action: "goals.resume", entry });
  const linked = { ...entry, child: { taskId: "t", childId: "c", jobId: "j", attempt: 1 } };
  accepted(state, { type: "launch", action: "goals.resume", entry: linked });
  const launch = {
    type: "launched" as const,
    action: "goals.resume" as const,
    entry: linked,
    child: linked.child,
  };
  accepted(state, launch);
  rejected(state, { ...launch, entry: { ...linked, status: "complete" } });
  rejected(state, {
    type: "launch",
    action: "goals.resume",
    entry: { ...linked, status: "cleared" },
  });
  accepted(state, { ...launch, action: "goals.start", entry });
  accepted(state, { ...launch, child: { ...linked.child, attempt: 2, childId: "new" } });
  rejected(state, { ...launch, child: { ...linked.child, taskId: "other" } });
  rejected(state, { ...launch, child: { ...linked.child, childId: "other" } });
  rejected(state, { ...launch, child: { ...linked.child, jobId: "other" } });
  rejected(state, { ...launch, child: { ...linked.child, attempt: 0 } });
  rejected(state, {
    type: "launch",
    action: "goals.resume",
    entry: { ...linked, status: "active" },
  });
  rejected(state, {
    type: "launch",
    action: "goals.resume",
    entry: { ...linked, tokenBudget: 1, tokensUsed: 1 },
  });
});
