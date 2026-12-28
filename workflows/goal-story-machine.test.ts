import { test } from "node:test";
import assert from "node:assert/strict";
import {
  emptyGoalStory,
  initialState,
  step,
  GOAL_STORY_ENTRY,
  type State,
  type Event,
  type Observation,
} from "./goal-story-machine.ts";
import type { GoalStory, GoalQuestion, GoalTimelineEvent } from "./goal-story-contract.ts";

const observation: Observation = {
  status: "active",
  tasks: [{ id: "t", text: "Check", status: "pending" }],
};
function accepted(state: State, event: Event) {
  const before = structuredClone({ state, event });
  const result = step(state, event);
  assert.deepEqual({ state, event }, before, "step does not mutate its inputs");
  if ("rejection" in result) assert.fail(result.rejection);
  assert.deepEqual(step(state, event), result, "step is deterministic");
  return result;
}
function rejected(state: State, event: Event) {
  const before = structuredClone({ state, event });
  const result = step(state, event);
  assert.ok("rejection" in result);
  assert.equal(typeof result.rejection, "string");
  assert.deepEqual({ state, event }, before, "rejection leaves inputs unchanged");
}
function state(story: GoalStory = emptyGoalStory()) {
  return initialState("g", story);
}
function entry(data: object, customType = GOAL_STORY_ENTRY) {
  return { type: "custom", customType, data: { entryId: "g", ...data } };
}
function timeline(id: string, at = 1): GoalTimelineEvent {
  return { id, at, kind: "edited", text: id };
}
function question(id: string, status: GoalQuestion["status"] = "pending"): GoalQuestion {
  return {
    id,
    revision: 1,
    at: 1,
    workerEpoch: "epoch",
    status,
    request: {
      kind: "questionnaire",
      questions: [
        { id: "q", prompt: "Choose", options: [{ value: "a", label: "A" }], allowOther: false },
      ],
    },
    ...(status === "cancelled" ? { answeredAt: 2 } : {}),
  };
}
function observe(previous: Observation | undefined, next: Observation, ids = ["a", "b", "c"]) {
  return accepted({ ...state(), previous }, { type: "observe", observation: next, at: 10, ids });
}

test("recorder restore filters lineage and entries and replaces metadata at each snapshot", () => {
  const story = { ...emptyGoalStory(), timeline: [timeline("saved")] };
  const branch = [
    entry({ story, previous: observation, notifications: ["old"] }),
    entry({ story: undefined, notifications: ["new", "new"] }),
    { ...entry({ story: {} }), type: "message" },
    entry({ story: {} }, "foreign"),
    entry({ entryId: "other", story: {} }),
  ];
  const result = accepted(state(), { type: "restore", branch, source: "recorder" });
  assert.deepEqual(result.state.story, story);
  assert.equal(result.state.previous, undefined);
  assert.deepEqual(result.state.notifications, ["new"]);
  assert.equal(result.persist, false);
  const restored = accepted(state(), {
    type: "restore",
    branch: [entry({ story, previous: observation, notifications: ["old"] })],
    source: "recorder",
  });
  assert.deepEqual(restored.state.previous, observation);
  rejected(state(), { type: "restore", branch: [entry({ story: {} })], source: "recorder" });
});

test("history restore preserves absence and overlays the latest question coverage", () => {
  const read = (branch: unknown[]) =>
    accepted(initialState("g"), { type: "restore", branch, source: "history" });
  assert.equal(read([]).state.story, undefined);
  assert.equal(read([entry({})]).state.story, undefined);
  const story = emptyGoalStory();
  story.coverage!.questionsTruncated = true;
  assert.deepEqual(read([entry({ story })]).state.story, story);
  for (const truncated of [true, false, undefined]) {
    const result = read([
      entry({ questions: [question("old")], truncated: true }, "delegated-goal-questions-v1"),
      entry({ story }),
      entry({ questions: [], truncated }, "delegated-goal-questions-v1"),
    ]);
    assert.deepEqual(result.state.story?.questions, []);
    assert.equal(result.state.story?.coverage?.questionsTruncated, truncated);
    assert.equal(result.state.story?.coverage?.timelineTruncated, false);
  }
  assert.deepEqual(
    read([entry({ questions: [question("q")] }, "delegated-goal-questions-v1")]).state.story
      ?.questions,
    [question("q")],
  );
  rejected(initialState("g"), {
    type: "restore",
    branch: [entry({ story: {} })],
    source: "history",
  });
  rejected(initialState("g"), {
    type: "restore",
    branch: [entry({ questions: [{}] }, "delegated-goal-questions-v1")],
    source: "history",
  });
});

test("baseline always saves but unseen and repeated observations do not fabricate history", () => {
  const baseline = accepted(state(), { type: "baseline", observation });
  assert.deepEqual(baseline.state.previous, observation);
  assert.ok(baseline.persist);
  assert.deepEqual(baseline.persist.story, emptyGoalStory());
  assert.deepEqual(baseline.persist.previous, observation);
  assert.equal(baseline.persist.entryId, "g");
  const unseen = observe(undefined, observation, []);
  assert.deepEqual(unseen.state.previous, observation);
  assert.equal(unseen.persist, false);
  assert.deepEqual(unseen.state.story, emptyGoalStory());
  assert.equal(observe(observation, observation, []).persist, false);
});

