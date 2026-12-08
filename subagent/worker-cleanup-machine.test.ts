import assert from "node:assert/strict";
import { test } from "node:test";
import { initialState, step, type State, type Event } from "./worker-cleanup-machine.ts";

function apply(s: State, e: Event, accepted = true) {
  const before = structuredClone(s),
    observed = structuredClone(e);
  const r = step(s, e);
  assert.deepEqual(s, before);
  assert.deepEqual(e, observed);
  assert.equal(r.accepted, accepted, r.reason);
  return r;
}
const begin = {
  type: "begin",
  jobsCapable: true,
  worktreePolicy: false,
  worktreeCapable: true,
  assignedEntry: "goal",
  force: false,
} as const;
function jobs(policy = false, force = false): State {
  const started = apply(initialState(), {
    ...begin,
    worktreePolicy: policy,
    force,
    reason: "authorized",
  });
  return apply(started.state, { type: "goal-observed" }).state;
}
function reserved(policy = false): State {
  return apply(jobs(policy), { type: "jobs-cleaned", artifact: "/worker-worktree/cleanup" }).state;
}
function worktrees(): State {
  return apply(reserved(true), { type: "idle-observed", idle: true }).state;
}
test("begin refuses missing controller before reading Goal facts", () => {
  const r = apply(initialState(), { ...begin, jobsCapable: false }, false);
  assert.deepEqual(r.state, initialState());
  assert.deepEqual(r.effects, []);
});
for (const force of [false, true])
  for (const assignedEntry of [undefined, "goal"]) {
    for (const goal of [
      undefined,
      { entryId: "foreign", status: "complete" },
      { entryId: "goal", status: "active" },
      { entryId: "goal", status: "complete" },
    ]) {
      test(`reservation options ${force} ${assignedEntry} ${JSON.stringify(goal)}`, () => {
        const r = apply(initialState(), { ...begin, force, reason: "authorized", assignedEntry });
        assert.deepEqual(r.effects, [{ type: "observe-goal" }]);
        const observed = apply(r.state, { type: "goal-observed", goal });
        assert.equal(observed.state.phase, "jobs");
        assert.deepEqual(observed.effects, [
          {
            type: "reserve-jobs",
            options: {
              ...(force ? { force: true, reason: "authorized" } : {}),
              ...(assignedEntry && goal?.entryId === assignedEntry && goal.status === "complete"
                ? { allowFinishedWaiters: true }
                : {}),
            },
          },
        ]);
      });
    }
  }
test("job evidence records acquired reservation even if preservation failed", () => {
  const s = jobs();
  const r = apply(s, { type: "jobs-cleaned" }, false);
  assert.equal(r.state.reserved, true);
  assert.deepEqual(apply(r.state, { type: "failed" }).effects, [{ type: "rollback" }]);
  assert.deepEqual(apply(r.state, { type: "finish" }).effects, [{ type: "release-jobs" }]);
});
test("successful job cleanup must reobserve live idleness before sealing", () => {
  const r = apply(jobs(), { type: "jobs-cleaned", artifact: "/worker/cleanup" });
  assert.equal(r.state.reserved, true);
  assert.equal(r.state.phase, "jobs-check");
  assert.deepEqual(r.effects, [{ type: "check-idle" }]);
  apply(r.state, { type: "idle-observed", idle: false }, false);
  const ready = apply(r.state, { type: "idle-observed", idle: true });
  assert.equal(ready.state.phase, "seal");
  assert.deepEqual(ready.effects, [{ type: "seal", artifact: "/worker/cleanup" }]);
  const sealed = apply(ready.state, { type: "sealed" });
  assert.equal(sealed.state.reserved, false);
  assert.equal(sealed.state.phase, "sealed");
  assert.deepEqual(sealed.effects, [{ type: "shutdown" }]);
  assert.deepEqual(apply(sealed.state, { type: "finish" }).effects, []);
});
test("policy refusal retains job evidence without pretending worktree cleanup started", () => {
  const s = { ...reserved(true), worktreeCapable: false };
  const r = apply(s, { type: "idle-observed", idle: true }, false);
  assert.equal(r.state.worktreeStarted, false);
  assert.deepEqual(apply(r.state, { type: "failed" }).effects, [{ type: "rollback" }]);
  assert.deepEqual(apply(r.state, { type: "finish" }).effects, [{ type: "release-jobs" }]);
});
for (const force of [false, true]) {
  test(`worktree cleanup force authority and exact evidence path ${force}`, () => {
    const s = apply(jobs(true, force), {
      type: "jobs-cleaned",
      artifact: "/linked-worker/cleanup",
    });
    const r = apply(s.state, { type: "idle-observed", idle: true });
    assert.equal(r.state.worktreeStarted, true);
    assert.equal(r.state.phase, "worktrees");
    assert.deepEqual(r.effects, [
      { type: "cleanup-worktrees", options: force ? { force: true, reason: "authorized" } : {} },
    ]);
    const cleaned = apply(r.state, {
      type: "worktrees-cleaned",
      artifact: "/linked-harness/new-cleanup",
    });
    assert.deepEqual(cleaned.effects, [{ type: "check-idle" }]);
    assert.equal(cleaned.state.phase, "worktrees-check");
    apply(cleaned.state, { type: "idle-observed", idle: false }, false);
    const idle = apply(cleaned.state, { type: "idle-observed", idle: true });
    assert.deepEqual(idle.effects, [{ type: "seal", artifact: "/linked-harness/new-cleanup" }]);
    assert.deepEqual(apply(idle.state, { type: "sealed" }).effects, [{ type: "shutdown" }]);
  });
}
const stages: State[] = [
  initialState(),
  apply(initialState(), begin).state,
  jobs(),
  reserved(),
  worktrees(),
  apply(worktrees(), { type: "worktrees-cleaned", artifact: "/report" }).state,
  apply(reserved(), { type: "idle-observed", idle: true }).state,
];
for (const s of stages) {
  test(`failure and release orchestration from ${s.phase}`, () => {
    const failed = apply(s, { type: "failed" });
    assert.equal(failed.state.phase, "failed");
    assert.deepEqual(failed.effects, [
      { type: "rollback" },
      ...(s.worktreeStarted ? [{ type: "retain-failure" }] : []),
    ]);
    const finished = apply(failed.state, { type: "finish" });
    assert.equal(finished.state.phase, "finished");
    assert.equal(finished.state.reserved, false);
    assert.deepEqual(finished.effects, s.reserved ? [{ type: "release-jobs" }] : []);
    assert.deepEqual(apply(finished.state, { type: "finish" }).effects, []);
  });
  const cases: [Event, string[]][] = [
    [begin, ["ready"]],
    [{ type: "goal-observed" }, ["goal"]],
    [{ type: "jobs-cleaned", artifact: "/report" }, ["jobs"]],
    [{ type: "worktrees-cleaned", artifact: "/report" }, ["worktrees"]],
    [{ type: "idle-observed", idle: true }, ["jobs-check", "worktrees-check"]],
    [{ type: "sealed" }, ["seal"]],
  ];
  for (const [e, allowed] of cases)
    if (!allowed.includes(s.phase)) {
      test(`reject unexpected ${e.type} in ${s.phase}`, () => {
        const r = apply(s, e, false);
        assert.deepEqual(r.state, s);
        assert.deepEqual(r.effects, []);
      });
    }
}
