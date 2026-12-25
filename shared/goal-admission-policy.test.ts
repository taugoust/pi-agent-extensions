import assert from "node:assert/strict";
import { test } from "node:test";
import {
  checkpointGoalTimePolicy,
  createGoalRecordPolicy,
  nextGoalMutationRevision,
  transitionGoalRecordPolicy,
  updateGoalAccountingPolicy,
} from "./goal-admission-policy.ts";
import type { GoalAdmissionEvent } from "./goal-admission-policy.ts";
import type { GoalStatus } from "./goal-model.ts";
import { step } from "./goal-lifecycle-machine.ts";

function admission(event: GoalAdmissionEvent) {
  return step(undefined, { type: "admission", event });
}

const commandBase = {
  type: "command.start" as const,
  objective: "ship feature",
  confirmation: "not-needed" as const,
  requestCurrent: true,
  activationCurrent: true,
  workflowAvailable: true,
  toolsAvailable: true,
};

test("workflow acquisition admits only an observed lease", () => {
  for (const available of [false, true])
    assert.deepEqual(
      admission({
        type: "command.prerequisite",
        stage: "workflow",
        available,
      }),
      available ? { accepted: true } : { accepted: false, reason: "workflow-busy" },
    );
});

test("confirmation admission preserves accept and decline", () => {
  assert.deepEqual(admission({ type: "command.confirmation", confirmed: true }), {
    accepted: true,
  });
  assert.deepEqual(admission({ type: "command.confirmation", confirmed: false }), {
    accepted: false,
    reason: "confirmation-declined",
  });
});

test("command objective and request queries reject raw facts", () => {
  assert.deepEqual(admission({ type: "command.objective", objective: "valid objective" }), {
    accepted: true,
  });
  assert.deepEqual(admission({ type: "command.objective", objective: " " }), {
    accepted: false,
    reason: "objective-invalid",
    detail: "Usage: /goal <goal_to_complete>",
  });
  assert.deepEqual(admission({ type: "command.request", current: true }), { accepted: true });
  assert.deepEqual(admission({ type: "command.request", current: false }), {
    accepted: false,
    reason: "request-stale",
  });
});

test("start planning derives existing-goal confirmation from status", () => {
  assert.deepEqual(admission({ type: "command.start-plan" }), {
    accepted: true,
    existingGoal: false,
    confirmationNeeded: false,
  });
  assert.deepEqual(admission({ type: "command.start-plan", existingStatus: "complete" }), {
    accepted: true,
    existingGoal: false,
    confirmationNeeded: false,
  });
  assert.deepEqual(admission({ type: "command.start-plan", existingStatus: "paused" }), {
    accepted: true,
    existingGoal: true,
    confirmationNeeded: true,
  });
});

test("command prerequisite policy uses the observed tool availability", () => {
  assert.deepEqual(
    admission({
      type: "command.prerequisite",
      stage: "tools",
      available: true,
    }),
    { accepted: true },
  );
  assert.deepEqual(
    admission({
      type: "command.prerequisite",
      stage: "tools",
      available: false,
    }),
    { accepted: false, reason: "tools-unavailable" },
  );
});

test("command status plans distinguish active from stale-call-blocking states", () => {
  const statuses: GoalStatus[] = [
    "active",
    "paused",
    "blocked",
    "usage_limited",
    "budget_limited",
    "complete",
    "cleared",
  ];
  for (const status of statuses) {
    const plan = admission({ type: "command.status", status });
    assert.deepEqual(plan, {
      accepted: true,
      isActive: status === "active",
      blocksStaleCalls: ["paused", "blocked", "usage_limited", "budget_limited"].includes(status),
    });
  }
});

test("pause and clear commands use lifecycle facts", () => {
  assert.deepEqual(admission({ type: "command.pause" }), {
    accepted: false,
    reason: "no-current-goal",
  });
  assert.deepEqual(admission({ type: "command.pause", status: "paused" }), {
    accepted: false,
    reason: "goal-not-active",
  });
  assert.deepEqual(admission({ type: "command.pause", status: "active" }), {
    accepted: true,
    action: "pause",
  });
  assert.deepEqual(admission({ type: "command.clear", legacyQueue: false }), {
    accepted: true,
    action: "clear-none",
  });
  assert.deepEqual(admission({ type: "command.clear", legacyQueue: true }), {
    accepted: true,
    action: "clear-legacy",
  });
  assert.deepEqual(admission({ type: "command.clear", status: "complete", legacyQueue: false }), {
    accepted: true,
    action: "clear-active",
  });
});

