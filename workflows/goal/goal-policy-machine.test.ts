import assert from "node:assert/strict";
import { test } from "node:test";
import { step, type State } from "./goal-policy-machine.ts";

function state(overrides: Partial<State> = {}): State {
  return {
    id: "goal",
    activationId: "activation",
    text: "Goal",
    status: "active",
    startedAt: 0,
    updatedAt: 0,
    iteration: 0,
    tokensUsed: 20,
    tokenBudget: 100,
    timeUsedSeconds: 0,
    baselineTokens: 0,
    automaticModelTurns: 1,
    toolFreeRepeatCount: 0,
    ...overrides,
  };
}

test("edited limits preserve accounting and defer enforcement to their boundary", () => {
  const limits = { automaticTurns: 5 };
  assert.equal(
    step(undefined, { type: "edit_limits", tokenBudget: null, continuationLimits: limits }).reason,
    "inactive_goal",
  );
  for (const tokenBudget of [null, 50]) {
    const goal = state({ status: "paused" });
    const edited = step(goal, { type: "edit_limits", tokenBudget, continuationLimits: limits });
    assert.equal(edited.state?.tokenBudget, tokenBudget ?? undefined);
    assert.equal(edited.state?.tokenBudgetExplicit, tokenBudget !== null);
    assert.equal(edited.pendingGoalId, goal?.id);
    assert.equal(edited.state?.tokensUsed, goal?.tokensUsed);
    assert.equal(edited.state?.status, "paused");
    assert.deepEqual(edited.state?.continuationLimits, limits);
    assert.notEqual(edited.state?.continuationLimits, limits);
    assert.equal(goal?.tokenBudget, 100);
  }
});

test("iteration changes use the observed clock and preserve stopped records", () => {
  assert.equal(step(undefined, { type: "increment_iteration", now: 20 }).reason, "inactive_goal");
  for (const status of ["active", "paused"] as const) {
    const goal = state({ status, iteration: 4 });
    const next = step(goal, { type: "increment_iteration", now: 20 });
    assert.equal(next.accepted, true);
    assert.equal(next.state?.iteration, 5);
    assert.equal(next.state?.updatedAt, 20);
    assert.equal(goal?.iteration, 4);
  }
});

test("queue and reset safety epoch", () => {
  const queued = step(state(), { type: "queue_safety_reset" });
  assert.equal(queued.accepted, true);
  if (queued.accepted) assert.equal(queued.state.safetyResetPending, true);
  const reset = step(
    state({
      automaticModelTurns: 9,
      toolFreeRepeatCount: 4,
      lastToolFreeOutputFingerprint: "fingerprint",
      safetyPauseCause: "no_progress",
      safetyResetPending: true,
    }),
    { type: "reset_safety_epoch" },
  );
  assert.equal(reset.accepted, true);
  if (reset.accepted) {
    assert.equal(reset.state.automaticModelTurns, 0);
    assert.equal(reset.state.toolFreeRepeatCount, 0);
    assert.equal(reset.state.lastToolFreeOutputFingerprint, undefined);
    assert.equal(reset.state.safetyPauseCause, undefined);
    assert.equal(reset.state.safetyResetPending, undefined);
  }
});

test("restoration consumes only a promised safety reset", () => {
  assert.equal(step(undefined, { type: "restore_safety_epoch" }).reason, "inactive_goal");
  assert.equal(step(state(), { type: "restore_safety_epoch" }).reason, "no_safety_reset");
  const restored = step(state({ safetyResetPending: true, automaticModelTurns: 7 }), {
    type: "restore_safety_epoch",
  });
  assert.equal(restored.state?.automaticModelTurns, 0);
  assert.equal(restored.state?.safetyResetPending, undefined);
});

test("automatic turn rejects inactive, manual and aborted turns", () => {
  const event = {
    type: "automatic_turn" as const,
    automatic: true,
    aborted: false,
    terminalError: false,
    limit: 3,
  };
  assert.deepEqual(step(state({ status: "paused" }), event), {
    accepted: false,
    reason: "inactive_goal",
    state: state({ status: "paused" }),
  });
  assert.deepEqual(step(state(), { ...event, automatic: false }).reason, "not_automatic");
  assert.deepEqual(step(state(), { ...event, aborted: true }).reason, "aborted_turn");
  const error = step(state(), { ...event, terminalError: true });
  assert.equal(error.accepted, true);
  if (error.accepted) {
    assert.equal(error.action, "recorded_terminal_error");
    assert.equal(error.state.automaticModelTurns, 2);
  }
  const reached = step(state({ automaticModelTurns: 2 }), event);
  assert.equal(reached.accepted, true);
  if (reached.accepted) assert.equal(reached.cause, "continuation_limit");
  const unlimited = step(state(), { ...event, limit: null });
  assert.equal(unlimited.accepted && unlimited.action, "turn_recorded");
});

