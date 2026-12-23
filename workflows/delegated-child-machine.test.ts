import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BINDING,
  initialState,
  step,
  type Event,
  type State,
  type Observation,
} from "./delegated-child-machine.ts";

const id = "11111111-1111-4111-8111-111111111111";
const limits = { automaticTurns: 9, noProgressTurns: 8 };
const entry = {
  id,
  revision: 1,
  status: "paused",
  child: null,
  text: "Goal",
  brief: "Coordinator instructions",
  tokenBudget: null,
  tokensUsed: 7,
  automaticTurns: 3,
  noProgressTurns: 2,
  summary: null,
  waiting: null,
  tasks: [{ id: "task", text: "Check", status: "pending" }],
  continuationLimits: { automaticTurns: null, noProgressTurns: null },
  prs: [],
  checks: [],
} as const;
const goal = {
  id,
  activationId: "activation",
  progressId: "lineage",
  status: "paused",
  text: "Old",
  tokensUsed: 0,
  automaticModelTurns: 0,
  toolFreeRepeatCount: 0,
  tasks: [],
} as any;
const expected = { entryId: id, childGoalId: id, activationId: "activation" };
const initial = () => initialState("session", limits);
const bound = (): State => ({ ...initial(), binding: id, progressId: "lineage", phase: "stopped" });
const observation = (overrides: Partial<Observation> = {}): Observation => ({
  sessionId: "session",
  activeGoal: structuredClone(goal),
  branch: [],
  policyRevision: 4,
  ...overrides,
});
function transition(state: State, event: Event) {
  const before = structuredClone({ state, event });
  const result = step(state, event);
  assert.deepEqual({ state, event }, before, "step does not mutate its inputs");
  return result;
}
function accept(state: State, event: Event) {
  const result = transition(state, event);
  assert.equal("rejection" in result, false);
  if ("rejection" in result) throw new Error(result.rejection);
  return result;
}
function reject(state: State, event: Event, code: string) {
  const result = transition(state, event);
  assert.ok("rejection" in result);
  assert.equal(result.rejection, code);
  return result;
}
const bootstrap = (overrides = {}): Event => ({
  type: "bootstrap",
  observation: observation({ activeGoal: undefined }),
  entryId: id,
  idle: true,
  pending: false,
  ...overrides,
});
const resume = (overrides = {}): Event => ({
  type: "resume",
  observation: observation(),
  expected,
  entry: structuredClone(entry) as any,
  idle: true,
  pending: false,
  ...overrides,
});
const policy = (overrides = {}): Event => ({
  type: "limits",
  observation: observation(),
  expected,
  revision: 4,
  entry: structuredClone(entry) as any,
  ...overrides,
});

function completion() {
  const completed = { ...goal, status: "complete", activationId: "new" };
  return [
    {
      type: "custom_message",
      customType: "goal-contract",
      details: { state: "active", goalId: id, activationId: "new" },
    },
    {
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "call", name: "goal_complete", arguments: { summary: "Done" } },
        ],
      },
    },
    { type: "custom", customType: "goal-state", data: { goal: completed } },
    {
      type: "custom",
      customType: "goal-history",
      data: {
        id,
        progressId: "lineage",
        status: "completed",
        summary: "Done",
        endedAt: 12,
      },
    },
    {
      type: "message",
      message: {
        role: "toolResult",
        toolName: "goal_complete",
        toolCallId: "call",
        isError: false,
        details: { goal_id: id, summary: "Done" },
        content: [{ type: "text", text: "Goal complete: Done" }],
      },
    },
  ];
}

