import assert from "node:assert/strict";
import { test } from "node:test";
import { step, type State } from "./goal-run-machine.ts";

function goal(overrides = {}) {
  return {
    id: "goal",
    activationId: "activation",
    text: "Goal",
    status: "active",
    startedAt: 0,
    updatedAt: 0,
    iteration: 0,
    tokensUsed: 0,
    timeUsedSeconds: 0,
    baselineTokens: 0,
    automaticModelTurns: 0,
    toolFreeRepeatCount: 0,
    ...overrides,
  } as State["activeGoal"];
}
function state(overrides: Partial<State> = {}): State {
  return { activeGoal: goal(), agentRunToolAttempted: false, ...overrides };
}

test("begin, recovery begin, manual reclassification, tool attempt, finish and clear", () => {
  const initial = state();
  const manual = step(initial, { type: "begin", goalId: "goal", origin: "automatic" });
  assert.equal(manual.accepted && manual.state.agentRunActivationId, "activation");
  assert.equal(step(manual.state, { type: "automatic_for_goal", goalId: "goal" }).value, true);
  assert.equal(step(manual.state, { type: "automatic_for_goal", goalId: "foreign" }).value, false);
  const reclassified = step(manual.state, { type: "manual" });
  assert.equal(reclassified.state.agentRunOrigin, "manual");
  const attempted = step(reclassified.state, { type: "tool_attempted" });
  assert.equal(attempted.state.agentRunToolAttempted, true);
  const finished = step(attempted.state, { type: "finish" });
  assert.deepEqual(finished.value, {
    goalId: "goal",
    activationId: "activation",
    origin: "manual",
    toolAttempted: true,
  });
  assert.equal(finished.state.agentRunGoalId, undefined);
  assert.equal(step(finished.state, { type: "clear_run" }).state.agentRunToolAttempted, false);
  assert.equal(step(initial, { type: "tool_attempted" }).state.agentRunToolAttempted, false);

  const recoveryState = state({
    goalRecovery: {
      goalId: "goal",
      activationId: "activation",
      kind: "provider_retry",
      automaticOwner: true,
    },
  });
  const recovered = step(recoveryState, { type: "begin_recovery" });
  assert.equal(recovered.accepted, true);
  assert.equal(recovered.state.agentRunOrigin, "automatic");
  const pausedRecovery = step(
    { ...recoveryState, activeGoal: goal({ status: "paused" }) },
    { type: "begin_recovery" },
  );
  assert.equal(
    pausedRecovery.accepted,
    true,
    "legacy recovery classification accepts any retained Goal status",
  );
  const manualRecovery = step(
    { ...recoveryState, goalRecovery: { ...recoveryState.goalRecovery!, automaticOwner: false } },
    { type: "begin_recovery" },
  );
  assert.equal(manualRecovery.state.agentRunOrigin, "manual");
});

test("agent run recovery rejects an existing run, missing goal, and stale recovery", () => {
  const base = state({
    goalRecovery: {
      goalId: "goal",
      activationId: "activation",
      kind: "compaction_retry",
      automaticOwner: false,
    },
  });
  assert.equal(
    step({ ...base, agentRunGoalId: null }, { type: "begin_recovery" }).reason,
    "recovery_not_current",
  );
  assert.equal(
    step({ ...base, activeGoal: undefined }, { type: "begin_recovery" }).reason,
    "no_active_goal",
  );
  assert.equal(
    step(
      { ...base, goalRecovery: { ...base.goalRecovery!, activationId: "stale" } },
      { type: "begin_recovery" },
    ).reason,
    "recovery_not_for_goal",
  );
  assert.equal(
    step(
      { ...base, goalRecovery: { ...base.goalRecovery!, goalId: "foreign" } },
      { type: "begin_recovery" },
    ).reason,
    "recovery_not_for_goal",
  );
  assert.equal(
    step({ ...base, goalRecovery: undefined }, { type: "begin_recovery" }).reason,
    "recovery_not_for_goal",
  );
});

