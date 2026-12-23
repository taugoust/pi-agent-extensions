import assert from "node:assert/strict";
import { test } from "node:test";
import { step } from "./goal-lifecycle-machine.ts";
import type { ActiveGoal, RestoreSessionEntry } from "./goal-restore-policy.ts";

function restore<E extends import("./goal-restore-policy.ts").Event>(event: E) {
  return step(undefined, { type: "restore", event });
}

const goal = (overrides: Partial<ActiveGoal> = {}): ActiveGoal => ({
  id: "goal-a",
  text: "continue work",
  status: "active",
  startedAt: 1,
  updatedAt: 2,
  iteration: 4,
  tokensUsed: 500,
  timeUsedSeconds: 30,
  baselineTokens: 100,
  automaticModelTurns: 3,
  toolFreeRepeatCount: 2,
  ...overrides,
});

const entry = (customType: string, data: unknown): RestoreSessionEntry => ({
  type: "custom",
  customType,
  data,
});

function sessionGoal(overrides: Partial<ActiveGoal> = {}) {
  return goal({ ...overrides });
}

test("load selects the latest canonical entry before legacy entries", () => {
  const legacy = entry("goals-state", { goals: [] });
  const canonical1 = entry("goal-state", { goal: null });
  const canonical2 = entry("goal-state", { goal: sessionGoal({ id: "latest" }) });
  const loaded = restore({ type: "load", entries: [legacy, canonical1, canonical2], now: 50 });
  assert.equal(loaded.goal?.id, "latest");
  assert.equal(loaded.goal?.startedAt, 1);
});

test("load preserves briefs and accepts legacy goals without one", () => {
  const brief = "b".repeat(4_000);
  const withBrief = restore({
    type: "load",
    entries: [entry("goal-state", { goal: sessionGoal({ brief }) })],
    now: 50,
  });
  assert.equal(withBrief.goal?.brief, brief);

  const legacyGoal = sessionGoal();
  delete (legacyGoal as Partial<ActiveGoal>).brief;
  const withoutBrief = restore({
    type: "load",
    entries: [entry("goal-state", { goal: legacyGoal })],
    now: 50,
  });
  assert.equal(withoutBrief.goal?.brief, undefined);
});

test("load selects legacy state when canonical entries are absent", () => {
  const loaded = restore({
    type: "load",
    entries: [entry("goals-state", { goal: sessionGoal({ id: "legacy" }) })],
    now: 50,
  });
  assert.equal(loaded.goal?.id, "legacy");
});

test("load preserves legacy queue compatibility and drops completed goals", () => {
  const first = sessionGoal({ id: "first", status: "paused" });
  const second = sessionGoal({ id: "second", status: "active" });
  const completed = sessionGoal({ id: "done", status: "complete" });
  const loaded = restore({
    type: "load",
    entries: [entry("goals-state", { goals: [first, second, completed] })],
    now: 50,
  });
  assert.equal(loaded.goal, undefined);
  assert.deepEqual(loaded.legacyQueueState, { retainedGoals: 2 });
});

test("load normalizes legacy implicit budget without resetting usage", () => {
  const loaded = restore({
    type: "load",
    entries: [
      entry("goal-state", {
        goal: sessionGoal({
          status: "budget_limited",
          tokenBudget: 250_000,
          tokenBudgetExplicit: undefined,
          tokensUsed: 2_500,
          startedAt: Number.NaN,
        }),
      }),
    ],
    now: 77,
  });
  assert.equal(loaded.goal?.status, "paused");
  assert.equal(loaded.goal?.tokenBudget, undefined);
  assert.equal(loaded.goal?.tokenBudgetExplicit, false);
  assert.equal(loaded.goal?.tokensUsed, 2_500);
  assert.equal(loaded.goal?.startedAt, 77);
});

test("load rejects invalid Goal identity, policy, task, and status fields", () => {
  const invalidGoals: Partial<ActiveGoal>[] = [
    { id: " spaced " },
    { text: "   " },
    { status: "unknown" as ActiveGoal["status"] },
    { activationId: "" },
    { activationId: "x".repeat(129) },
    { revision: -1 },
    { revision: 1.5 },
    { tasks: [{ text: "", status: "pending" }] },
    {
      tasks: [
        { id: "duplicate", text: "one", status: "pending" },
        { id: "duplicate", text: "two", status: "pending" },
      ],
    },
    { continuationLimits: { automaticTurns: -1 } },
    { brief: "b".repeat(4_001) },
  ];
  for (const invalid of invalidGoals) {
    const loaded = restore({
      type: "load",
      entries: [entry("goal-state", { goal: sessionGoal(invalid) })],
      now: 50,
    });
    assert.deepEqual(loaded, { goal: undefined, legacyQueueState: undefined });
  }
});

