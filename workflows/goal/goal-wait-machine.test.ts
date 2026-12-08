import assert from "node:assert/strict";
import { test } from "node:test";
import { step, type State } from "./goal-wait-machine.ts";

const waiting = { reason: "external event", resumeAt: 100 };
const goal = { id: "g1", status: "active", waiting };
const empty: State = {};
const enterWait = (overrides: Record<string, unknown> = {}) =>
  ({
    type: "enter_wait" as const,
    goal,
    goalId: "g1",
    workflowOwned: true,
    waiting,
    now: 50,
    ...overrides,
  }) as Parameters<typeof step>[1];
const deadline = (overrides: Record<string, unknown> = {}) =>
  ({
    type: "wake_due" as const,
    goal,
    workflowOwned: true,
    now: 100,
    idle: true,
    hasPendingMessages: false,
    ...overrides,
  }) as Parameters<typeof step>[1];

test("tool admission preserves guard order around the stale-goal observation", () => {
  assert.equal(
    step(empty, { type: "tool_admission", goal: undefined, runOwnsGoal: false }).rejection,
    "no_active_goal",
  );
  assert.equal(
    step(empty, { type: "tool_admission", goal, runOwnsGoal: false }).rejection,
    "run_does_not_own_goal",
  );
  assert.deepEqual(step(empty, { type: "tool_admission", goal, runOwnsGoal: true }), {
    state: empty,
    accepted: true,
  });
  assert.deepEqual(
    step(empty, {
      type: "tool_stale_check",
      goal,
      staleReason: "stale revision",
      workflowOwned: false,
    }),
    { state: empty, accepted: false, rejection: "stale_goal", detail: "stale revision" },
  );
  assert.equal(
    step(empty, {
      type: "tool_stale_check",
      goal: { ...goal, status: "paused" },
      workflowOwned: false,
    }).rejection,
    "goal_not_active",
  );
  assert.equal(
    step(empty, {
      type: "tool_stale_check",
      goal,
      workflowOwned: false,
    }).rejection,
    "workflow_not_owned",
  );
  assert.equal(step(empty, { type: "tool_stale_check", goal, workflowOwned: true }).accepted, true);
});

test("runtime entry applies only runtime guards and preserves repeat behavior", () => {
  const retryState = { retry: { goalId: "g1", resumeAt: 100, exhausted: true } };
  assert.deepEqual(step(retryState, enterWait()), {
    state: retryState,
    accepted: true,
    changed: false,
  });
  assert.deepEqual(step(retryState, enterWait({ waiting: { reason: "", resumeAt: Number.NaN } })), {
    state: {},
    accepted: true,
    changed: true,
    goalPatch: {
      waiting: { reason: "", resumeAt: Number.NaN },
      activeStartedAt: undefined,
      updatedAt: 50,
    },
  });
  const cases: [Record<string, unknown>, string][] = [
    [{ goal: undefined }, "no_active_goal"],
    [{ goalId: "other" }, "goal_id_mismatch"],
    [{ goal: { id: "g1", status: "paused" } }, "goal_not_active"],
    [{ workflowOwned: false }, "workflow_not_owned"],
  ];
  for (const [overrides, rejection] of cases) {
    assert.deepEqual(step(empty, enterWait(overrides)), {
      state: empty,
      accepted: false,
      rejection,
    });
  }
});

test("watcher admission and timer clearing are reducer decisions", () => {
  const cases: [Record<string, unknown>, boolean][] = [
    [{ goal: undefined }, false],
    [{ goal: { id: "g1", status: "paused", waiting } }, false],
    [{ goal: { id: "g1", status: "active" } }, false],
    [{ workflowOwned: false }, false],
    [{}, true],
  ];
  for (const [overrides, watching] of cases) {
    assert.deepEqual(
      step(empty, {
        type: "watch_wait",
        goal,
        workflowOwned: true,
        ...overrides,
      } as Parameters<typeof step>[1]),
      { state: empty, accepted: true, watching },
    );
  }
  const attempt = { goalId: "g1", resumeAt: 100, retryAttempt: false };
  assert.deepEqual(
    step(
      { attempting: attempt },
      {
        type: "clear_timer",
        preserveAttempt: true,
      },
    ),
    { state: { attempting: attempt }, accepted: true },
  );
  assert.deepEqual(
    step(
      { attempting: attempt },
      {
        type: "clear_timer",
        preserveAttempt: false,
      },
    ),
    { state: {}, accepted: true },
  );
  assert.deepEqual(
    step(empty, {
      type: "clear_timer",
      preserveAttempt: true,
    }),
    { state: {}, accepted: true },
  );
});