test("recovery assignment, clearing, and compaction retry recognition", () => {
  const assigned = step(state(), {
    type: "assign_recovery",
    kind: "compaction_retry",
    automaticOwner: true,
    errorMessage: "overflow",
  });
  assert.equal(assigned.state.goalRecovery?.activationId, "activation");
  assert.equal(assigned.state.goalRecovery?.automaticOwner, true);
  assert.equal(step(assigned.state, { type: "is_compaction_retry", goalId: "goal" }).value, true);
  assert.equal(
    step(assigned.state, { type: "is_compaction_retry", goalId: "goal", reason: "other" }).value,
    false,
  );
  assert.equal(
    step(state(), { type: "is_compaction_retry", goalId: "foreign", willRetry: true }).value,
    true,
  );
  assert.equal(
    step(assigned.state, { type: "clear_recovery_for_goal", goalId: "foreign" }).state.goalRecovery
      ?.goalId,
    "goal",
  );
  assert.equal(
    step(assigned.state, { type: "clear_recovery_for_goal", goalId: "goal" }).state.goalRecovery,
    undefined,
  );
  assert.equal(step(assigned.state, { type: "clear_recovery" }).state.goalRecovery, undefined);
  assert.equal(
    step(assigned.state, { type: "clear_budget_wrap_up" }).state.budgetWrapUp,
    undefined,
  );
  assert.equal(
    step(state({ activeGoal: undefined }), {
      type: "assign_recovery",
      kind: "provider_retry",
      automaticOwner: false,
    }).reason,
    "no_active_goal",
  );
});

test("recovery and budget wrap-up queries preserve exact goal and activation identity", () => {
  const recovery = {
    goalId: "goal",
    activationId: "activation",
    kind: "provider_retry" as const,
    automaticOwner: false,
  };
  const wrapUp = { goalId: "goal", activationId: "activation", delivered: true };
  const current = state({
    activeGoal: goal({ status: "budget_limited" }),
    goalRecovery: recovery,
    budgetWrapUp: wrapUp,
  });
  assert.equal(step(current, { type: "has_active_recovery" }).value, true);
  assert.equal(step(current, { type: "has_active_budget_wrap_up" }).value, true);
  const message = {
    role: "custom",
    customType: "goal-budget-wrap-up",
    details: { goalId: "goal", activationId: "activation" },
  };
  assert.equal(step(current, { type: "active_budget_wrap_up_message", message }).value, true);
  assert.equal(step(current, { type: "keep_budget_wrap_up_message", message }).value, true);
  const arrayMessage = [] as unknown[] & Record<string, unknown>;
  Object.assign(arrayMessage, {
    role: "custom",
    customType: "goal-budget-wrap-up",
    details: { goalId: "goal", activationId: "activation" },
  });
  assert.equal(
    step(current, { type: "active_budget_wrap_up_message", message: arrayMessage }).value,
    true,
  );
  assert.equal(
    step(current, { type: "keep_budget_wrap_up_message", message: arrayMessage }).value,
    true,
  );
  assert.equal(
    step(current, {
      type: "keep_budget_wrap_up_message",
      message: { ...message, details: { goalId: "foreign", activationId: "activation" } },
    }).value,
    false,
  );
  assert.equal(
    step(current, {
      type: "keep_budget_wrap_up_message",
      message: { role: "custom", customType: "ordinary" },
    }).value,
    true,
  );
  assert.equal(step(current, { type: "keep_budget_wrap_up_message", message: null }).value, true);
  assert.equal(
    step(
      { ...current, activeGoal: goal({ status: "paused" }) },
      { type: "has_active_budget_wrap_up" },
    ).value,
    false,
  );
  assert.equal(
    step(
      { ...current, goalRecovery: { ...recovery, activationId: "old" } },
      { type: "has_active_recovery" },
    ).value,
    false,
  );
});