test("automatic progress rejects stale/inactive goals and tracks tool-free repeats", () => {
  const event = {
    type: "automatic_progress" as const,
    goalId: "goal",
    messages: [{ role: "assistant", content: [{ type: "text", text: "same" }] }],
    toolAttempted: false,
    limit: 2,
  };
  assert.equal(step(state(), { ...event, goalId: "other" }).reason, "stale_goal");
  assert.equal(step(state({ status: "blocked" }), event).reason, "inactive_goal");
  const first = step(state(), event);
  assert.equal(first.accepted && first.action, "progress_recorded");
  const repeatedState = state({
    toolFreeRepeatCount: 1,
    lastToolFreeOutputFingerprint: first.accepted
      ? first.state.lastToolFreeOutputFingerprint
      : undefined,
  });
  const repeat = step(repeatedState, event);
  assert.equal(repeat.accepted && repeat.cause, "no_progress");
  const tool = step(
    state({
      toolFreeRepeatCount: 3,
      lastToolFreeOutputFingerprint: "previous",
    }),
    { ...event, toolAttempted: true },
  );
  assert.equal(tool.accepted && tool.state.toolFreeRepeatCount, 0);
  assert.equal(tool.accepted && tool.state.lastToolFreeOutputFingerprint, undefined);
  const unlimited = step(state(), { ...event, limit: null });
  assert.equal(unlimited.accepted && unlimited.action, "progress_recorded");
});

test("missing goals reject policy decisions and reset accepts stopped records", () => {
  assert.equal(step(undefined, { type: "queue_safety_reset" }).reason, "inactive_goal");
  assert.equal(step(undefined, { type: "reset_safety_epoch" }).reason, "inactive_goal");
  assert.equal(
    step(undefined, {
      type: "automatic_turn",
      automatic: true,
      aborted: false,
      terminalError: false,
      limit: 3,
    }).reason,
    "inactive_goal",
  );
  assert.equal(
    step(undefined, {
      type: "automatic_progress",
      goalId: "goal",
      messages: [],
      toolAttempted: false,
      limit: 3,
    }).reason,
    "inactive_goal",
  );
  assert.equal(
    step(undefined, { type: "limit", kind: "token_budget", limit: null }).reason,
    "inactive_goal",
  );
  const reset = step(state({ status: "paused", automaticModelTurns: 8 }), {
    type: "reset_safety_epoch",
  });
  assert.equal(reset.accepted && reset.state?.automaticModelTurns, 0);
});

test("limit boundary and safety pause admission are pure active-goal decisions", () => {
  assert.equal(step(undefined, { type: "limit_boundary" }).reason, "inactive_goal");
  assert.equal(step(state({ status: "paused" }), { type: "safety_pause" }).reason, "inactive_goal");
  assert.equal(
    step(state(), { type: "limit_boundary", pendingGoalId: "goal" }).action,
    "boundary_admitted",
  );
  assert.equal(
    step(state(), { type: "limit_boundary", pendingGoalId: "other" }).reason,
    "pending_boundary",
  );
  assert.equal(
    step(state({ status: "paused" }), { type: "limit_boundary", pendingGoalId: "goal" }).action,
    "boundary_admitted",
  );
  assert.equal(step(state(), { type: "safety_pause" }).action, "safety_pause_admitted");
});

test("limit checks reject inactive, pending, disabled and unreached cases", () => {
  assert.equal(
    step(state({ status: "paused" }), { type: "limit", kind: "token_budget", limit: null }).reason,
    "inactive_goal",
  );
  assert.equal(
    step(state({ tokensUsed: 100 }), {
      type: "limit",
      kind: "token_budget",
      limit: null,
      pendingBoundary: true,
    }).reason,
    "pending_boundary",
  );
  assert.equal(
    step(state(), { type: "limit", kind: "automatic_turns", limit: null }).reason,
    "limit_disabled",
  );
  assert.equal(
    step(state(), { type: "limit", kind: "no_progress", limit: 2 }).reason,
    "limit_not_reached",
  );
  assert.equal(
    step(state(), { type: "limit", kind: "token_budget", limit: null }).reason,
    "limit_not_reached",
  );
});

test("token, automatic-turn and no-progress limits return pure admission decisions", () => {
  const token = step(state({ tokensUsed: 100 }), {
    type: "limit",
    kind: "token_budget",
    limit: null,
  });
  assert.equal(token.accepted && token.action, "token_budget");
  const turns = step(state({ automaticModelTurns: 3 }), {
    type: "limit",
    kind: "automatic_turns",
    limit: 3,
  });
  assert.equal(turns.accepted && turns.cause, "continuation_limit");
  const repeats = step(state({ toolFreeRepeatCount: 2 }), {
    type: "limit",
    kind: "no_progress",
    limit: 2,
  });
  assert.equal(repeats.accepted && repeats.cause, "no_progress");
});