test("restore follows the latest valid branch binding and upgrades paused lineage", () => {
  assert.deepEqual(
    accept(initial(), { type: "restore", observation: observation() }).state,
    initial(),
  );
  const branch = [
    { type: "custom", customType: BINDING, data: { goalId: "old", progressId: "old" } },
    { type: "custom", customType: BINDING, data: { goalId: id } },
    { type: "message", customType: BINDING, data: { goalId: "ignored" } },
    { type: "custom", customType: BINDING, data: { goalId: 5 } },
  ];
  const restored = accept(initial(), { type: "restore", observation: observation({ branch }) });
  assert.equal(restored.state.phase, "stopped");
  assert.equal(restored.state.binding, id);
  assert.equal(restored.state.progressId, "lineage");
  assert.deepEqual(restored.effects, [
    { type: "recorder", goalId: id },
    { type: "binding", goalId: id, progressId: "lineage" },
  ]);
  branch[1].data = { goalId: id, progressId: "lineage" };
  assert.equal(
    accept(initial(), { type: "restore", observation: observation({ branch }) }).effects.length,
    1,
  );
  assert.equal(
    accept(initial(), {
      type: "restore",
      observation: observation({ branch, activeGoal: undefined }),
    }).state.phase,
    "bound",
  );
  assert.equal(
    accept(initial(), {
      type: "restore",
      observation: observation({ branch, activeGoal: { ...goal, status: "active" } }),
    }).state.phase,
    "active",
  );
  const mismatch = reject(
    initial(),
    {
      type: "restore",
      observation: observation({ branch, activeGoal: { ...goal, progressId: "foreign" } }),
    },
    "lineage",
  );
  assert.equal(mismatch.state.phase, "rebind_required");
});

test("owner requests reject stale sessions, binding, goal, activation and lineage", () => {
  const events: Event[] = [
    { type: "current", observation: observation(), expected },
    { type: "snapshot", observation: observation(), expected },
    { type: "activity", observation: observation(), expected },
    { type: "pause", observation: observation(), expected },
    policy(),
    resume(),
  ];
  for (const event of events) {
    reject({ ...bound(), phase: "closed" }, event, "stale");
    reject(
      bound(),
      { ...event, observation: observation({ sessionId: "replacement" }) } as Event,
      "stale",
    );
    reject({ ...bound(), binding: "foreign" }, event, "ownership");
    reject(
      bound(),
      { ...event, observation: observation({ activeGoal: { ...goal, id: "foreign" } }) } as Event,
      "identity",
    );
    reject(
      bound(),
      {
        ...event,
        observation: observation({ activeGoal: { ...goal, activationId: "foreign" } }),
      } as Event,
      "activation",
    );
    const result = reject(
      bound(),
      {
        ...event,
        observation: observation({
          activeGoal: { ...goal, progressId: "foreign" },
        }),
      } as Event,
      "lineage",
    );
    assert.equal(result.state.phase, "rebind_required");
    assert.equal(
      accept(result.state, { type: "current", observation: observation(), expected }).state.phase,
      "stopped",
    );
  }
  reject(
    bound(),
    { type: "current", observation: observation({ activeGoal: undefined }), expected },
    "identity",
  );
  assert.equal(
    accept(bound(), {
      type: "current",
      observation: observation({
        activeGoal: { ...goal, activationId: undefined },
      }),
      expected: { ...expected, activationId: id },
    }).state.phase,
    "stopped",
  );
  accept(bound(), {
    type: "current",
    observation: observation({
      activeGoal: { ...goal, activationId: undefined },
      branch: completion(),
    }),
    expected: { ...expected, activationId: "new" },
  });
  const legacy = { ...goal, progressId: undefined };
  accept(
    { ...bound(), progressId: id },
    { type: "current", observation: observation({ activeGoal: legacy }) },
  );
  accept(bound(), { type: "activity", observation: observation() });
});