test("lifecycle hook guards route through run reducer", () => {
  const paused = state({
    activeGoal: goal({ status: "paused" }),
    guardAbortGoalId: "goal",
    staleGoalToolCallsBlocked: true,
  });
  assert.equal(step(paused, { type: "paused_context_guard" }).value, true);
  assert.equal(
    step({ ...paused, guardAbortGoalId: "other" }, { type: "paused_context_guard" }).value,
    false,
  );
  assert.equal(step(paused, { type: "tool_call_budget_guard", toolName: "ordinary" }).value, false);
  const budget = state({
    activeGoal: goal({ status: "budget_limited" }),
    budgetWrapUp: { goalId: "goal", activationId: "activation", delivered: false },
  });
  assert.equal(step(budget, { type: "tool_call_budget_guard", toolName: "ordinary" }).value, true);
  assert.equal(
    step(budget, { type: "tool_call_budget_guard", toolName: "goal_complete" }).value,
    false,
  );
  assert.equal(step(budget, { type: "tool_execution_end_wrap_up" }).value, true);
  assert.equal(
    step(
      { ...budget, budgetWrapUp: { ...budget.budgetWrapUp!, delivered: true } },
      {
        type: "tool_execution_end_wrap_up",
      },
    ).value,
    false,
  );
  assert.equal(step(budget, { type: "agent_end_wrap_up" }).value, true);
  assert.equal(
    step(
      { ...budget, budgetWrapUp: { ...budget.budgetWrapUp!, goalId: "other" } },
      {
        type: "agent_end_wrap_up",
      },
    ).value,
    false,
  );

  const blocked = step(paused, { type: "tool_call_stale_guard" });
  assert.equal(blocked.value, true);
  assert.equal(blocked.state.staleGoalToolCallsBlocked, true);
  assert.equal(step(state(), { type: "tool_call_stale_guard" }).value, false);
  const cleared = step({ ...paused, activeGoal: undefined }, { type: "tool_call_stale_guard" });
  assert.equal(cleared.value, false);
  assert.equal(cleared.state.staleGoalToolCallsBlocked, false);

  const guarded = step(paused, { type: "agent_start_guard", queuedFollowUp: false });
  assert.equal(guarded.value, true);
  assert.equal(guarded.state.guardAbortGoalId, "goal");
  const released = step(paused, { type: "agent_start_guard", queuedFollowUp: true });
  assert.equal(released.value, true);
  assert.equal(released.state.guardAbortGoalId, undefined);
  assert.equal(released.state.staleGoalToolCallsBlocked, false);
  assert.equal(step(state(), { type: "agent_start_guard", queuedFollowUp: true }).value, false);

  const prepared = step(
    { ...paused, agentRunGoalId: "goal", agentRunOrigin: "automatic", agentRunToolAttempted: true },
    { type: "before_prompt" },
  );
  assert.equal(prepared.state.agentRunGoalId, undefined);
  assert.equal(prepared.state.agentRunOrigin, undefined);
  assert.equal(prepared.state.agentRunToolAttempted, false);
  assert.equal(prepared.state.guardAbortGoalId, undefined);
  assert.equal(prepared.state.staleGoalToolCallsBlocked, true);

  assert.equal(step(budget, { type: "budget_limited_goal" }).value, true);
  assert.equal(step(paused, { type: "budget_limited_goal" }).value, false);
  assert.equal(
    step(budget, { type: "budget_limited_compaction_retry", willRetry: true }).value,
    true,
  );
  assert.equal(
    step(budget, { type: "budget_limited_compaction_retry", willRetry: false }).value,
    false,
  );
  assert.equal(
    step(paused, { type: "continuation_start_owned", goalId: "goal", workflowOwned: true }).value,
    true,
  );
  assert.equal(
    step(paused, { type: "continuation_start_owned", goalId: "other", workflowOwned: true }).value,
    false,
  );
  assert.equal(
    step(paused, { type: "continuation_start_owned", goalId: "goal", workflowOwned: false }).value,
    false,
  );
  assert.equal(
    step(
      { ...paused, activeGoal: goal({ waiting: { reason: "wait" } }) },
      {
        type: "active_goal_waiting",
      },
    ).value,
    true,
  );
  assert.equal(step(paused, { type: "active_goal_waiting" }).value, false);
  assert.equal(step(paused, { type: "clear_guard_for_active_goal" }).value, true);
  assert.equal(
    step({ ...paused, guardAbortGoalId: "foreign" }, { type: "clear_guard_for_active_goal" }).state
      .guardAbortGoalId,
    "foreign",
  );
  assert.equal(
    step(paused, { type: "owned_goal_prompt_current", goalId: "goal", workflowOwned: true }).value,
    true,
  );
  assert.equal(
    step(paused, { type: "owned_goal_prompt_current", goalId: "goal", workflowOwned: false }).value,
    false,
  );
  assert.equal(
    step(
      { ...paused, agentRunGoalId: "other" },
      {
        type: "owned_goal_prompt_baseline_required",
        goalId: "goal",
      },
    ).value,
    true,
  );
  assert.equal(
    step(
      { ...paused, agentRunGoalId: "goal" },
      {
        type: "owned_goal_prompt_baseline_required",
        goalId: "goal",
      },
    ).value,
    false,
  );
  assert.equal(step(paused, { type: "non_goal_follow_up_goal" }).value, null);
  assert.equal(step(state(), { type: "non_goal_follow_up_goal" }).value, "goal");
  assert.equal(
    step(paused, { type: "block_stale_tool_calls" }).state.staleGoalToolCallsBlocked,
    true,
  );
  assert.equal(
    step(paused, { type: "clear_stale_tool_call_block" }).state.staleGoalToolCallsBlocked,
    false,
  );
  assert.equal(step(state(), { type: "active_goal_unowned", workflowOwned: false }).value, true);
  assert.equal(step(state(), { type: "active_goal_unowned", workflowOwned: true }).value, false);
  assert.equal(
    step(
      { ...state(), activeGoal: goal({ status: "paused" }) },
      {
        type: "active_goal_unowned",
        workflowOwned: false,
      },
    ).value,
    false,
  );
});

