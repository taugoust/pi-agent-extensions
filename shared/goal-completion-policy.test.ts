import { test } from "node:test";
import assert from "node:assert/strict";
import { step as lifecycleStep } from "./goal-lifecycle-machine.ts";
import type { CompletionQueryEvent, CompletionQueryResultFor } from "./goal-completion-policy.ts";

function query<E extends CompletionQueryEvent>(event: E): CompletionQueryResultFor<E> {
  return lifecycleStep(undefined, {
    type: "completion_query",
    event,
  }) as CompletionQueryResultFor<E>;
}

for (const stage of ["goal", "workflow", "run", "stale", "status"] as const) {
  test(`admission query evaluates ${stage} evidence`, () => {
    const result =
      stage === "goal"
        ? query({ type: "admission", stage, hasGoal: false })
        : stage === "workflow"
          ? query({ type: "admission", stage, status: "active", ownsWorkflow: false })
          : stage === "run"
            ? query({ type: "admission", stage, ownsRun: false, budgetWrapUp: false })
            : stage === "stale"
              ? query({ type: "admission", stage, staleReason: "the goal changed" })
              : query({ type: "admission", stage, status: "paused", budgetWrapUp: false });
    assert.ok(result.rejection);
  });
}

test("admission queries preserve allowed cases", () => {
  assert.equal(query({ type: "admission", stage: "goal", hasGoal: true }).rejection, undefined);
  assert.equal(
    query({ type: "admission", stage: "workflow", status: "paused", ownsWorkflow: false })
      .rejection,
    undefined,
  );
  assert.equal(
    query({ type: "admission", stage: "run", ownsRun: false, budgetWrapUp: true }).rejection,
    undefined,
  );
  assert.equal(query({ type: "admission", stage: "stale" }).rejection, undefined);
  assert.equal(
    query({ type: "admission", stage: "status", status: "active", budgetWrapUp: false }).rejection,
    undefined,
  );
});

test("summary query applies length and contradiction policy", () => {
  assert.equal(query({ type: "summary", summary: "" }).rejection, "summary is empty");
  assert.equal(
    query({ type: "summary", summary: "x".repeat(4_001) }).rejection,
    "summary is too long",
  );
  const contradiction = query({ type: "summary", summary: "The task is not complete yet" });
  assert.equal(contradiction.rejection, "summary says the goal is not complete");
  assert.equal(contradiction.contradictory, true);
  assert.equal(query({ type: "summary", summary: "Could not complete" }).rejection, undefined);
  const contradictionOnly = query({ type: "summary", summary: "Done", mode: "contradiction" });
  assert.equal(contradictionOnly.type, "summary_result");
  if (contradictionOnly.type === "summary_result")
    assert.equal(contradictionOnly.contradictory, false);
});

test("completion effects skip usage checkpoint only for paused goals", () => {
  assert.equal(query({ type: "completion_effects", status: "active" }).recordUsage, true);
  assert.equal(query({ type: "completion_effects", status: "paused" }).recordUsage, false);
  assert.equal(query({ type: "completion_effects", status: "blocked" }).recordUsage, true);
});

test("worker gate mode queries coordinator scope from the observed environment value", () => {
  assert.equal(query({ type: "worker_gate_mode", dedicatedGoalChild: "1" }).inspectWorkers, true);
  assert.equal(
    query({ type: "worker_gate_mode", dedicatedGoalChild: undefined }).inspectWorkers,
    false,
  );
  assert.equal(
    query({ type: "worker_gate_mode", dedicatedGoalChild: "true" }).inspectWorkers,
    false,
  );
});

test("completion state query compares exact activation, revision, and status", () => {
  const expected = { id: "goal", activationId: "activation", revision: 3, status: "active" };
  assert.equal(
    query({ type: "same_goal_completion_state", expected, current: { ...expected } }).matches,
    true,
  );
  for (const current of [
    { ...expected, id: "other" },
    { ...expected, activationId: "other" },
    { ...expected, revision: 4 },
    { ...expected, status: "paused" },
    undefined,
  ]) {
    assert.equal(query({ type: "same_goal_completion_state", expected, current }).matches, false);
  }
});

test("worker controller query checks protocol, session, and method", () => {
  const sessionId = "session";
  assert.ok(query({ type: "worker_controller", sessionId, controller: undefined }).rejection);
  assert.ok(
    query({
      type: "worker_controller",
      sessionId,
      controller: { protocol: 1, sessionId: "other", goalCompletionWorkers() {} },
    }).rejection,
  );
  assert.ok(
    query({ type: "worker_controller", sessionId, controller: { protocol: 1, sessionId } })
      .rejection,
  );
  assert.equal(
    query({
      type: "worker_controller",
      sessionId,
      controller: { protocol: 1, sessionId, goalCompletionWorkers() {} },
    }).rejection,
    undefined,
  );
});

test("worker inventory query validates shape and selects unreaped records", () => {
  assert.ok(query({ type: "worker_inventory", inventory: { groups: [] } }).rejection);
  const inventory = {
    groups: [
      {
        job_id: "g",
        children: [
          { child_id: "live", reaped: false },
          { child_id: "done", reaped: true },
        ],
      },
    ],
    descendants: [{ job_id: "d", children: [{ child_id: "child", reaped: false }] }],
    foregroundTasks: [{ groupId: "f", childId: "task", status: "running" }],
    background: [{ id: "job" }],
  };
  const result = query({ type: "worker_inventory", inventory });
  assert.deepEqual(result.workerIds, ["g/live", "d/child", "f/task", "job"]);
  assert.equal(
    result.rejection,
    "Goal completion rejected: reap delegated workers first: g/live, d/child, f/task, job.",
  );
  assert.equal(
    query({
      type: "worker_inventory",
      inventory: { groups: [], descendants: [], foregroundTasks: [], background: [] },
    }).rejection,
    undefined,
  );
});

test("worker inventory errors preserve their message", () => {
  assert.equal(
    query({ type: "worker_inventory_error", error: new Error("offline") }).rejection,
    "Goal completion rejected: delegated workers could not be inspected (Error: offline).",
  );
});

test("PR gate query distinguishes closed, waiting, and green checks", () => {
  assert.equal(
    query({
      type: "pr_gate",
      observations: [{ url: "https://forge/repo/pull/1", verdict: "closed", state: "closed" }],
    }).rejection,
    "https://forge/repo/pull/1 closed without merging. Report the goal blocked with goal_blocked",
  );
  assert.equal(
    query({
      type: "pr_gate",
      observations: [
        {
          title: "feature",
          url: "https://forge/repo/pull/1",
          verdict: "pending",
          state: "open",
          ci: "unknown",
        },
      ],
    }).rejection,
    'these PRs are not merged with green CI yet: "feature" https://forge/repo/pull/1: open, CI ' +
      "unknown. Wait for them with goal_wait",
  );
  assert.equal(
    query({
      type: "pr_gate",
      observations: [
        { url: "https://forge/repo/pull/1", verdict: "ok", state: "merged", ci: "green" },
      ],
    }).rejection,
    undefined,
  );
});