test("start rollback plan fences identity and selects restore or legacy effects", () => {
  const started = { id: "goal", activationId: "new" };
  assert.deepEqual(
    admission({
      type: "command.start-rollback",
      current: { id: "other" },
      started,
      sent: false,
      existingWaiting: false,
      legacyQueue: false,
    }),
    { accepted: true, action: "rollback-none", shouldRollback: false },
  );
  for (const [status, waiting, action] of [
    ["active", true, "restore-waiting"],
    ["active", false, "restore-active"],
    ["paused", false, "restore-stopped"],
  ] as const) {
    assert.deepEqual(
      admission({
        type: "command.start-rollback",
        current: started,
        started,
        sent: false,
        currentStatus: "active",
        existingStatus: status,
        existingWaiting: waiting,
        legacyQueue: false,
      }),
      { accepted: true, action, shouldRollback: true },
    );
  }
  assert.deepEqual(
    admission({
      type: "command.start-rollback",
      current: started,
      started,
      sent: false,
      existingWaiting: false,
      legacyQueue: true,
    }),
    { accepted: true, action: "restore-legacy", shouldRollback: true },
  );
  assert.deepEqual(
    admission({
      type: "command.start-rollback",
      current: started,
      started,
      sent: false,
      existingWaiting: false,
      legacyQueue: false,
    }),
    { accepted: true, action: "clear-created", shouldRollback: true },
  );
  assert.deepEqual(
    admission({
      type: "command.start-rollback",
      current: started,
      started,
      sent: true,
      currentStatus: "active",
      existingWaiting: false,
      legacyQueue: true,
    }),
    {
      accepted: true,
      action: "rollback-none",
      shouldRollback: false,
      clearLegacyQueue: true,
    },
  );
});

test("mutation busy and checklist replacement admission use raw identity and status", () => {
  assert.deepEqual(admission({ type: "mutation.busy", busy: false }), { accepted: true });
  assert.deepEqual(admission({ type: "mutation.busy", busy: true }), {
    accepted: false,
    reason: "workflow-busy",
  });
  assert.deepEqual(
    admission({
      type: "mutation.replace-tasks",
      currentGoalId: "g",
      requestedGoalId: "g",
      currentStatus: "paused",
    }),
    { accepted: true },
  );
  assert.deepEqual(
    admission({
      type: "mutation.replace-tasks",
      currentGoalId: "g",
      requestedGoalId: "other",
      currentStatus: "paused",
    }),
    { accepted: false, reason: "goal-changed" },
  );
  assert.deepEqual(
    admission({
      type: "mutation.replace-tasks",
      currentGoalId: "g",
      requestedGoalId: "g",
      currentStatus: "complete",
    }),
    { accepted: false, reason: "goal-changed" },
  );
});

test("mutation identity and post-create effects use exact facts", () => {
  assert.deepEqual(
    admission({
      type: "mutation.request-owner",
      requestSession: "same",
      activeSession: "same",
    }),
    { accepted: true },
  );
  assert.deepEqual(
    admission({
      type: "mutation.request-owner",
      requestSession: "worker",
      activeSession: "parent",
    }),
    { accepted: false, reason: "request-session-mismatch" },
  );
  assert.deepEqual(admission({ type: "mutation.create-effects", status: "active" }), {
    accepted: true,
    startAgentRun: true,
  });
  assert.deepEqual(admission({ type: "mutation.create-effects", status: "paused" }), {
    accepted: true,
    startAgentRun: false,
  });
});

test("start admission validates raw objective and request facts", () => {
  assert.deepEqual(admission({ ...commandBase, requestCurrent: false }), {
    accepted: false,
    reason: "request-stale",
  });
  assert.deepEqual(admission({ ...commandBase, objective: "  " }), {
    accepted: false,
    reason: "objective-invalid",
    detail: "Usage: /goal <goal_to_complete>",
  });
  assert.equal(
    admission({ ...commandBase, existingStatus: "paused", confirmation: "accepted" }).accepted,
    true,
  );
});