test("run machine covers remaining gate and rejection paths", () => {
  const noRun = state({ agentRunGoalId: undefined, agentRunOrigin: "automatic" });
  assert.equal(step(noRun, { type: "manual" }).state.agentRunOrigin, "automatic");
  assert.equal(
    step({ ...noRun, agentRunGoalId: "goal" }, { type: "manual" }).state.agentRunOrigin,
    "manual",
  );
  assert.equal(step(noRun, { type: "tool_attempted" }).state.agentRunToolAttempted, false);
  assert.equal(
    step({ ...noRun, agentRunGoalId: "goal" }, { type: "tool_attempted" }).state
      .agentRunToolAttempted,
    true,
  );
  assert.equal(
    step(state({ activeGoal: goal({ status: "paused" }) }), {
      type: "assign_recovery",
      kind: "provider_retry",
      automaticOwner: false,
    }).reason,
    "no_active_goal",
  );
  assert.equal(
    step(state({ activeGoal: undefined }), { type: "has_active_recovery" }).value,
    false,
  );
  assert.equal(
    step(state({ activeGoal: undefined }), { type: "has_active_budget_wrap_up" }).value,
    false,
  );
  assert.equal(
    step(state({ activeGoal: goal({ status: "budget_limited" }) }), {
      type: "has_active_budget_wrap_up",
    }).value,
    false,
  );
  const budgetGoal = goal({ status: "budget_limited" });
  const wrapState = state({
    activeGoal: budgetGoal,
    budgetWrapUp: { goalId: "goal", activationId: "activation", delivered: true },
  });
  assert.equal(
    step(
      { ...wrapState, budgetWrapUp: { ...wrapState.budgetWrapUp!, activationId: "old" } },
      {
        type: "has_active_budget_wrap_up",
      },
    ).value,
    false,
  );
  assert.equal(
    step(
      { ...wrapState, budgetWrapUp: { ...wrapState.budgetWrapUp!, delivered: false } },
      {
        type: "has_active_budget_wrap_up",
      },
    ).value,
    false,
  );
  for (const [message, expected] of [
    [{ role: "user", customType: "goal-budget-wrap-up" }, true],
    [{ role: "custom", customType: "other" }, true],
    [{ role: "custom", customType: "goal-budget-wrap-up", details: null }, false],
  ] as const) {
    assert.equal(step(wrapState, { type: "keep_budget_wrap_up_message", message }).value, expected);
  }
  assert.equal(
    step(wrapState, { type: "active_budget_wrap_up_message", message: null }).value,
    false,
  );
  for (const details of [
    { goalId: 7, activationId: "activation" },
    { goalId: "goal", activationId: "old" },
    { goalId: "other", activationId: "activation" },
  ]) {
    assert.equal(
      step(wrapState, {
        type: "active_budget_wrap_up_message",
        message: { role: "custom", customType: "goal-budget-wrap-up", details },
      }).value,
      false,
    );
  }
  assert.equal(
    step(state(), { type: "budget_wrap_up_delivery_failed" }).state.budgetWrapUp,
    undefined,
  );
  const noActivation = goal({ status: "budget_limited", activationId: undefined });
  const queued = step(state({ activeGoal: noActivation }), {
    type: "queue_budget_wrap_up",
    goal: noActivation!,
    ownsWorkflow: true,
  });
  assert.equal(queued.state.budgetWrapUp?.activationId, "goal");
  const assignedWithoutActivation = step(state({ activeGoal: goal({ activationId: undefined }) }), {
    type: "assign_recovery",
    kind: "provider_retry",
    automaticOwner: false,
  });
  assert.equal(assignedWithoutActivation.state.goalRecovery?.activationId, "goal");
  const noActivationWrapUp = {
    ...wrapState,
    activeGoal: goal({ status: "budget_limited", activationId: undefined }),
    budgetWrapUp: { goalId: "goal", activationId: "goal", delivered: true },
  };
  assert.equal(step(noActivationWrapUp, { type: "has_active_budget_wrap_up" }).value, true);
  assert.equal(
    step(noActivationWrapUp, {
      type: "active_budget_wrap_up_message",
      message: {
        role: "custom",
        customType: "goal-budget-wrap-up",
        details: { goalId: "goal", activationId: "goal" },
      },
    }).value,
    true,
  );
  assert.equal(
    step(
      { ...queued.state, budgetWrapUp: { ...queued.state.budgetWrapUp!, delivered: false } },
      { type: "queue_budget_wrap_up", goal: noActivation!, ownsWorkflow: true },
    ).action,
    "deliver_budget_wrap_up",
  );
  assert.equal(
    step(
      { ...wrapState, budgetWrapUp: { ...wrapState.budgetWrapUp!, goalId: "other" } },
      {
        type: "tool_execution_end_wrap_up",
      },
    ).value,
    false,
  );
  assert.equal(step(state(), { type: "agent_end_wrap_up" }).value, false);
  assert.equal(
    step({ ...wrapState, activeGoal: goal({ status: "paused" }) }, { type: "agent_end_wrap_up" })
      .value,
    false,
  );
  assert.equal(
    step(
      { ...wrapState, activeGoal: goal({ status: "paused" }) },
      {
        type: "tool_call_budget_guard",
        toolName: "ordinary",
      },
    ).value,
    false,
  );
  assert.equal(
    step(
      { ...wrapState, activeGoal: goal({ status: "active" }), staleGoalToolCallsBlocked: true },
      {
        type: "tool_call_stale_guard",
      },
    ).state.staleGoalToolCallsBlocked,
    false,
  );
  assert.equal(
    step(
      { ...wrapState, activeGoal: goal({ status: "paused" }), guardAbortGoalId: "other" },
      {
        type: "agent_start_guard",
        queuedFollowUp: true,
      },
    ).value,
    false,
  );
  assert.equal(
    step(state({ activeGoal: goal({ status: "paused" }) }), {
      type: "budget_limited_compaction_retry",
      willRetry: true,
    }).value,
    false,
  );
  assert.equal(
    step(wrapState, { type: "continuation_start_owned", workflowOwned: true }).value,
    false,
  );
  assert.equal(
    step(
      { ...wrapState, activeGoal: undefined, guardAbortGoalId: undefined },
      {
        type: "clear_guard_for_active_goal",
      },
    ).value,
    true,
  );
  assert.equal(
    step(wrapState, { type: "owned_goal_prompt_current", goalId: "other", workflowOwned: true })
      .value,
    false,
  );
  assert.equal(
    step(
      { ...wrapState, agentRunGoalId: undefined },
      {
        type: "owned_goal_prompt_baseline_required",
        goalId: "goal",
      },
    ).value,
    false,
  );
});