test("timer restore and deadline continuation guards are reducer decisions", () => {
  assert.deepEqual(step(empty, { type: "restore_timer", goal, workflowOwned: true }), {
    state: empty,
    accepted: true,
    resumeAt: 100,
  });
  for (const [event, rejection] of [
    [{ goal: undefined }, "no_active_goal"],
    [{ workflowOwned: false }, "workflow_not_owned"],
    [{ goal: { id: "g1", status: "paused", waiting } }, "goal_not_active"],
    [{ goal: { id: "g1", status: "active" } }, "no_deadline"],
  ] as [Record<string, unknown>, string][]) {
    assert.equal(
      step(empty, {
        type: "restore_timer",
        goal,
        workflowOwned: true,
        ...event,
      } as Parameters<typeof step>[1]).rejection,
      rejection,
    );
  }
  const previousGoal = { id: "g1", activationId: "a1", status: "active", waiting };
  const attempt = { attempting: { goalId: "g1", resumeAt: 100, retryAttempt: false } };
  assert.deepEqual(
    step(empty, {
      type: "resume_after_deadline",
      previousGoal,
      goal: { ...previousGoal, waiting: undefined },
    }),
    { state: empty, accepted: true },
  );
  for (const [current, rejection] of [
    [undefined, "no_active_goal"],
    [{ id: "g1", activationId: "old", status: "active" }, "activation_mismatch"],
    [{ ...previousGoal, status: "paused" }, "goal_not_active"],
  ] as [Record<string, unknown> | undefined, string][]) {
    assert.equal(
      step(empty, { type: "resume_after_deadline", previousGoal, goal: current }).rejection,
      rejection,
    );
  }
  assert.deepEqual(
    step(attempt, {
      type: "restore_after_failure",
      previousGoal,
      goal: { id: "g1", activationId: "a1", status: "active" },
      resumeAt: 100,
      continuationGoalId: "g1",
      now: 50,
    }),
    {
      state: attempt,
      accepted: true,
      retryAttempt: false,
      goalPatch: {
        waiting,
        activeStartedAt: undefined,
        updatedAt: 50,
        lastWake: undefined,
      },
    },
  );
  const failures: [Record<string, unknown>, string][] = [
    [{ goal: undefined }, "no_active_goal"],
    [{ goal: { id: "g2", activationId: "a1", status: "active" } }, "activation_mismatch"],
    [{ goal: { ...previousGoal, status: "paused" } }, "goal_not_active"],
    [{ resumeAt: undefined }, "no_deadline"],
    [{ resumeAt: 101 }, "no_deadline"],
    [{ continuationGoalId: undefined }, "continuation_mismatch"],
  ];
  assert.equal(
    step(
      { attempting: { goalId: "g2", resumeAt: 100, retryAttempt: false } },
      {
        type: "restore_after_failure",
        previousGoal,
        goal: { id: "g1", activationId: "a1", status: "active" },
        resumeAt: 100,
        continuationGoalId: "g1",
        now: 50,
      },
    ).rejection,
    "no_deadline",
  );
  for (const [event, rejection] of failures) {
    assert.equal(
      step(attempt, {
        type: "restore_after_failure",
        previousGoal,
        goal: { id: "g1", activationId: "a1", status: "active" },
        resumeAt: 100,
        continuationGoalId: "g1",
        now: 50,
        ...event,
      } as Parameters<typeof step>[1]).rejection,
      rejection,
    );
  }
});

test("due wake admits the absolute deadline and records a first attempt", () => {
  assert.deepEqual(step(empty, deadline({ now: 99 })), {
    state: empty,
    accepted: false,
    rejection: "not_due",
  });
  assert.deepEqual(step(empty, deadline()), {
    state: { attempting: { goalId: "g1", resumeAt: 100, retryAttempt: false } },
    accepted: true,
    retryAttempt: false,
  });
});