test("start admission applies replacement and ownership gates", () => {
  const existing = { ...commandBase, existingStatus: "active" as const };
  assert.equal(admission({ ...existing, confirmation: "declined" }).accepted, false);
  assert.deepEqual(admission({ ...existing, confirmation: "accepted", activationCurrent: false }), {
    accepted: false,
    reason: "goal-changed",
  });
  assert.deepEqual(admission({ ...commandBase, workflowAvailable: false }), {
    accepted: false,
    reason: "workflow-busy",
  });
  assert.deepEqual(admission({ ...commandBase, toolsAvailable: false }), {
    accepted: false,
    reason: "tools-unavailable",
  });
});

test("resume admission preserves waiting and budget behavior", () => {
  assert.deepEqual(
    admission({
      type: "command.resume",
      status: "active",
      waiting: true,
      tokensUsed: 20,
      tokenBudget: 10,
      workflowAvailable: false,
      toolsAvailable: false,
    }),
    { accepted: true, action: "resume-waiting" },
  );
  const statuses: GoalStatus[] = ["paused", "blocked", "usage_limited", "budget_limited"];
  for (const status of statuses) {
    assert.deepEqual(
      admission({
        type: "command.resume",
        status,
        waiting: false,
        tokensUsed: 2,
        tokenBudget: 10,
        workflowAvailable: true,
        toolsAvailable: true,
      }),
      { accepted: true, action: "resume-stopped" },
    );
  }
  assert.deepEqual(
    admission({
      type: "command.resume",
      status: "budget_limited",
      waiting: false,
      tokensUsed: 10,
      tokenBudget: 10,
      workflowAvailable: true,
      toolsAvailable: true,
    }),
    { accepted: false, reason: "token-budget-reached" },
  );
  assert.deepEqual(
    admission({
      type: "command.resume",
      status: "complete",
      waiting: false,
      tokensUsed: 0,
      workflowAvailable: true,
      toolsAvailable: true,
    }),
    { accepted: false, reason: "goal-not-resumable" },
  );
});

test("edit admission preserves edited statuses and validates budget", () => {
  const statuses: GoalStatus[] = ["paused", "blocked", "usage_limited", "budget_limited", "active"];
  for (const currentStatus of statuses) {
    const requiresWorkflow = !["paused", "blocked", "usage_limited"].includes(currentStatus);
    const edited = admission({
      type: "command.edit",
      objective: "new",
      currentGoalExists: true,
      currentStatus,
      tokensUsed: 4,
      workflowAvailable: requiresWorkflow,
      toolsAvailable: true,
    });
    assert.equal(edited.accepted, true);
    if (edited.accepted) {
      assert.equal(
        edited.status,
        ["paused", "blocked", "usage_limited"].includes(currentStatus) ? currentStatus : "active",
      );
    }
  }
  assert.deepEqual(
    admission({
      type: "command.edit",
      objective: "new",
      currentGoalExists: true,
      currentStatus: "budget_limited",
      effectiveTokenBudget: 4,
      tokensUsed: 4,
      workflowAvailable: true,
      toolsAvailable: true,
    }),
    { accepted: false, reason: "budget-still-reached" },
  );
  assert.deepEqual(
    admission({
      type: "command.edit",
      objective: "x".repeat(4001),
      currentGoalExists: true,
      currentStatus: "paused",
      tokensUsed: 0,
      workflowAvailable: true,
      toolsAvailable: true,
    }).accepted,
    false,
  );
});

test("mutation create plan selects status and stages model and pending checks", () => {
  assert.deepEqual(admission({ type: "mutation.create-status" }), {
    accepted: true,
    status: "active",
    needsModel: true,
    needsPendingProbe: true,
    needsTools: true,
  });
  assert.deepEqual(admission({ type: "mutation.create-status", start: false }), {
    accepted: true,
    status: "paused",
    needsModel: false,
    needsPendingProbe: false,
    needsTools: false,
  });
  for (const stage of ["model", "pending", "tools"] as const) {
    assert.deepEqual(admission({ type: "mutation.create-prerequisite", stage, available: true }), {
      accepted: true,
    });
    assert.deepEqual(admission({ type: "mutation.create-prerequisite", stage, available: false }), {
      accepted: false,
      reason:
        stage === "model"
          ? "model-required"
          : stage === "pending"
            ? "pending-messages"
            : "tools-unavailable",
    });
  }
  assert.deepEqual(
    admission({
      type: "mutation.create-admission",
      child: true,
      automaticRun: false,
      existingGoal: false,
      legacyQueue: false,
    }),
    { accepted: false, reason: "child-create-forbidden" },
  );
});