test("wrap-up commits before send, avoids duplicates and rolls back failure", () => {
  const initial = state({ activeGoal: goal({ status: "budget_limited" }) });
  assert.equal(
    step(initial, { type: "queue_budget_wrap_up", goal: initial.activeGoal!, ownsWorkflow: false })
      .reason,
    "not_workflow_owner",
  );
  const queued = step(initial, {
    type: "queue_budget_wrap_up",
    goal: initial.activeGoal!,
    ownsWorkflow: true,
  });
  assert.equal(queued.action, "deliver_budget_wrap_up");
  assert.equal(queued.state.budgetWrapUp?.delivered, true);
  assert.equal(
    step(queued.state, {
      type: "queue_budget_wrap_up",
      goal: initial.activeGoal!,
      ownsWorkflow: true,
    }).action,
    "already_delivered",
  );
  const failed = step(queued.state, {
    type: "budget_wrap_up_delivery_failed",
    goalId: "goal",
    activationId: "activation",
  });
  assert.equal(failed.state.budgetWrapUp?.delivered, false);
  const newer = {
    ...queued.state,
    budgetWrapUp: {
      goalId: "replacement",
      activationId: "replacement-activation",
      delivered: true,
    },
  };
  const failedNewer = step(newer, { type: "budget_wrap_up_delivery_failed" });
  assert.equal(
    failedNewer.state.budgetWrapUp?.delivered,
    false,
    "failure rollback retains the original no-identity-guard behavior",
  );
  assert.equal(
    step(state(), {
      type: "active_budget_wrap_up_message",
      message: {
        role: "custom",
        customType: "goal-budget-wrap-up",
        details: { goalId: "goal", activationId: "activation" },
      },
    }).value,
    false,
  );
});
