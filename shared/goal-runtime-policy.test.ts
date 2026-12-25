import assert from "node:assert/strict";
import { test } from "node:test";
import { step } from "./goal-lifecycle-machine.ts";
import type { ActiveGoal } from "../workflows/goal/persistence.ts";
import type { GoalStopRequest } from "../workflows/goal/runtime.ts";

const goal: ActiveGoal = {
  id: "goal",
  activationId: "activation",
  revision: 3,
  text: "objective",
  status: "active",
  startedAt: 1,
  updatedAt: 1,
  iteration: 0,
  tokensUsed: 0,
  timeUsedSeconds: 0,
  baselineTokens: 0,
  automaticModelTurns: 0,
  toolFreeRepeatCount: 0,
};

test("activation identity is exact and legacy identity falls back only to the goal ID", () => {
  for (const [left, right, expected] of [
    [undefined, goal, false],
    [goal, undefined, false],
    [goal, goal, true],
    [goal, { ...goal, id: "other" }, false],
    [goal, { ...goal, activationId: "other" }, false],
    [{ id: "legacy" }, { id: "legacy", activationId: "legacy" }, true],
  ] as const)
    assert.equal(step(undefined, { type: "same_activation", left, right }), expected);
});

test("workflow ownership requires active status, matching activation and a mutex lease", () => {
  for (const owner of [false, true])
    for (const status of ["active", "paused"] as const)
      for (const activationId of ["activation", "stale"])
        assert.equal(
          step(undefined, {
            type: "owns_workflow",
            goal: { ...goal, status, activationId },
            active: goal,
            owner,
          }),
          owner && status === "active" && activationId === "activation",
        );
});

test("usage distinguishes null and unknown runs and rejects old activations", () => {
  for (const runGoalId of [null, undefined, "goal", "other"])
    for (const runActivationId of [undefined, "activation", "old"])
      for (const goalId of [undefined, "goal", "other"])
        assert.equal(
          step(undefined, {
            type: "record_usage",
            runGoalId,
            runActivationId,
            goalId,
            active: goal,
          }),
          runGoalId !== null &&
            runActivationId !== "old" &&
            (goalId === undefined || runGoalId === undefined || runGoalId === goalId),
        );
});

test("ended runs and post-I/O activation gates reject stale authority", () => {
  for (const goalId of [null, undefined, "", "goal", "other"])
    for (const activationId of [undefined, "activation", "old"])
      for (const active of [undefined, goal]) {
        assert.equal(
          step(undefined, { type: "ended_run", goalId, activationId, active }),
          goalId !== null &&
            active !== undefined &&
            (!goalId || (goalId === goal.id && activationId === goal.activationId)),
        );
      }
  for (const owner of [false, true])
    for (const goalId of ["goal", "other"])
      for (const active of [undefined, goal, { ...goal, status: "paused" as const }])
        assert.equal(
          step(undefined, { type: "active_goal_id", goalId, active, owner }),
          owner && goalId === "goal" && active?.status === "active",
        );
});

test("replacement activation uses injected identity and time", () => {
  const next = step(undefined, { type: "next_instance", goal, activationId: "next", now: 50 });
  assert.deepEqual(next, { ...goal, activationId: "next", updatedAt: 50 });
  assert.equal(step(undefined, { type: "same_activation", left: next, right: goal }), false);
});

test("stale model observations fence identity but not revision or accounting", () => {
  const seen = { id: goal.id, activationId: goal.activationId!, revision: 3 };
  assert.equal(step(undefined, { type: "stale_revision", goal }), undefined);
  assert.equal(step(undefined, { type: "stale_revision", goal, seen }), undefined);
  for (const patch of [{ id: "other" }, { activationId: "next" }]) {
    assert.notEqual(
      step(undefined, { type: "stale_revision", goal: { ...goal, ...patch }, seen }),
      undefined,
    );
  }
  for (const patch of [{ tokensUsed: 100 }, { revision: 4 }])
    assert.equal(
      step(undefined, { type: "stale_revision", goal: { ...goal, ...patch }, seen }),
      undefined,
    );
});