test("due wake rejects missing, non-owned, busy, pending and exhausted cases", () => {
  const cases: [Record<string, unknown>, State, string][] = [
    [{ goal: undefined }, empty, "no_waiting_goal"],
    [{ goal: { id: "g1", status: "active" } }, empty, "no_waiting_goal"],
    [{ goal: { id: "g1", status: "paused", waiting } }, empty, "no_waiting_goal"],
    [{ workflowOwned: false }, empty, "workflow_not_owned"],
    [{ idle: false }, empty, "not_idle"],
    [{ hasPendingMessages: true }, empty, "pending_messages"],
    [{}, { retry: { goalId: "g1", resumeAt: 100, exhausted: true } }, "retry_exhausted"],
    [
      { now: 1_099 },
      { retry: { goalId: "g1", resumeAt: 100, retryAt: 1_100, exhausted: false } },
      "not_due",
    ],
  ];
  for (const [overrides, state, rejection] of cases) {
    assert.deepEqual(step(state, deadline(overrides)), {
      state,
      accepted: false,
      rejection,
    });
  }
});

test("failed first send grants one bounded retry and failed retry exhausts it", () => {
  const first = step(empty, deadline());
  assert.deepEqual(step(first.state, { type: "wake_failed", now: 500, retryDelay: 1_000 }), {
    state: {
      retry: { goalId: "g1", resumeAt: 100, retryAt: 1_500, exhausted: false },
    },
    accepted: true,
  });
  const retryState = {
    retry: { goalId: "g1", resumeAt: 100, retryAt: 1_500, exhausted: false },
  };
  assert.deepEqual(step(retryState, deadline({ now: 1_500 })), {
    state: { attempting: { goalId: "g1", resumeAt: 100, retryAttempt: true } },
    accepted: true,
    retryAttempt: true,
  });
  assert.deepEqual(
    step(
      { attempting: { goalId: "g1", resumeAt: 100, retryAttempt: true } },
      { type: "wake_failed", now: 1_500, retryDelay: 1_000 },
    ),
    { state: { retry: { goalId: "g1", resumeAt: 100, exhausted: true } }, accepted: true },
  );
});

test("successful send and wait consumption clear retry state", () => {
  const attempting = { attempting: { goalId: "g1", resumeAt: 100, retryAttempt: false } };
  assert.deepEqual(step(attempting, { type: "wake_sent" }), { state: {}, accepted: true });
  assert.deepEqual(
    step(
      { retry: { goalId: "g1", resumeAt: 100, exhausted: true } },
      {
        type: "consume_wait",
        goal,
        goalId: "g1",
        workflowOwned: true,
        preserveAttempt: false,
        now: 200,
        wake: { reason: "custom_message", customType: "x".repeat(130) },
      },
    ),
    {
      state: {},
      accepted: true,
      goalPatch: {
        waiting: undefined,
        updatedAt: 200,
        lastWake: { at: 200, reason: "custom_message", customType: "x".repeat(128) },
      },
    },
  );
  const attempt = { goalId: "g1", resumeAt: 100, retryAttempt: false };
  assert.deepEqual(
    step(
      { attempting: attempt },
      {
        type: "consume_wait",
        goal,
        goalId: "g1",
        workflowOwned: true,
        preserveAttempt: true,
        now: 200,
        wake: { reason: "deadline" },
      },
    ),
    {
      state: { attempting: attempt },
      accepted: true,
      goalPatch: {
        waiting: undefined,
        updatedAt: 200,
        lastWake: { at: 200, reason: "deadline" },
      },
    },
  );
  for (const [overrides, rejection] of [
    [{ goal: undefined }, "no_active_goal"],
    [{ goalId: "other" }, "goal_id_mismatch"],
    [{ goal: { id: "g1", status: "paused", waiting } }, "goal_not_active"],
    [{ workflowOwned: false }, "workflow_not_owned"],
    [{ goal: { id: "g1", status: "active" } }, "no_waiting_goal"],
  ] as [Record<string, unknown>, string][]) {
    assert.deepEqual(
      step(empty, {
        type: "consume_wait",
        goal,
        goalId: "g1",
        workflowOwned: true,
        preserveAttempt: false,
        now: 200,
        wake: { reason: "explicit_resume" },
        ...overrides,
      } as Parameters<typeof step>[1]),
      { state: empty, accepted: false, rejection },
    );
  }
  assert.deepEqual(step(empty, { type: "wake_sent" }), {
    state: empty,
    accepted: false,
    rejection: "no_wake_attempt",
  });
  assert.deepEqual(step(empty, { type: "wake_failed", now: 1, retryDelay: 1_000 }), {
    state: empty,
    accepted: false,
    rejection: "no_wake_attempt",
  });
});