test("repeat observation is deterministic and ignores nonvisible output", () => {
  const current = { toolFreeRepeatCount: 0 };
  const observe = (messages: readonly unknown[], toolAttempted = false) =>
    step(undefined, { type: "tool_free_repeat", current, messages, toolAttempted });
  const empty = observe([]);
  const ignored = observe([
    null,
    [],
    { role: "user", content: [] },
    {
      role: "assistant",
      content: [null, { type: "thinking", text: "private" }, { type: "text", text: "..." }],
    },
  ]);
  assert.deepEqual(empty.repeatState, ignored.repeatState);
  const normalized = observe([{ role: "assistant", content: [{ type: "text", text: " SAME " }] }]);
  const plain = observe([{ role: "assistant", content: [{ type: "text", text: "same" }] }]);
  assert.deepEqual(normalized.repeatState, plain.repeatState);
  assert.deepEqual(observe([], true).repeatState, {
    toolFreeRepeatCount: 0,
    lastToolFreeOutputFingerprint: undefined,
  });
  assert.equal(
    step(state({ status: "paused" }), { type: "queue_safety_reset" }).reason,
    "inactive_goal",
  );
  assert.equal(step(undefined, { type: "safety_pause" }).reason, "inactive_goal");
  assert.equal(
    step(state({ tokenBudget: undefined }), {
      type: "limit",
      kind: "token_budget",
      limit: null,
    }).reason,
    "limit_not_reached",
  );
  assert.equal(
    step(state(), { type: "limit", kind: "automatic_turns", limit: 3 }).reason,
    "limit_not_reached",
  );
});

test("counters saturate without mutating their observed input", () => {
  const goal = state({ automaticModelTurns: Number.MAX_SAFE_INTEGER });
  const before = structuredClone(goal);
  const turn = step(goal, {
    type: "automatic_turn",
    automatic: true,
    aborted: false,
    terminalError: false,
    limit: null,
  });
  assert.equal(turn.state?.automaticModelTurns, Number.MAX_SAFE_INTEGER);
  assert.deepEqual(goal, before);
  const first = step(goal, {
    type: "tool_free_repeat",
    current: { toolFreeRepeatCount: 0 },
    messages: [],
    toolAttempted: false,
  });
  const repeat = step(goal, {
    type: "tool_free_repeat",
    current: {
      toolFreeRepeatCount: Number.MAX_SAFE_INTEGER,
      lastToolFreeOutputFingerprint: first.repeatState?.lastToolFreeOutputFingerprint,
    },
    messages: [],
    toolAttempted: false,
  });
  assert.equal(repeat.repeatState?.toolFreeRepeatCount, Number.MAX_SAFE_INTEGER);
});

test("recovery distinguishes absent, stale, provider and compaction retries", () => {
  const goal = state();
  assert.equal(step(goal, { type: "finalize_recovery", ownsWorkflow: true }).reason, "no_recovery");
  const recovery = {
    goalId: "goal",
    activationId: "activation",
    kind: "provider_retry" as const,
    automaticOwner: true,
  };
  assert.equal(
    step(goal, {
      type: "finalize_recovery",
      recovery: { ...recovery, activationId: "old" },
      goal,
      ownsWorkflow: true,
    }).reason,
    "stale_recovery",
  );
  assert.equal(
    step(goal, {
      type: "finalize_recovery",
      recovery,
      goal: { ...goal, status: "paused" },
      ownsWorkflow: true,
    }).reason,
    "stale_recovery",
  );
  assert.equal(
    step(goal, { type: "finalize_recovery", recovery, goal, ownsWorkflow: false }).reason,
    "stale_recovery",
  );
  assert.equal(
    step(goal, { type: "finalize_recovery", recovery, ownsWorkflow: true }).reason,
    "stale_recovery",
  );
  assert.equal(
    step(goal, {
      type: "finalize_recovery",
      recovery,
      goal: state({ id: "other" }),
      ownsWorkflow: true,
    }).reason,
    "stale_recovery",
  );
  const provider = step(goal, { type: "finalize_recovery", recovery, goal, ownsWorkflow: true });
  assert.equal(provider.accepted && provider.action, "provider_wait");
  const compaction = step(goal, {
    type: "finalize_recovery",
    recovery: { ...recovery, kind: "compaction_retry" },
    goal,
    ownsWorkflow: true,
  });
  assert.equal(compaction.accepted && compaction.action, "retry_exhausted");
});