test("control revision advances only for control changes and retains the greatest revision", () => {
  assert.deepEqual(step(undefined, { type: "persist_revision", goal, now: 50 }), {
    revision: 4,
  });
  assert.deepEqual(
    step(undefined, {
      type: "persist_revision",
      goal: { ...goal, tokensUsed: 10 },
      previous: goal,
      now: 50,
    }),
    { revision: 3 },
  );
  assert.equal(
    step(undefined, {
      type: "persist_revision",
      goal: { ...goal, text: "edited" },
      previous: goal,
      active: { ...goal, revision: 9 },
      now: 50,
    }).revision,
    10,
  );
  const tasks = [{ id: "task", text: "do work", status: "pending" as const }];
  assert.deepEqual(
    step(undefined, { type: "persist_revision", goal: { ...goal, tasks }, now: 50 }),
    { revision: 4, lastTaskUpdateAt: 50 },
  );
  assert.equal(
    step(undefined, {
      type: "persist_revision",
      goal: { ...goal, tasks },
      previous: { ...goal, tasks: [] },
      now: 50,
    }).lastTaskUpdateAt,
    50,
  );
});

test("archive selection and settings rollback retain existing admission", () => {
  assert.equal(step(undefined, { type: "archive", reason: "goal cleared" }), undefined);
  assert.equal(step(undefined, { type: "archive", goal, reason: "goal cleared" }), "cleared");
  assert.equal(step(undefined, { type: "archive", goal, reason: "other" }), undefined);
  assert.equal(
    step(undefined, { type: "archive", goal: { ...goal, status: "complete" }, reason: "other" }),
    "completed",
  );
  for (const acquired of [false, true])
    for (const status of ["active", "paused"] as const)
      assert.equal(
        step(undefined, { type: "rollback_settings", goal: { ...goal, status }, acquired }),
        status !== "active" || acquired,
      );
});

test("policy revision, terminal metadata and post-stop authority checks are fenced", () => {
  for (const candidate of [
    undefined,
    goal,
    { ...goal, id: "other" },
    { ...goal, status: "complete" as const },
  ])
    for (const revision of [3, 4]) {
      assert.equal(
        step(undefined, {
          type: "policy_revision",
          goal: candidate,
          goalId: "goal",
          revision,
          currentRevision: 3,
        }),
        candidate?.id === "goal" && candidate.status !== "complete" && revision === 3,
      );
    }
  for (const status of ["active", "paused", "complete"] as const) {
    const candidate = { ...goal, status };
    assert.equal(step(undefined, { type: "is_active", goal: candidate }), status === "active");
    assert.equal(
      step(undefined, {
        type: "retain_terminal_details",
        goal: candidate,
        terminalGoalId: goal.id,
      }),
      status !== "active",
    );
    assert.equal(
      step(undefined, { type: "same_stopped_state", goal: candidate, stopped: goal }),
      status === "active",
    );
  }
  assert.equal(
    step(undefined, { type: "retain_terminal_details", goal, terminalGoalId: "other" }),
    false,
  );
  assert.equal(step(undefined, { type: "same_stopped_state", stopped: goal }), false);
});

test("blocker admission rejects every invalid fact in the original order", () => {
  assert.notEqual(step(undefined, { type: "blocker_preflight", ownsRun: true }), undefined);
  assert.notEqual(step(undefined, { type: "blocker_preflight", goal, ownsRun: false }), undefined);
  assert.equal(step(undefined, { type: "blocker_preflight", goal, ownsRun: true }), undefined);
  const valid = {
    type: "blocker_admission" as const,
    goal,
    ownsWorkflow: true,
    reason: "blocked",
    evidence: "evidence",
    repeatedTurns: 3,
  };
  assert.equal(step(undefined, valid), undefined);
  assert.equal(
    step(undefined, { ...valid, reason: "x".repeat(1000), evidence: "x".repeat(4000) }),
    undefined,
  );
  for (const patch of [
    { staleReason: "stale" },
    { goal: { ...goal, status: "paused" as const } },
    { ownsWorkflow: false },
    { reason: "" },
    { reason: "x".repeat(1001) },
    { evidence: "" },
    { evidence: "x".repeat(4001) },
    { repeatedTurns: 3.5 },
    { repeatedTurns: 2 },
  ])
    assert.notEqual(step(undefined, { ...valid, ...patch }), undefined);
  assert.equal(step(undefined, { type: "replace_activation", previous: goal, goal }), false);
  assert.equal(step(undefined, { type: "replace_activation", previous: goal }), true);
  assert.equal(step(undefined, { type: "replace_activation", goal }), false);
  for (const goalId of [undefined, null, "other", goal.id])
    assert.equal(
      step(undefined, { type: "run_activation", goalId, active: goal }),
      goalId === goal.id ? goal.activationId : undefined,
    );
  assert.equal(
    step(undefined, { type: "run_activation", goalId: goal.id, active: { id: goal.id } }),
    goal.id,
  );
  assert.equal(step(undefined, { type: "stopped_status", status: "active" }), false);
  assert.equal(step(undefined, { type: "stopped_status", status: "complete" }), true);
  assert.equal(
    step(undefined, {
      type: "stop",
      goal,
      now: 50,
      request: {
        kind: "blocker_report",
        expectedGoalId: goal.id,
        reason: "reason",
      },
    })!.goal,
    goal,
  );
  assert.equal(
    step(undefined, {
      type: "stop",
      goal,
      now: 50,
      request: {
        kind: "safety_pause",
        expectedGoalId: goal.id,
        reason: "reason",
        cause: "continuation_limit",
        abortTurn: false,
      },
    })!.goal.safetyPauseCause,
    "continuation_limit",
  );
});

