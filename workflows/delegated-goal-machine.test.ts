import assert from "node:assert/strict";
import { test } from "node:test";
import { initialState, step, type State, type Event } from "./delegated-goal-machine.ts";
import type {
  DelegatedGoalEntry,
  DelegatedGoalRequest,
  DelegatedGoals,
} from "./delegated-goals.ts";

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
  rejected(state, { type: "admit", request });
  for (const phase of ["in_flight", "committed", "retryable", "unresolved"] as const) {
    state = accepted(state, { type: "effect", entryId: "goal", phase });
    assert.equal(state.intents[0].phase, phase);
  }
  rejected(state, { type: "effect", entryId: "other", phase: "committed" });
  state = accepted(state, { type: "restore", intents: [{ ...intent, action: "goals.pause" }] });
  assert.equal(state.intents[0].phase, "unresolved");
  const pause = { ...request, action: "goals.pause" as const };
  rejected(state, { type: "admit", request: pause });
  state = accepted(state, { type: "retryable-pauses", entryIds: ["goal"] });
  accepted(state, { type: "admit", request: pause });
  rejected(state, { type: "admit", request });
  state = accepted(state, { type: "release", entryId: "goal" });
  accepted(state, { type: "admit", request });
});
test("start preflight no-effect clears intent while unknown outcomes stay blocked", () => {
  const prepared = accepted(initialState(), { type: "prepare", intent });
  const inFlight = accepted(prepared, { type: "effect", entryId: "goal", phase: "in_flight" });
  const cleared = step(inFlight, { type: "effect-outcome", entryId: "goal", noEffect: true });
  assert.equal(cleared.ok, true);
  if (!cleared.ok) throw new Error("Certified no-effect rejected");
  assert.deepEqual(cleared.state.intents, []);
  assert.equal(cleared.journalChanged, true);
  assert.equal(step(cleared.state, { type: "admit", request }).ok, true);

  const unknown = step(inFlight, { type: "effect-outcome", entryId: "goal", noEffect: false });
  assert.equal(unknown.ok, true);
  if (!unknown.ok) throw new Error("Unknown outcome rejected");
  assert.equal(unknown.state.intents[0].phase, "unresolved");
  assert.equal(step(unknown.state, { type: "admit", request }).ok, false);
});
test("verified process stop pauses only the matching assigned Goal and records provenance", () => {
  const active = {
    ...entry,
    status: "active" as const,
    child: { taskId: "task", childId: "child", jobId: "job", attempt: 2 },
    waiting: "question",
  };
  const proof = {
    sessionId: "parent",
    entryId: active.id,
    taskId: "task",
    childId: "child",
    jobId: "job",
    attempt: 2,
    workerEpoch: "epoch",
    paneId: "%8",
    panePid: 808,
    processToken: "808:12345",
    processBootId: "boot-id",
    processPidNamespace: "pid:[4026531836]",
    stoppedAt: new Date(0).toISOString(),
  };
  const result = step(initialState(), {
    type: "stopped-pause",
    entry: active,
    proof,
    at: 1,
  });
  assert.equal(result.ok, true);
  if (!result.ok) throw new Error(result.reason);
  assert.equal(result.entry?.status, "paused");
  assert.deepEqual(result.entry?.stopProof, proof);
  for (const invalid of [
    { ...proof, childId: "other" },
    { ...proof, panePid: 809 },
    { ...proof, processBootId: "" },
  ])
    assert.equal(
      step(initialState(), { type: "stopped-pause", entry: active, proof: invalid, at: 1 }).ok,
      false,
    );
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
test("start of a once-started Goal is refused with its own reason", () => {
  const state = initialState();
  const linked = { ...entry, child: { taskId: "t", childId: "c", jobId: "j", attempt: 1 } };
  const restarted = step(state, { type: "launch", action: "goals.start", entry: linked });
  const active = step(state, {
    type: "launch",
    action: "goals.start",
    entry: { ...entry, status: "active" },
  });
  assert.equal(restarted.ok, false);
  assert.equal(active.ok, false);
  if (restarted.ok || active.ok) throw new Error("Accepted");
  assert.notEqual(restarted.reason, active.reason);
  assert.equal(step(state, { type: "launch", action: "goals.resume", entry: linked }).ok, true);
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

test("pure registry mutation events use supplied IDs and timestamps", () => {
  const state = initialState();
  const registry: DelegatedGoals = { version: 1, revision: 4, entries: [] };
  const request: DelegatedGoalRequest = {
    action: "goals.create",
    requestId: "create",
    expectedGoalId: null,
    objective: "deterministic goal",
    initialTasks: ["check output"],
  };
  const created = step(state, {
    type: "create-entry",
    registry,
    request,
    facts: {
      ids: [
        "00000000-0000-4000-8000-000000000010",
        "00000000-0000-4000-8000-000000000011",
        "00000000-0000-4000-8000-000000000012",
      ],
      now: 123,
    },
  });
  assert.equal(created.ok, true);
  if (!created.ok || !created.registry || !created.entry) throw new Error("Create rejected");
  assert.equal(created.registry.entries[0].id, "00000000-0000-4000-8000-000000000010");
  assert.equal(created.entry.tasks[0].id, "00000000-0000-4000-8000-000000000012");
  assert.deepEqual(registry.entries, []);
  accepted(state, { type: "validate-registry", registry: created.registry });
  rejected(state, {
    type: "validate-registry",
    registry: { ...created.registry, revision: -1 },
  });
  rejected(state, {
    type: "validate-request",
    request: { ...request, unexpected: true } as DelegatedGoalRequest,
  });
  accepted(state, { type: "validate-request", request });

  const addTask = step(state, {
    type: "apply-entry-action",
    entry: created.entry,
    request: {
      action: "goals.add_task",
      requestId: "add",
      expectedGoalId: created.entry.id,
      text: "second task",
    },
    facts: { ids: ["00000000-0000-4000-8000-000000000013"], now: 124 },
  });
  assert.equal(addTask.ok, true);
  if (!addTask.ok || !addTask.entry) throw new Error("Task mutation rejected");
  assert.equal(addTask.entry.tasks[1].id, "00000000-0000-4000-8000-000000000013");
  const edited = step(state, {
    type: "apply-entry-action",
    entry: addTask.entry,
    request: {
      action: "goals.edit",
      requestId: "edit",
      expectedGoalId: created.entry.id,
      objective: "edited objective",
    },
    facts: { ids: [], now: 126 },
  });
  assert.equal(edited.ok, true);
  if (!edited.ok || !edited.entry) throw new Error("Metadata edit rejected");
  assert.equal(edited.entry.text, "edited objective");
  const planned = step(state, {
    type: "apply-entry-action",
    entry: edited.entry,
    request: {
      action: "goals.dependencies",
      requestId: "dependencies",
      expectedGoalId: created.entry.id,
      taskId: edited.entry.tasks[0].id,
      waitsFor: [edited.entry.tasks[1].id],
    },
    facts: { ids: [], now: 127 },
  });
  assert.equal(planned.ok, true);
  if (!planned.ok || !planned.entry) throw new Error("Planning mutation rejected");
  assert.deepEqual(planned.entry.planning?.dependencies, [
    { taskId: edited.entry.tasks[0].id, waitsFor: [edited.entry.tasks[1].id] },
  ]);
  const blocked = step(state, {
    type: "apply-entry-action",
    entry: planned.entry,
    request: {
      action: "goals.blocker.add",
      requestId: "blocker",
      expectedGoalId: created.entry.id,
      blockerReason: "waiting",
      blockerEvidence: "external dependency",
    },
    facts: { ids: ["00000000-0000-4000-8000-000000000015"], now: 128 },
  });
  assert.equal(blocked.ok, true);
  if (!blocked.ok || !blocked.entry) throw new Error("Blocker add rejected");
  assert.equal(blocked.entry.planning?.blockers[0].id, "00000000-0000-4000-8000-000000000015");
  assert.equal(blocked.entry.planning?.blockers[0].at, 128);
  const unblocked = step(state, {
    type: "apply-entry-action",
    entry: blocked.entry,
    request: {
      action: "goals.blocker.clear",
      requestId: "clear-blocker",
      expectedGoalId: created.entry.id,
      blockerId: "00000000-0000-4000-8000-000000000015",
    },
    facts: { ids: [], now: 130 },
  });
  assert.equal(unblocked.ok, true);
  if (!unblocked.ok || !unblocked.entry) throw new Error("Blocker clear rejected");
  assert.equal(unblocked.entry.planning?.blockers[0].clearedAt, 130);
  const checklist = step(state, {
    type: "apply-entry-action",
    entry: unblocked.entry,
    request: {
      action: "goals.tasks",
      requestId: "checklist",
      expectedGoalId: created.entry.id,
      taskEdits: [{ text: "third task" }],
    },
    facts: { ids: ["00000000-0000-4000-8000-000000000016"], now: 131 },
  });
  assert.equal(checklist.ok, true);
  if (!checklist.ok || !checklist.entry) throw new Error("Checklist mutation rejected");
  assert.equal(checklist.entry.tasks[2].id, "00000000-0000-4000-8000-000000000016");
  const recorded = step(state, {
    type: "record-entry-event",
    entry: addTask.entry,
    request: {
      action: "goals.add_task",
      requestId: "add",
      expectedGoalId: created.entry.id,
      text: "second task",
    },
    id: "00000000-0000-4000-8000-000000000014",
    now: 125,
  });
  assert.equal(recorded.ok, true);
  if (!recorded.ok || !recorded.entry) throw new Error("Story event rejected");
  assert.deepEqual(recorded.entry.story?.timeline.at(-1), {
    id: "00000000-0000-4000-8000-000000000014",
    at: 125,
    kind: "task",
    text: "Task added: second task",
  });
  const revision = step(state, { type: "registry-revision", registry: created.registry });
  assert.equal(revision.ok, true);
  if (!revision.ok || !revision.registry) throw new Error("Revision rejected");
  assert.equal(revision.registry.revision, 5);
  const failedLaunch = step(state, {
    type: "launch-failed",
    registry: created.registry,
    entryId: created.entry.id,
    child: { taskId: "task", childId: "child", jobId: "job", attempt: 1 },
  });
  assert.equal(failedLaunch.ok, true);
  if (!failedLaunch.ok || !failedLaunch.registry) throw new Error("Launch failure rejected");
  assert.equal(failedLaunch.registry.entries[0].revision, created.entry.revision + 1);
  assert.equal(failedLaunch.registry.revision, created.registry.revision + 1);
  rejected(state, {
    type: "launch-failed",
    registry: created.registry,
    entryId: "missing",
    child: { taskId: "task", childId: "child", jobId: "job", attempt: 1 },
  });
  const noFailure = step(state, {
    type: "launch-failure-check",
    action: "goals.pause",
    registry: created.registry,
    entryId: created.entry.id,
  });
  assert.equal(noFailure.ok, true);
  if (!noFailure.ok) throw new Error("Ordinary failure check rejected");
  assert.equal(noFailure.persist, false);
  rejected(state, {
    type: "launch-failure-check",
    action: "goals.start",
    registry: created.registry,
    entryId: "missing",
    child: { taskId: "task", childId: "child", jobId: "job", attempt: 1 },
  });
});

test("pure mutation event rejections are explicit and leave inputs untouched", () => {
  const state = initialState();
  const registry: DelegatedGoals = { version: 1, revision: 2, entries: [] };
  const createRequest: DelegatedGoalRequest = {
    action: "goals.create",
    requestId: "create",
    expectedGoalId: null,
    objective: "deterministic goal",
  };
  const create = (
    request: DelegatedGoalRequest,
    target = registry,
    ids = ["00000000-0000-4000-8000-000000000020", "00000000-0000-4000-8000-000000000021"],
  ): Event => ({
    type: "create-entry",
    registry: target,
    request,
    facts: { ids, now: 1 },
  });
  rejected(state, create({ ...createRequest, expectedGoalId: "not-null" }));
  rejected(state, create({ ...createRequest, expectedEntryRevision: 1 }));
  rejected(state, create({ ...createRequest, expectedRegistryRevision: 3 }));
  rejected(state, create({ ...createRequest, objective: "  " }));
  rejected(state, create({ ...createRequest, tokenBudget: 0 }));
  rejected(
    state,
    create({ ...createRequest, initialTasks: [{ text: "bad", status: "unknown" }] } as any),
  );
  rejected(state, create({ ...createRequest, initialPrs: { prs: [{}], checks: [] } } as any));
  rejected(state, create(createRequest, registry, []));
  const full = {
    ...registry,
    entries: Array.from({ length: 1000 }, (_, index) => ({
      ...entry,
      id: `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`,
    })),
  };
  rejected(state, create(createRequest, full));

  const validEntry = {
    ...entry,
    text: "Goal",
    tasks: [
      { id: "task-a", text: "first task", status: "pending" as const },
      { id: "task-b", text: "second task", status: "pending" as const },
    ],
  };
  const mutation = (
    request: DelegatedGoalRequest,
    target = validEntry,
    ids: string[] = [],
  ): Event => ({
    type: "apply-entry-action",
    entry: target,
    request,
    facts: { ids, now: 10 },
  });
  rejected(
    state,
    mutation({ action: "goals.edit", requestId: "edit", expectedGoalId: entry.id, objective: "" }),
  );
  rejected(
    state,
    mutation(
      {
        action: "goals.edit",
        requestId: "edit",
        expectedGoalId: entry.id,
        objective: "x",
        tokenBudget: null,
      },
      { ...validEntry, status: "active" },
    ),
  );
  rejected(
    state,
    mutation(
      { action: "goals.add_task", requestId: "add", expectedGoalId: entry.id, text: "" },
      validEntry,
      ["new-id"],
    ),
  );
  rejected(
    state,
    mutation(
      { action: "goals.add_task", requestId: "add", expectedGoalId: entry.id, text: "first task" },
      validEntry,
      ["new-id"],
    ),
  );
  rejected(
    state,
    mutation({
      action: "goals.tasks",
      requestId: "tasks",
      expectedGoalId: entry.id,
      taskEdits: [],
      removeTaskIds: [],
    }),
  );
  const planning = step(
    state,
    mutation({
      action: "goals.dependencies",
      requestId: "edge",
      expectedGoalId: entry.id,
      taskId: "task-a",
      waitsFor: ["task-b"],
    }),
  );
  assert.equal(planning.ok, true);
  if (!planning.ok || !planning.entry) throw new Error("Valid dependency rejected");
  rejected(
    state,
    mutation(
      {
        action: "goals.dependencies",
        requestId: "cycle",
        expectedGoalId: entry.id,
        taskId: "task-b",
        waitsFor: ["task-a"],
      },
      planning.entry,
    ),
  );
  rejected(
    state,
    mutation(
      {
        action: "goals.blocker.add",
        requestId: "blocker",
        expectedGoalId: entry.id,
        blockerReason: "",
        blockerEvidence: "evidence",
      },
      validEntry,
      ["00000000-0000-4000-8000-000000000030"],
    ),
  );
  rejected(
    state,
    mutation({
      action: "goals.blocker.clear",
      requestId: "clear",
      expectedGoalId: entry.id,
      blockerId: "missing",
    }),
  );
  rejected(state, {
    type: "record-entry-event",
    entry: validEntry,
    request: { action: "unknown" } as DelegatedGoalRequest,
    id: "event",
    now: 1,
  });
});