test("bootstrap binds an idle child and prepares recorder and lineage before dispatch", () => {
  accept(initial(), bootstrap());
  reject(bound(), bootstrap({ entryId: "foreign" }), "foreign-binding");
  reject(bound(), bootstrap(), "already-bound");
  reject(initial(), bootstrap({ observation: observation() }), "existing-goal");
  reject(initial(), bootstrap({ idle: false }), "busy");
  reject(initial(), bootstrap({ pending: true }), "busy");
  const binding = accept(initial(), { type: "bound", entryId: id });
  assert.equal(binding.state.phase, "activating");
  assert.deepEqual(binding.effects, [
    { type: "recorder", goalId: id },
    { type: "limits", limits },
  ]);
  const prepared = accept(binding.state, {
    type: "prepare",
    goal: { ...goal, id: "engine" },
    entry: entry as any,
  });
  assert.equal(prepared.state.activatedGoalId, id);
  assert.equal(prepared.state.progressId, "lineage");
  assert.deepEqual(prepared.goal, {
    ...goal,
    brief: entry.brief,
    tokensUsed: 7,
    automaticModelTurns: 3,
    toolFreeRepeatCount: 2,
    tasks: entry.tasks,
    prs: [],
    checks: [],
  });
  assert.deepEqual(prepared.effects, [{ type: "binding", goalId: id, progressId: "lineage" }]);
  reject(
    bound(),
    { type: "prepare", goal: { ...goal, progressId: "foreign" }, entry: entry as any },
    "lineage",
  );
  const legacy = accept(binding.state, {
    type: "prepare",
    goal: { ...goal, progressId: undefined },
    entry: entry as any,
  });
  assert.equal(legacy.state.progressId, id);
  assert.equal(
    accept(prepared.state, { type: "prepare", goal, entry: entry as any }).effects.length,
    0,
  );
  const optional = { ...entry, prs: undefined, checks: undefined };
  assert.deepEqual(
    accept(binding.state, { type: "prepare", goal, entry: optional as any }).goal?.prs,
    [],
  );
});

test("activation results require matching running or verified complete execution", () => {
  const state = { ...bound(), activatedGoalId: id, phase: "activating" as const };
  const running = observation({ activeGoal: { ...goal, status: "active" } });
  assert.equal(
    accept(state, { type: "activation-result", observation: running }).state.phase,
    "active",
  );
  reject(bound(), { type: "activation-result", observation: running }, "activation-failed");
  reject(
    { ...state, activatedGoalId: "foreign" },
    { type: "activation-result", observation: running },
    "activation-failed",
  );
  reject(state, { type: "activation-result", observation: observation() }, "activation-failed");
  reject(
    state,
    { type: "activation-result", observation: observation({ activeGoal: undefined }) },
    "activation-failed",
  );
  accept(state, {
    type: "activation-result",
    observation: observation({ activeGoal: undefined, branch: completion() }),
  });
  reject(
    { ...state, phase: "closed" },
    { type: "activation-result", observation: running },
    "stale",
  );
});

test("pause serial effects and post-command results distinguish running from stopped", () => {
  const state = bound();
  const paused = accept(state, { type: "pause", observation: observation(), expected });
  assert.equal(paused.state.phase, "pausing");
  assert.deepEqual(paused.effects, []);
  const active = observation({ activeGoal: { ...goal, status: "active" } });
  assert.deepEqual(accept(state, { type: "pause", observation: active, expected }).effects, [
    { type: "pause" },
  ]);
  reject(paused.state, { type: "pause-result", observation: active }, "pause-failed");
  assert.equal(
    accept(paused.state, { type: "pause-result", observation: observation() }).state.phase,
    "stopped",
  );
  assert.equal(
    accept(paused.state, {
      type: "pause-result",
      observation: observation({ activeGoal: undefined }),
    }).state.phase,
    "bound",
  );
});

test("limit policy validation, acknowledgment and failure preserve confirmed policy", () => {
  reject(bound(), policy({ entry: { ...entry, id: "foreign" } }), "foreign-policy");
  reject(bound(), policy({ entry: { ...entry, tokenBudget: -1 } }), "invalid-metadata");
  reject(bound(), policy({ revision: 3 }), "policy-changed");
  const admitted = accept(bound(), policy());
  assert.deepEqual(admitted.effects, [{ type: "limits", limits: entry.continuationLimits }]);
  assert.deepEqual(admitted.state.confirmedLimits, limits);
  const confirmed = accept(admitted.state, {
    type: "limits-result",
    limits: entry.continuationLimits,
  });
  assert.deepEqual(confirmed.state.confirmedLimits, entry.continuationLimits);
  assert.deepEqual(
    accept(confirmed.state, { type: "confirmed-limits" }).effects,
    confirmed.effects,
  );
  const failed = accept(admitted.state, { type: "operation-failed", observation: observation() });
  assert.deepEqual(failed.state.confirmedLimits, limits);
  assert.equal(failed.state.phase, "stopped");
  assert.equal(
    accept(
      { ...bound(), phase: "closed" },
      { type: "operation-failed", observation: observation() },
    ).state.phase,
    "closed",
  );
});