const stops: [GoalStopRequest, string, string[]][] = [
  [
    { kind: "explicit_pause", expectedGoalId: "goal" },
    "paused",
    ["usage", "cancel", "recovery", "budget", "block", "abort"],
  ],
  [
    { kind: "budget_limit", expectedGoalId: "goal", reason: "limit" },
    "budget_limited",
    ["cancel", "recovery", "budget", "block", "abort"],
  ],
  [
    { kind: "retry_exhausted", expectedGoalId: "goal", reason: "retry" },
    "blocked",
    ["recovery", "cancel", "budget", "block"],
  ],
  [
    {
      kind: "blocker_report",
      expectedGoalId: "goal",
      reason: "blocker",
      evidence: "evidence",
      repeatedTurns: 3,
    },
    "blocked",
    ["usage", "cancel", "budget", "recovery", "block"],
  ],
];
for (const abortTurn of [false, true]) {
  stops.push([
    {
      kind: "safety_pause",
      expectedGoalId: "goal",
      cause: "no_progress",
      abortTurn,
      reason: "safety",
    },
    "paused",
    ["cancel", "recovery", "budget", "block", ...(abortTurn ? ["guard", "abort"] : [])],
  ]);
  stops.push([
    { kind: "activation_rollback", expectedGoalId: "goal", restoreGoal: goal, abortTurn },
    "paused",
    [...(abortTurn ? ["abort"] : []), "block"],
  ]);
  for (const recordUsage of [false, true])
    stops.push([
      { kind: "tools_unavailable", expectedGoalId: "goal", abortTurn, recordUsage },
      "paused",
      [
        ...(recordUsage ? ["usage"] : []),
        "cancel",
        "recovery",
        "budget",
        ...(abortTurn ? ["block", "abort"] : ["unblock"]),
      ],
    ]);
}
for (const status of ["paused", "blocked", "usage_limited"] as const)
  stops.push([
    { kind: "agent_interruption", expectedGoalId: "goal", status, reason: "interrupted" },
    status,
    ["cancel", "budget", "block", "abort"],
  ]);
for (const [request, status, effects] of stops)
  test(`stop ${JSON.stringify(request)}`, () => {
    const plan = step(undefined, { type: "stop", goal, request, now: 50 })!;
    assert.equal(plan.status, status);
    assert.deepEqual(plan.effects, effects);
    assert.equal(plan.inactiveContract, request.kind !== "blocker_report");
    if (request.kind === "blocker_report")
      assert.deepEqual(plan.goal.lastBlocker, {
        at: 50,
        reason: "blocker",
        evidence: "evidence",
        repeatedTurns: 3,
      });
    if (request.kind === "safety_pause") assert.equal(plan.goal.safetyPauseCause, "no_progress");
    assert.equal(step(undefined, { type: "stop", request, now: 50 }), undefined);
    assert.equal(
      step(undefined, { type: "stop", goal: { ...goal, id: "other" }, request, now: 50 }),
      undefined,
    );
  });
