import { test } from "node:test";
import assert from "node:assert/strict";
import { initial, step, type State, type Event } from "./headless-concurrency-machine.ts";

test("serial ownership and refresh admission preserve exact flight handles", () => {
  const a = {},
    b = {};
  let state = initial();
  const run = (event: Event) => {
    const result = step(state, event);
    state = result.state;
    return result;
  };
  assert.equal(run({ type: "serial-enqueued", handle: a }).value, undefined);
  assert.equal(run({ type: "serial-enqueued", handle: b }).value, a);
  assert.equal(run({ type: "refresh-admit", closed: true }).rejection, "closed");
  assert.equal(run({ type: "refresh-admit", closed: false }).value, undefined);
  run({ type: "refresh-started", handle: a });
  assert.equal(run({ type: "refresh-admit", closed: false }).value, a);
  run({ type: "refresh-started", handle: b });
  run({ type: "refresh-finished", handle: a });
  assert.equal(state.refresh, b);
  run({ type: "refresh-finished", handle: b });
  assert.equal(state.refresh, undefined);
});

test("observation generations are child scoped and stale completion retains a successor", () => {
  const a = {},
    b = {};
  let state = initial();
  const run = (event: Event) => {
    const result = step(state, event);
    state = result.state;
    return result;
  };
  assert.equal(run({ type: "observe-admit", child: "a" }).value, undefined);
  assert.equal(run({ type: "generation", child: "a", bump: false }).value, 0);
  assert.equal(run({ type: "generation", child: "a", bump: true }).value, 1);
  assert.equal(run({ type: "generation", child: "a", bump: true }).value, 2);
  assert.equal(run({ type: "generation", child: "b", bump: false }).value, 0);
  assert.equal(
    run({ type: "observation-current", child: "a", generation: 1 }).rejection,
    "stale-observation",
  );
  assert.equal(
    run({ type: "observation-current", child: "a", generation: 2 }).rejection,
    undefined,
  );
  assert.equal(
    run({ type: "observation-current", child: "b", generation: 0 }).rejection,
    undefined,
  );
  run({ type: "observe-started", child: "a", handle: a });
  assert.equal(run({ type: "observe-admit", child: "a" }).value, a);
  run({ type: "observe-started", child: "a", handle: b });
  run({ type: "observe-finished", child: "a", handle: a });
  assert.equal(state.observations.a, b);
  run({ type: "observe-finished", child: "a", handle: b });
  assert.equal(state.observations.a, undefined);
});

test("launch execution and resume ownership gate reap and release idempotently", () => {
  const handle = {};
  for (const kind of ["launch", "execution", "resume"] as const) {
    let state = initial();
    const run = (event: Event) => {
      const result = step(state, event);
      state = result.state;
      return result;
    };
    const start: Event =
      kind === "resume"
        ? { type: "resume-started", task: "task" }
        : { type: `${kind}-started`, handle };
    const finish: Event =
      kind === "resume"
        ? { type: "resume-finished", task: "task" }
        : { type: `${kind}-finished`, handle };
    assert.equal(run({ type: "resume-admit", task: "task" }).rejection, undefined);
    run(start);
    run(start);
    assert.equal(run({ type: "reap-idle" }).rejection, "busy");
    if (kind === "resume") {
      assert.equal(run({ type: "resume-admit", task: "task" }).rejection, "resuming");
      assert.equal(run({ type: "resume-admit", task: "other" }).rejection, undefined);
    }
    run(finish);
    run(finish);
    assert.equal(run({ type: "reap-idle" }).rejection, undefined);
  }
  for (const [ownerMatches, closed] of [
    [false, false],
    [true, true],
  ]) {
    assert.equal(
      step(initial(), { type: "reap-admit", ownerMatches, closed }).rejection,
      "unavailable",
    );
  }
  const reserved = step(initial(), { type: "reap-admit", ownerMatches: true, closed: false }).state;
  assert.equal(reserved.reapReserved, true);
  assert.equal(
    step(reserved, { type: "reap-admit", ownerMatches: true, closed: false }).rejection,
    "unavailable",
  );
  assert.equal(step(reserved, { type: "reap-released" }).state.reapReserved, false);
});

test("step does not mutate prior snapshots", () => {
  const state: State = initial();
  step(state, { type: "generation", child: "child", bump: true });
  step(state, { type: "observe-started", child: "child", handle: {} });
  step(state, { type: "resume-started", task: "task" });
  assert.deepEqual(state, initial());
});