test("resume admission checks metadata and idle state without creating another engine", () => {
  reject(bound(), resume({ idle: false }), "busy");
  reject(bound(), resume({ pending: true }), "busy");
  reject(
    bound(),
    resume({ observation: observation({ activeGoal: { ...goal, status: "active" } }) }),
    "already-active",
  );
  reject(bound(), resume({ entry: undefined }), "missing-metadata");
  reject(bound(), resume({ entry: { ...entry, id: "foreign" } }), "foreign-metadata");
  reject(bound(), resume({ entry: { ...entry, tokenBudget: -1 } }), "invalid-metadata");
  reject(
    bound(),
    resume({
      observation: observation({ activeGoal: undefined, branch: completion() }),
      expected: { ...expected, activationId: "new" },
    }),
    "missing-goal",
  );
  const admitted = accept(bound(), resume());
  assert.equal(admitted.state.phase, "activating");
  assert.deepEqual(admitted.state.resume, {
    goalId: id,
    activationId: "activation",
    progressId: "lineage",
  });
  assert.deepEqual(admitted.goal, {
    ...goal,
    tasks: entry.tasks,
    text: entry.text,
    brief: entry.brief,
    tokenBudget: undefined,
    tokenBudgetExplicit: false,
    continuationLimits: entry.continuationLimits,
    prs: [],
    checks: [],
  });
  assert.deepEqual(admitted.effects, []);
  const finite = accept(
    bound(),
    resume({ entry: { ...entry, tokenBudget: 10, prs: undefined, checks: undefined } }),
  );
  assert.equal(finite.goal?.tokenBudgetExplicit, true);
  assert.equal(finite.goal?.tokenBudget, 10);
  const legacyEntry = { ...entry } as any;
  delete legacyEntry.brief;
  assert.equal(accept(bound(), resume({ entry: legacyEntry })).goal?.brief, undefined);
});

test("resume result fences unchanged activation, lineage, identity and stopped dispatch", () => {
  const state = accept(bound(), resume()).state;
  const running = observation({ activeGoal: { ...goal, status: "active", activationId: "new" } });
  const result = accept(state, { type: "resume-result", observation: running });
  assert.equal(result.state.phase, "active");
  assert.equal(result.state.resume, undefined);
  reject(bound(), { type: "resume-result", observation: running }, "resume-failed");
  reject(
    { ...state, progressId: undefined, resume: { ...state.resume!, progressId: undefined } },
    { type: "resume-result", observation: running },
    "resume-failed",
  );
  reject(
    { ...state, resume: { ...state.resume!, progressId: "foreign" } },
    { type: "resume-result", observation: running },
    "resume-failed",
  );
  reject(
    state,
    {
      type: "resume-result",
      observation: observation({
        activeGoal: { ...goal, status: "active" },
      }),
    },
    "resume-failed",
  );
  reject(
    state,
    {
      type: "resume-result",
      observation: observation({
        activeGoal: { ...goal, activationId: "new" },
      }),
    },
    "resume-failed",
  );
  reject(
    state,
    {
      type: "resume-result",
      observation: observation({
        activeGoal: { ...goal, id: "foreign", status: "active", activationId: "new" },
      }),
    },
    "resume-failed",
  );
  reject(
    state,
    { type: "resume-result", observation: observation({ activeGoal: undefined }) },
    "resume-failed",
  );
  reject({ ...state, phase: "closed" }, { type: "resume-result", observation: running }, "stale");
  accept(state, {
    type: "resume-result",
    observation: observation({ activeGoal: undefined, branch: completion() }),
  });
});

