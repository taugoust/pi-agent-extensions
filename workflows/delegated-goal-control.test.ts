import assert from "node:assert/strict";
import { test } from "node:test";
import { initialState, step, type Event } from "./delegated-goal-machine.ts";
import type { DelegatedGoalEntry, DelegatedGoalRequest } from "./delegated-goals.ts";
import { mergeObservedMetadata } from "./delegated-goal-transitions.ts";
const base: DelegatedGoalEntry = {
  id: "goal",
  revision: 1,
  policyRevision: 1,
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
  action: "goals.complete",
  requestId: "r",
  expectedGoalId: "goal",
  expectedEntryRevision: 1,
  user_authorized: true,
  summary: "Implemented the requested changes and verified the automated test suite.",
};
function run(event: Event, ok = true) {
  const before = structuredClone(event);
  const result = step(initialState(), event);
  assert.deepEqual(event, before);
  assert.deepEqual(step(initialState(), event), result);
  assert.equal(result.ok, ok);
  if (!result.ok) return null;
  return result;
}
test("effect preparation uses observed preflight and exact child and writer identity", () => {
  const event = {
    type: "effect-prepare" as const,
    entry: base,
    request: { ...request, action: "goals.start" as const },
    runtimeEpoch: "runtime",
    available: false,
    reason: "Unavailable",
  };
  run(event, false);
  run({ ...event, reason: null }, false);
  assert.equal(run({ ...event, available: true })?.intent?.writerEpoch, "runtime");
  run({ ...event, request, available: false });
});
test("status and pause tolerate foreign review references", () => {
  const entry: DelegatedGoalEntry = {
    ...base,
    status: "active",
    child: { taskId: "task", childId: "child", jobId: "job", attempt: 2 },
  };
  const observed = {
    status: "active" as const,
    review: [
      {
        id: "00000000-0000-4000-8000-000000000001",
        goalId: "goal",
        taskId: "old-task",
        childId: "old-child",
        attempt: 1,
        at: 1,
        title: "Old review",
        role: "source" as const,
        kind: "link" as const,
        target: "https://example.com/old",
      },
    ],
  };
  const statusEntry = structuredClone(entry);
  assert.doesNotThrow(() => mergeObservedMetadata(statusEntry, observed));
  assert.deepEqual(statusEntry.review, []);
  const pauseEntry = structuredClone(entry);
  assert.doesNotThrow(() => mergeObservedMetadata(pauseEntry, observed));
  assert.deepEqual(pauseEntry.review, []);
  assert.equal(run({ type: "pause-observed", entry, observed })?.entry?.status, "active");
});
test("pending pause observation admission treats forbidden clear as unavailable evidence", () => {
  run({ type: "pause-observation-admission", entry: base, observed: { status: "cleared" } }, false);
  run({ type: "pause-observation-admission", entry: base, observed: { status: "blocked" } });
});
test("entry lifecycle gates preserve terminal authority and completion reconciliation", () => {
  assert.equal(
    run({
      type: "entry-gate",
      entry: { ...base, status: "complete" },
      request: { ...request, action: "goals.pause" },
    })?.directive,
    "noop",
  );
  run({ type: "entry-gate", entry: { ...base, status: "cleared" }, request }, false);
  assert.equal(
    run({ type: "entry-gate", entry: base, request: { ...request, action: "goals.pause" } })
      ?.directive,
    "noop",
  );
  assert.equal(run({ type: "entry-gate", entry: base, request })?.directive, "apply");
  assert.equal(
    run({
      type: "entry-gate",
      entry: { ...base, child: { taskId: "t", childId: "c", jobId: "j", attempt: 1 } },
      request: { ...request, action: "goals.resume" },
    })?.directive,
    "observe",
  );
  assert.equal(
    run({
      type: "entry-gate",
      entry: base,
      request,
      afterObservation: true,
      observed: { status: "complete" },
    })?.directive,
    "complete",
  );
  assert.equal(
    run({ type: "entry-revised", entry: base, action: "goals.tasks" })?.entry?.policyRevision,
    1,
  );
  assert.equal(
    run({ type: "entry-revised", entry: base, action: "goals.edit" })?.entry?.policyRevision,
    2,
  );
  const complete = run({
    type: "child-completed",
    entry: base,
    observed: { status: "complete" },
  })?.entry;
  assert.equal(complete?.status, "complete");
  assert.equal(complete?.revision, 2);
  assert.equal(
    run({ type: "pause-observed", entry: base, observed: null })?.entry?.status,
    "paused",
  );
  assert.equal(
    run({ type: "pause-observed", entry: base, observed: { summary: "Observed" } })?.entry?.summary,
    "Observed",
  );
});
test("parent completion requires inactivity, authority, summary and stopped proof", () => {
  run(
    { type: "completion-prepare", entry: { ...base, status: "active" }, request, canVerify: true },
    false,
  );
  run(
    {
      type: "completion-prepare",
      entry: base,
      request: { ...request, user_authorized: false },
      canVerify: true,
    },
    false,
  );
  run(
    {
      type: "completion-prepare",
      entry: base,
      request: { ...request, summary: "" },
      canVerify: true,
    },
    false,
  );
  const linked = { ...base, child: { taskId: "t", childId: "c", jobId: "j", attempt: 1 } };
  run({ type: "completion-prepare", entry: linked, request, canVerify: false }, false);
  assert.equal(
    run({ type: "completion-prepare", entry: linked, request, canVerify: true })?.verify,
    true,
  );
  assert.equal(
    run({ type: "completion-prepare", entry: base, request, canVerify: false })?.verify,
    false,
  );
  const entry = { ...base, tasks: [{ id: "t", text: "Work", status: "pending" as const }] };
  run({ type: "completion-prepare", entry, request, canVerify: true }, false);
  const override = { ...request, userOverride: true };
  run({ type: "completion-prepare", entry, request: override, canVerify: true });
  const completed = run({
    type: "completion-commit",
    entry,
    request: override,
    now: 123,
    storyIds: ["event"],
  })?.entry;
  assert.equal(completed?.status, "complete");
  assert.equal(completed?.tasks[0].status, "completed");
  assert.equal(completed?.story?.timeline[0].at, 123);
  const evidenced = { ...request, taskEvidence: [{ taskId: "t", evidence: request.summary! }] };
  run({ type: "completion-prepare", entry, request: evidenced, canVerify: true });
  assert.equal(
    run({ type: "completion-commit", entry, request: evidenced, now: 123, storyIds: ["event"] })
      ?.entry?.status,
    "complete",
  );
});
test("completion evidence rejects blockers, pending questions and malformed evidence", () => {
  const entry = { ...base, tasks: [{ id: "t", text: "Work", status: "pending" as const }] };
  for (const taskEvidence of [
    [{ taskId: "missing", evidence: "Verified" }],
    [{ taskId: "t", evidence: "" }],
    [
      { taskId: "t", evidence: "Verified" },
      { taskId: "t", evidence: "Verified" },
    ],
    [{ taskId: "t", evidence: "x".repeat(1001) }],
  ])
    run(
      { type: "completion-prepare", entry, request: { ...request, taskEvidence }, canVerify: true },
      false,
    );
  run(
    {
      type: "completion-prepare",
      entry,
      request: { ...request, taskEvidence: [{ taskId: "t", evidence: "x".repeat(50000) }] },
      canVerify: true,
    },
    false,
  );
  run(
    {
      type: "completion-commit",
      entry,
      request: { ...request, userOverride: true },
      now: 1,
      storyIds: [],
    },
    false,
  );
  run(
    {
      type: "completion-prepare",
      entry: {
        ...base,
        planning: {
          dependencies: [],
          blockers: [{ id: "b", at: 0, reason: "Blocked", evidence: "Proof" }],
        },
      },
      request,
      canVerify: true,
    },
    false,
  );
});
test("completion merge gate requires exact fresh passing PR checks", () => {
  const pr = {
    ref: "github.com/org/repo#1",
    url: "https://github.com/org/repo/pull/1",
    state: "merged" as const,
    ci: "green" as const,
    checkedAt: 1,
  };
  const entry = { ...base, prs: [pr] };
  run({ type: "completion-prepare", entry, request, canVerify: true }, false);
  run(
    {
      type: "completion-prepare",
      entry,
      request: { ...request, checkedPrs: { prs: [pr], checks: [] } },
      canVerify: true,
    },
    false,
  );
  const check = { command: "forge-pr check", verdict: "ok" as const, at: 1 };
  run(
    {
      type: "completion-prepare",
      entry,
      request: {
        ...request,
        checkedPrs: { prs: [pr], checks: [{ ...check, verdict: "pending" }] },
      },
      canVerify: true,
    },
    false,
  );
  assert.equal(
    run({
      type: "completion-prepare",
      entry,
      request: { ...request, checkedPrs: { prs: [pr], checks: [check] } },
      canVerify: true,
    })?.entry?.checks?.[0].verdict,
    "ok",
  );
});
test("clear and limit capabilities and explicit policy are reducer gates", () => {
  run({ type: "clear-prepare", entry: { ...base, status: "active" }, canVerify: true }, false);
  const linked = { ...base, child: { taskId: "t", childId: "c", jobId: "j", attempt: 1 } };
  run({ type: "clear-prepare", entry: linked, canVerify: false }, false);
  assert.equal(run({ type: "clear-prepare", entry: linked, canVerify: true })?.verify, true);
  assert.equal(run({ type: "clear-commit", entry: base })?.entry?.status, "cleared");
  run({ type: "limits-prepare", entry: base, request, available: true }, false);
  const limits = { ...request, tokenBudget: 100, continuationLimits: {} };
  run({ type: "limits-prepare", entry: linked, request: limits, available: false }, false);
  assert.equal(
    run({ type: "limits-prepare", entry: linked, request: limits, available: true })?.verify,
    true,
  );
  assert.equal(
    run({
      type: "limits-prepare",
      entry: base,
      request: { ...limits, tokenBudget: null },
      available: false,
    })?.entry?.tokenBudget,
    null,
  );
});
test("answer and review receipts cannot bypass identity or capability gates", () => {
  run({ type: "answer-prepare", entry: base, request, available: false }, false);
  run({ type: "answer-receipt", entry: base, observed: {} }, false);
  run({
    type: "answer-receipt",
    entry: base,
    observed: { story: { version: 1, timeline: [], activity: [], questions: [] } },
  });
  run({ type: "reference-prepare", entry: base, available: true }, false);
  const linked = { ...base, child: { taskId: "t", childId: "c", jobId: "j", attempt: 1 } };
  run({ type: "reference-prepare", entry: linked, available: false }, false);
  run({ type: "reference-prepare", entry: linked, available: true });
  const ref = {
    id: "00000000-0000-0000-0000-000000000001",
    goalId: "goal",
    taskId: "t",
    childId: "c",
    attempt: 1,
    title: "Evidence",
    role: "deliverable" as const,
    kind: "link" as const,
    at: 0,
    target: "https://example.com",
  };
  run({ type: "reference-receipt", entry: linked, reference: { ...ref, childId: "other" } }, false);
  assert.equal(
    run({ type: "reference-receipt", entry: linked, reference: ref })?.entry?.review?.length,
    1,
  );
  run(
    {
      type: "reference-prepare",
      entry: { ...linked, review: Array.from({ length: 16 }, () => ref) },
      available: true,
    },
    false,
  );
  const question = {
    id: "q",
    revision: 1,
    at: 0,
    workerEpoch: "epoch",
    status: "pending" as const,
    request: {
      kind: "questionnaire" as const,
      questions: [
        {
          id: "choice",
          prompt: "Choose",
          options: [{ value: "yes", label: "Yes" }],
          allowOther: false,
        },
      ],
    },
  };
  const answering = {
    ...linked,
    status: "active" as const,
    story: { version: 1 as const, timeline: [], activity: [], questions: [question] },
  };
  const answerRequest = {
    ...request,
    action: "goals.answer" as const,
    questionId: "q",
    questionRevision: 1,
    workerEpoch: "epoch",
    answer: {
      kind: "questionnaire" as const,
      cancelled: false,
      answers: [{ id: "choice", value: "yes", wasCustom: false }],
    },
  };
  assert.equal(
    run({ type: "answer-prepare", entry: answering, request: answerRequest, available: true })
      ?.reply?.workerEpoch,
    "epoch",
  );
  run(
    {
      type: "completion-prepare",
      entry: { ...answering, status: "paused" },
      request,
      canVerify: true,
    },
    false,
  );
  for (const changed of [
    { questionRevision: 2 },
    { workerEpoch: "old" },
    { questionId: "missing" },
  ])
    run(
      {
        type: "answer-prepare",
        entry: answering,
        request: { ...answerRequest, ...changed },
        available: true,
      },
      false,
    );
});