test("load rejects malformed canonical envelopes and does not fall back past corruption", () => {
  const validLegacy = entry("goals-state", { goal: sessionGoal({ id: "legacy" }) });
  const malformed = [
    { goal: "not a Goal" },
    { goal: null, queue: {} },
    { goal: null, queue: [null] },
    { goal: null, pendingAction: {} },
    { goal: null, pendingAction: { kind: "advance", goalId: "g" } },
  ];
  for (const data of malformed) {
    const loaded = restore({
      type: "load",
      entries: [validLegacy, entry("goal-state", data)],
      now: 50,
    });
    assert.deepEqual(loaded, { goal: undefined, legacyQueueState: undefined });
  }
});

test("load rejects malformed legacy envelopes and discards completed canonical Goals", () => {
  for (const data of [
    { goals: [null] },
    { goals: "not an array" },
    { goal: sessionGoal({ status: "complete" }) },
  ]) {
    const loaded = restore({
      type: "load",
      entries: [entry(data.goal ? "goal-state" : "goals-state", data)],
      now: 50,
    });
    assert.deepEqual(loaded, { goal: undefined, legacyQueueState: undefined });
  }
});

test("startup initial policy covers every restore flag, session reason, and Goal status", () => {
  const reasons = ["startup", "reload", "new", "resume", "fork"] as const;
  const statuses: Array<ActiveGoal["status"] | undefined> = [
    undefined,
    "active",
    "paused",
    "blocked",
    "usage_limited",
    "budget_limited",
    "complete",
    "cleared",
  ];
  for (const restorePaused of [false, true]) {
    for (const reason of reasons) {
      for (const goalStatus of statuses) {
        const expected =
          restorePaused && reason !== "reload" && goalStatus
            ? "metadata_only"
            : goalStatus === "active"
              ? "acquire_workflow"
              : "inactive";
        assert.equal(
          restore({ type: "startup-initial", restorePaused, reason, goalStatus }),
          expected,
          `${restorePaused}/${reason}/${goalStatus}`,
        );
      }
    }
  }
});

test("migration-scope decides when legacy scoped progress must be read", () => {
  const goalWithoutTasks = sessionGoal({ progressId: "scope-a", tasks: undefined });
  const migration = restore({
    type: "migration-scope",
    loaded: { goal: goalWithoutTasks, legacyQueueState: undefined },
  });
  assert.deepEqual(migration, { goal: goalWithoutTasks, scope: "scope-a" });
  assert.equal(
    restore({
      type: "migration-scope",
      loaded: { goal: sessionGoal({ tasks: [] }), legacyQueueState: undefined },
    }),
    undefined,
  );
  assert.equal(
    restore({
      type: "migration-scope",
      loaded: { goal: undefined, legacyQueueState: { retainedGoals: 1 } },
    }),
    undefined,
  );
});

test("migration applies shell-observed progress steps without changing other Goal fields", () => {
  const original = sessionGoal({ tasks: undefined, tokensUsed: 88 });
  const next = restore({
    type: "migrate-tasks",
    goal: original,
    steps: [{ id: "legacy-task", text: "restore checklist", status: "pending" }],
  });
  assert.deepEqual(next.tasks, [
    { id: "legacy-task", text: "restore checklist", status: "pending" },
  ]);
  assert.equal(next.tokensUsed, 88);
});

test("navigation makes a fresh activation and pauses only the selected branch Goal", () => {
  const previous = sessionGoal({ revision: 12, status: "active" });
  const selected = sessionGoal({
    revision: 3,
    status: "active",
    waiting: { reason: "approval", resumeAt: 100 },
    activeStartedAt: 10,
    timeUsedSeconds: 5,
    tokensUsed: 900,
  });
  const result = restore({
    type: "navigate",
    loaded: { goal: selected, legacyQueueState: undefined },
    previousGoal: previous,
    activationId: "fresh-activation",
    now: 50,
  });
  assert.equal(result.goal?.revision, 12);
  assert.equal(result.goal?.activationId, "fresh-activation");
  assert.equal(result.goal?.status, "paused");
  assert.equal(result.goal?.waiting, undefined);
  assert.equal(result.goal?.activeStartedAt, undefined);
  assert.equal(result.goal?.timeUsedSeconds, 5.04);
  assert.equal(result.goal?.tokensUsed, 900);
});