test("snapshot and story observation retain distinct shutdown behavior", () => {
  const retained = observation({ activeGoal: undefined, branch: completion() });
  const snapshot = accept(bound(), { type: "snapshot", observation: retained });
  assert.equal(snapshot.goal?.status, "complete");
  assert.deepEqual(snapshot.effects, [
    { type: "record", at: 12 },
    { type: "tasks", goal: snapshot.goal },
  ]);
  assert.equal(accept(initial(), { type: "snapshot", observation: retained }).goal, undefined);
  const noTime = completion();
  noTime[3].data!.endedAt = undefined;
  assert.deepEqual(
    accept(bound(), { type: "snapshot", observation: { ...retained, branch: noTime } }).effects.map(
      (effect) => effect.type,
    ),
    ["tasks"],
  );
  assert.equal(
    accept(bound(), { type: "snapshot", observation: observation() }).completed,
    undefined,
  );
  const closed = accept(bound(), { type: "shutdown" }).state;
  assert.equal(closed.phase, "closed");
  assert.equal(accept(closed, { type: "shutdown" }).state.phase, "closed");
  reject(closed, { type: "snapshot", observation: retained }, "stale");
  const story = accept(closed, { type: "story", observation: retained, at: 12 });
  assert.equal(story.goal?.status, "complete");
  assert.deepEqual(story.effects, [{ type: "observe", goal: story.goal, at: 12 }]);
  assert.equal(
    accept(initial(), { type: "story", observation: observation({ activeGoal: undefined }) }).goal,
    undefined,
  );
});

test("snapshot views select only matching terminal evidence and normalize optional fields", () => {
  assert.equal(accept(bound(), { type: "view", tasks: [] }).view, null);
  const view = (overrides = {}) =>
    accept(bound(), {
      type: "view",
      goal,
      tasks: entry.tasks as any,
      ...overrides,
    }).view!;
  assert.deepEqual(view(), {
    status: "paused",
    tasks: entry.tasks,
    tokensUsed: 0,
    automaticTurns: 0,
    noProgressTurns: 0,
    summary: null,
    waiting: null,
    prs: [],
    checks: [],
    diagnostics: { waitDeadline: null, lastTaskUpdateAt: null, lastWake: null, lastBlocker: null },
  });
  assert.equal(
    view({ terminal: { goalId: id, summary: "Summary", reason: "Reason" } }).summary,
    "Summary",
  );
  assert.equal(view({ terminal: { goalId: id, reason: "Reason" } }).summary, "Reason");
  assert.equal(view({ terminal: { goalId: "foreign", summary: "Foreign" } }).summary, null);
  assert.equal(view({ terminal: { goalId: id } }).summary, null);
  assert.equal(
    view({ completed: { summary: "Completed" }, terminal: { goalId: id, summary: "Terminal" } })
      .summary,
    "Completed",
  );
  const details = {
    ...goal,
    waiting: { reason: "waiting", resumeAt: 12 },
    lastTaskUpdateAt: 5,
    lastWake: { at: 1 },
    lastBlocker: { at: 2 },
    prs: [1],
    checks: [2],
  };
  assert.deepEqual(view({ goal: details }).diagnostics, {
    waitDeadline: 12,
    lastTaskUpdateAt: 5,
    lastWake: details.lastWake,
    lastBlocker: details.lastBlocker,
  });
  assert.deepEqual(view({ goal: details }).prs, [1]);
  assert.deepEqual(view({ goal: details }).checks, [2]);
  assert.equal(view({ goal: details }).waiting, "waiting");
});

test("context updates and activation liveness checks do not transfer session ownership", () => {
  assert.equal(accept(bound(), { type: "context", sessionId: "session" }).allowed, true);
  assert.equal(accept(bound(), { type: "context", sessionId: "foreign" }).allowed, false);
  assert.equal(accept(bound(), { type: "still-open" }).allowed, true);
  const closed = { ...bound(), phase: "closed" as const };
  assert.equal(accept(closed, { type: "context", sessionId: "session" }).allowed, false);
  assert.equal(accept(closed, { type: "still-open" }).allowed, false);
});