test("mutation budget admission validates action and integer bounds", () => {
  for (const budget of [1, 1_000_000]) {
    assert.deepEqual(
      admission({
        type: "mutation.budget",
        action: "create",
        budgetProvided: true,
        budget,
      }),
      { accepted: true },
    );
  }
  for (const budget of [0, -1, 1.5, 1_000_001, Number.NaN]) {
    assert.deepEqual(
      admission({
        type: "mutation.budget",
        action: "create",
        budgetProvided: true,
        budget,
      }),
      { accepted: false, reason: "invalid-initial-token-budget" },
    );
  }
  assert.deepEqual(
    admission({
      type: "mutation.budget",
      action: "update",
      budgetProvided: true,
      budget: 10,
    }),
    { accepted: false, reason: "invalid-initial-token-budget" },
  );
  assert.deepEqual(
    admission({
      type: "mutation.budget",
      action: "update",
      budgetProvided: false,
    }),
    { accepted: true },
  );
});

test("create mutation admission enforces ownership, run, state and active prerequisites", () => {
  const base = {
    type: "mutation.create" as const,
    child: false,
    automaticRun: false,
    existingGoal: false,
    legacyQueue: false,
    status: "active" as const,
    modelAvailable: true,
    pendingMessages: false,
    toolsAvailable: true,
    workflowAvailable: true,
  };
  assert.equal(admission(base).accepted, true);
  for (const [field, reason] of [
    ["child", "child-create-forbidden"],
    ["automaticRun", "automatic-create-forbidden"],
    ["existingGoal", "goal-already-exists"],
    ["legacyQueue", "goal-already-exists"],
  ] as const) {
    assert.deepEqual(admission({ ...base, [field]: true }), { accepted: false, reason });
  }
  assert.deepEqual(admission({ ...base, modelAvailable: false }), {
    accepted: false,
    reason: "model-required",
  });
  assert.deepEqual(admission({ ...base, pendingMessages: true }), {
    accepted: false,
    reason: "pending-messages",
  });
  assert.equal(
    admission({ ...base, status: "paused", modelAvailable: false, toolsAvailable: false }).accepted,
    true,
  );
  assert.deepEqual(admission({ ...base, workflowAvailable: false }), {
    accepted: false,
    reason: "workflow-busy",
  });
});

test("mutation updates use status, stale evidence and child scope", () => {
  const base = {
    type: "mutation.update" as const,
    currentGoalExists: true,
    currentStatus: "active" as const,
    child: false,
    removeTaskIds: [] as string[],
  };
  assert.equal(admission(base).accepted, true);
  assert.deepEqual(admission({ ...base, currentStatus: "complete" }), {
    accepted: false,
    reason: "no-current-goal",
  });
  const stale = admission({
    ...base,
    goal: {
      id: "goal",
      activationId: "activation",
      revision: 3,
      text: "objective",
      status: "active",
    },
    seen: { id: "goal", activationId: "earlier-activation", revision: 3 },
  });
  assert.equal(stale.accepted, false);
  if (!stale.accepted) {
    assert.equal(stale.reason, "stale-goal");
    assert.equal(typeof stale.detail, "string");
  }
  assert.deepEqual(admission({ ...base, child: true, removeTaskIds: ["task"] }), {
    accepted: false,
    reason: "child-removal-forbidden",
  });
});

test("mutation revision plan separates stored base from committed receipt revision", () => {
  assert.deepEqual(
    step(undefined, {
      type: "mutation_revision_plan",
      currentRevision: undefined,
      previousRevision: undefined,
    }),
    { baseRevision: 0, revision: 1 },
  );
  assert.deepEqual(
    step(undefined, {
      type: "mutation_revision_plan",
      currentRevision: 3,
      previousRevision: 5,
    }),
    { baseRevision: 5, revision: 6 },
  );
  assert.deepEqual(
    step(undefined, {
      type: "mutation_revision_plan",
      currentRevision: 8,
      previousRevision: 2,
    }),
    { baseRevision: 8, revision: 9 },
  );
  assert.equal(nextGoalMutationRevision(3, 5), 6);
});