test("navigation does not inherit revision from a different goal", () => {
  const result = restore({
    type: "navigate",
    loaded: { goal: sessionGoal({ id: "selected", revision: 3 }), legacyQueueState: undefined },
    previousGoal: sessionGoal({ id: "previous", revision: 12 }),
    activationId: "fresh-activation",
    now: 50,
  });
  assert.equal(result.goal?.revision, 3);
});

test("startup restore policy preserves metadata, ownership, and tools admission stages", () => {
  assert.equal(
    restore({
      type: "startup-initial",
      restorePaused: true,
      reason: "startup",
      goalStatus: "active",
    }),
    "metadata_only",
  );
  assert.equal(
    restore({
      type: "startup-initial",
      restorePaused: true,
      reason: "reload",
      goalStatus: "active",
    }),
    "acquire_workflow",
  );
  assert.equal(restore({ type: "startup-workflow", acquired: false }), "workflow_conflict");
  assert.equal(restore({ type: "startup-workflow", acquired: true }), "admit_active");
  assert.equal(restore({ type: "startup-tools", available: false }), "pause_unavailable_tools");
  assert.equal(restore({ type: "startup-tools", available: true }), "continue_active");
});

test("startup pause checkpoints time and preserves stopped metadata and usage", () => {
  for (const metadataOnly of [false, true]) {
    for (const status of [
      "active",
      "paused",
      "blocked",
      "usage_limited",
      "budget_limited",
    ] as const) {
      const original = goal({ status, activeStartedAt: 1000, waiting: { reason: "waiting" } });
      const next = restore({
        type: "startup-pause",
        goal: original,
        now: 3000,
        metadataOnly,
        minimumTokensUsed: 700,
      });
      assert.equal(next.waiting, undefined);
      if (metadataOnly && status !== "active") {
        assert.deepEqual(next, { ...original, waiting: undefined });
      } else {
        assert.equal(next.status, "paused");
        assert.equal(next.updatedAt, 3000);
        assert.equal(next.tokensUsed, 700);
        assert.equal(next.timeUsedSeconds, 32);
        assert.equal(next.activeStartedAt, undefined);
      }
      assert.equal(original.tokensUsed, 500);
      assert.equal(original.status, status);
    }
  }
  assert.equal(
    restore({
      type: "startup-pause",
      goal: goal(),
      now: 3000,
      metadataOnly: true,
      minimumTokensUsed: 100,
    }).tokensUsed,
    500,
  );
});

test("stop-cause policy consumes raw stop facts and preserves retry classification facts", () => {
  assert.deepEqual(
    restore({
      type: "stop-cause",
      stopReason: "aborted",
      retryable: false,
      usageLimited: false,
      contextOverflow: false,
    }),
    { action: "pause", status: "paused" },
  );
  assert.deepEqual(
    restore({
      type: "stop-cause",
      stopReason: "aborted",
      selfAborted: true,
      retryable: false,
      usageLimited: false,
      contextOverflow: false,
    }),
    { action: "continue" },
  );
  assert.deepEqual(
    restore({
      type: "stop-cause",
      stopReason: "aborted",
      parentInterrupt: true,
      retryable: false,
      usageLimited: false,
      contextOverflow: false,
    }),
    { action: "continue" },
  );
  assert.deepEqual(
    restore({
      type: "stop-cause",
      stopReason: "error",
      errorMessage: "provider overloaded",
      retryable: true,
      usageLimited: false,
      contextOverflow: true,
    }),
    { action: "retry", recoveryKind: "compaction_retry" },
  );
  assert.deepEqual(
    restore({
      type: "stop-cause",
      stopReason: "error",
      errorMessage: "quota exhausted",
      retryable: false,
      usageLimited: true,
      contextOverflow: false,
    }),
    { action: "stop", status: "usage_limited" },
  );
  assert.deepEqual(
    restore({
      type: "stop-cause",
      stopReason: "error",
      errorMessage: "credentials invalid",
      retryable: false,
      usageLimited: false,
      contextOverflow: false,
    }),
    { action: "stop", status: "blocked" },
  );
  assert.deepEqual(
    restore({
      type: "stop-cause",
      stopReason: "stop",
      retryable: false,
      usageLimited: false,
      contextOverflow: false,
    }),
    { action: "continue" },
  );
});