for (const [status, kind] of [
  ["complete", "completed"],
  ["active", "resumed"],
  ["blocked", "blocked"],
  ["paused_by_user", "paused"],
] as const) {
  test(`status transition to ${status}`, () => {
    const result = observe({ ...observation, status: "other" }, { ...observation, status });
    assert.deepEqual(
      result.state.story?.timeline?.map(({ text, ...entry }) => entry),
      [{ id: "a", at: 10, kind }],
    );
    assert.ok(result.persist);
  });
}

test("tasks are added, edited, moved and removed relative to the prior observation", () => {
  const previous = {
    ...observation,
    tasks: [
      ...observation.tasks,
      { id: "removed", text: "Gone", status: "completed" },
      { id: "edited", text: "Before", status: "pending" },
    ],
  };
  const result = observe(
    previous,
    {
      ...observation,
      tasks: [
        { id: "t", text: "Check", status: "in_progress" },
        { id: "new", text: "New", status: "custom_status" },
        { id: "edited", text: "After", status: "pending" },
      ],
    },
    ["1", "2", "3", "4"],
  );
  assert.deepEqual(
    result.state.story?.timeline.map(({ taskId, taskStatus }) => [taskId, taskStatus]),
    [
      ["t", "in_progress"],
      ["new", undefined],
      ["edited", "pending"],
      ["removed", undefined],
    ],
  );
  assert.ok(result.persist);
  rejected({ ...state(), previous }, { type: "observe", observation, at: 1, ids: [] });
  rejected(
    { ...state(), previous: observation },
    { type: "observe", observation: { ...observation, status: "complete" }, at: 1, ids: [] },
  );
});

test("notifications preserve live and durable dedupe across acceptance and no-ops", () => {
  const activity: Event = { type: "activity", id: "n", eventId: "hash", text: " note ", at: 4 };
  const first = accepted(state(), activity);
  assert.ok(first.persist);
  assert.deepEqual(first.state.story?.activity, [{ id: "hash", at: 4, text: "note" }]);
  assert.equal(accepted(first.state, activity).persist, false);
  for (const event of [
    { ...activity, id: "" },
    { ...activity, text: "  " },
  ]) {
    const result = accepted(state(), event);
    assert.equal(result.persist, false);
    assert.deepEqual(result.state.notifications, []);
  }
  const notifications = Array.from({ length: 205 }, (_, i) => `n-${i}`);
  const saved = accepted({ ...state(), notifications }, { type: "baseline", observation });
  assert.ok(saved.persist);
  assert.deepEqual(saved.state.notifications, notifications);
  assert.deepEqual(saved.persist.notifications, notifications.slice(-200));
  const restored = accepted(state(), {
    type: "restore",
    source: "recorder",
    branch: [entry(saved.persist)],
  });
  assert.equal(accepted(restored.state, { ...activity, id: "n-204" }).persist, false);
  assert.ok(accepted(restored.state, { ...activity, id: "n-0" }).persist);
});

test("record and bound enforce event count and byte limits with explicit coverage", () => {
  const story = emptyGoalStory();
  story.timeline = Array.from({ length: 200 }, (_, i) => timeline(`t${i}`, i));
  const recorded = accepted(state(story), {
    type: "record",
    event: { ...timeline("last", 201), text: "x".repeat(5000), taskId: "", taskStatus: undefined },
  });
  assert.equal(recorded.state.story?.timeline.length, 200);
  assert.equal(recorded.state.story?.timeline.at(-1)?.text.length, 4000);
  assert.equal(recorded.state.story?.coverage?.timelineTruncated, true);
  assert.equal("taskId" in recorded.state.story!.timeline.at(-1)!, false);
  const many = emptyGoalStory();
  many.activity = Array.from({ length: 201 }, (_, i) => ({ id: `${i}`, at: i, text: "x" }));
  assert.equal(accepted(state(many), { type: "bound" }).state.story?.activity.length, 200);
  for (const order of ["timeline", "activity", "tie", "only-timeline", "only-activity"]) {
    const large = emptyGoalStory();
    const text = "🐈".repeat(2000);
    if (order !== "only-activity")
      large.timeline = Array.from({ length: 20 }, (_, i) => ({ ...timeline(`t${i}`, i), text }));
    if (order !== "only-timeline")
      large.activity = Array.from({ length: 20 }, (_, i) => ({
        id: `a${i}`,
        at: i + (order === "timeline" ? 50 : order === "activity" ? -50 : 0),
        text,
      }));
    const result = accepted(state(large), { type: "bound" }).state.story!;
    assert.ok(Buffer.byteLength(JSON.stringify([result.timeline, result.activity])) <= 128 * 1024);
    assert.ok(result.coverage?.timelineTruncated || result.coverage?.activityTruncated);
    if (order === "timeline" || order === "only-timeline")
      assert.equal(result.coverage?.timelineTruncated, true);
    if (order === "activity" || order === "only-activity")
      assert.equal(result.coverage?.activityTruncated, true);
  }
  const legacy: GoalStory = { version: 1, timeline: [], activity: [] };
  assert.deepEqual(
    accepted(state(legacy), { type: "truncate", key: "questionsTruncated" }).state.story?.coverage,
    { questionsTruncated: true },
  );
});