test("record creation uses supplied identity and timestamp", () => {
  const goal = createGoalRecordPolicy({
    id: "goal",
    activationId: "activation",
    text: "objective",
    now: 123,
    baselineTokens: 50,
    tokenBudget: 100,
    status: "active",
  });
  assert.equal(goal.id, "goal");
  assert.equal(goal.activationId, "activation");
  assert.equal(goal.startedAt, 123);
  assert.equal(goal.updatedAt, 123);
  assert.equal(goal.activeStartedAt, 123);
  assert.equal(goal.baselineTokens, 50);
  assert.equal(goal.tokenBudgetExplicit, true);
  assert.equal(goal.revision, 0);
  assert.deepEqual(goal.tasks, []);
});

test("accounting checkpoints use supplied token total and clock facts", () => {
  const base = {
    status: "active",
    baselineTokens: 10,
    tokensUsed: 2,
    timeUsedSeconds: 4,
    activeStartedAt: 1_000,
    updatedAt: 1_000,
  };
  assert.deepEqual(checkpointGoalTimePolicy(base, 4_000, false), {
    ...base,
    timeUsedSeconds: 7,
    activeStartedAt: undefined,
  });
  assert.deepEqual(updateGoalAccountingPolicy(base, 25, 4_000), {
    ...base,
    baselineTokens: 10,
    tokensUsed: 15,
    updatedAt: 4_000,
    timeUsedSeconds: 7,
    activeStartedAt: 4_000,
  });
  assert.equal(
    updateGoalAccountingPolicy({ ...base, baselineTokens: -1 }, 0, 3_000).baselineTokens,
    0,
  );
});

test("transition_record admission covers every status pair", () => {
  const statuses: GoalStatus[] = [
    "active",
    "paused",
    "blocked",
    "usage_limited",
    "budget_limited",
    "complete",
    "cleared",
  ];
  for (const from of statuses) {
    for (const to of statuses) {
      const goal = {
        id: "goal",
        text: "objective",
        status: from,
        startedAt: 1,
        updatedAt: 1,
        iteration: 0,
        tokensUsed: 0,
        baselineTokens: 0,
        timeUsedSeconds: 0,
        automaticModelTurns: 0,
        toolFreeRepeatCount: 0,
      };
      const terminal = from === "complete" || from === "cleared";
      const result = step(goal, { type: "transition_record", status: to, now: 10 });
      assert.equal(result.accepted, !(terminal && to !== from), `${from} to ${to}`);
      if (!result.accepted) assert.equal(result.reason, "terminal");
    }
  }
});

test("transition_record applies budget boundary and preserves or clears waiting correctly", () => {
  const base = {
    id: "goal",
    text: "objective",
    startedAt: 1,
    updatedAt: 1,
    iteration: 0,
    baselineTokens: 0,
    timeUsedSeconds: 0,
    automaticModelTurns: 0,
    toolFreeRepeatCount: 0,
  };
  for (const tokensUsed of [9, 10, 11]) {
    const result = step(
      { ...base, status: "paused" as const, tokensUsed, tokenBudget: 10 },
      { type: "transition_record", status: "active", now: 2_000 },
    );
    assert.equal(result.accepted, true);
    if (result.accepted)
      assert.equal(result.goal.status, tokensUsed >= 10 ? "budget_limited" : "active");
  }
  const waiting = {
    ...base,
    status: "active" as const,
    tokensUsed: 0,
    activeStartedAt: 1_000,
    waiting: { reason: "CI", resumeAt: 5_000 },
  };
  const active = step(waiting, { type: "transition_record", status: "active", now: 3_000 });
  assert.equal(active.accepted, true);
  if (active.accepted) {
    assert.deepEqual(active.goal.waiting, waiting.waiting);
    assert.equal(active.goal.activeStartedAt, undefined);
  }
  const paused = step(waiting, { type: "transition_record", status: "paused", now: 3_000 });
  assert.equal(paused.accepted, true);
  if (paused.accepted) {
    assert.equal(paused.goal.waiting, undefined);
    assert.equal(paused.goal.activeStartedAt, undefined);
  }
});

test("transition record updates status, waiting and accounting as pure data", () => {
  const waiting = {
    status: "active" as const,
    baselineTokens: 0,
    tokensUsed: 0,
    timeUsedSeconds: 2,
    activeStartedAt: 1_000,
    updatedAt: 1_000,
    waiting: { reason: "CI" },
  };
  assert.deepEqual(transitionGoalRecordPolicy(waiting, "paused", 3_000), {
    ...waiting,
    status: "paused",
    updatedAt: 3_000,
    timeUsedSeconds: 4,
    activeStartedAt: undefined,
    waiting: undefined,
  });
});