test("question history evicts settled questions or rejects pending overflow", () => {
  const pending = Array.from({ length: 100 }, (_, i) => question(`q${i}`));
  const settled = question("settled", "cancelled");
  assert.deepEqual(
    accepted(state(), { type: "questions", questions: [pending[0], settled, ...pending.slice(1)] })
      .state.story?.questions,
    pending,
  );
  const huge = { ...settled, request: { ...settled.request, title: "x".repeat(300000) } };
  assert.deepEqual(
    accepted(state(), { type: "questions", questions: [huge] }).state.story?.questions,
    [],
  );
  rejected(state(), { type: "questions", questions: [...pending, question("overflow")] });
  rejected(state(), { type: "questions", questions: [{ ...huge, status: "pending" }] });
});

test("merge sorts and dedupes events, preserves unknown coverage and rejects conflicts", () => {
  const target = { ...emptyGoalStory(), timeline: [timeline("z", 2), timeline("b")] };
  const incoming = { ...emptyGoalStory(), timeline: [timeline("a"), timeline("b")] };
  const merged = accepted(state(target), { type: "merge", observed: incoming });
  assert.equal(merged.persist, false);
  assert.deepEqual(
    merged.state.story?.timeline.map(({ id }) => id),
    ["a", "b", "z"],
  );
  assert.deepEqual(
    accepted(initialState("g"), { type: "merge", observed: incoming }).state.story,
    incoming,
  );
  for (const key of ["timelineTruncated", "activityTruncated", "questionsTruncated"] as const) {
    for (const before of [true, false, undefined]) {
      for (const after of [true, false, undefined]) {
        const left = emptyGoalStory(),
          right = emptyGoalStory();
        if (before === undefined) delete left.coverage![key];
        else left.coverage![key] = before;
        if (after === undefined) delete right.coverage![key];
        else right.coverage![key] = after;
        const result = accepted(state(left), { type: "merge", observed: right });
        const expected =
          before === true || after === true
            ? true
            : before === false && after === false
              ? false
              : undefined;
        assert.equal(result.state.story?.coverage?.[key], expected);
      }
    }
  }
  rejected(state(target), {
    type: "merge",
    observed: { ...incoming, timeline: [{ ...timeline("b"), text: "changed" }] },
  });
  rejected(state(), {
    type: "merge",
    observed: { ...incoming, version: 2 } as unknown as GoalStory,
  });
});

test("question merge orders revisions and rejects identity changes", () => {
  const q = question("q");
  const newer = { ...q, revision: 2, status: "cancelled" as const, answeredAt: 2 };
  const target = { ...emptyGoalStory(), questions: [q] };
  const merged = accepted(state(target), {
    type: "merge",
    observed: { ...emptyGoalStory(), questions: [newer, question("a")] },
  });
  assert.deepEqual(merged.state.story?.questions, [question("a"), newer]);
  assert.deepEqual(
    accepted(merged.state, {
      type: "merge",
      observed: target,
    }).state.story?.questions,
    [question("a"), newer],
  );
  for (const changed of [
    { ...q, workerEpoch: "other" },
    { ...q, request: { ...q.request, title: "Different" } },
    { ...q, attachmentIds: ["aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"] },
    { ...q, at: 2 },
  ]) {
    rejected(state(target), {
      type: "merge",
      observed: { ...emptyGoalStory(), questions: [changed] },
    });
  }
  assert.deepEqual(
    accepted(state(target), { type: "merge", observed: target }).state.story,
    target,
  );
});

test("report merge bounds combined events and questions and marks lost coverage", () => {
  const left = emptyGoalStory(),
    right = emptyGoalStory();
  for (const [story, prefix] of [
    [left, "a"],
    [right, "b"],
  ] as const) {
    story.timeline = Array.from({ length: 150 }, (_, i) => timeline(`${prefix}${i}`, i));
    story.questions = Array.from({ length: 60 }, (_, i) => question(`${prefix}${i}`, "cancelled"));
  }
  const result = accepted(state(left), { type: "merge", observed: right }).state.story!;
  assert.equal(result.timeline.length, 200);
  assert.equal(result.questions?.length, 100);
  assert.equal(result.coverage?.timelineTruncated, true);
  assert.equal(result.coverage?.questionsTruncated, true);
  left.questions = Array.from({ length: 60 }, (_, i) => question(`a${i}`));
  right.questions = Array.from({ length: 60 }, (_, i) => question(`b${i}`));
  rejected(state(left), { type: "merge", observed: right });
});
