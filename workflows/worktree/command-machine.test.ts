import assert from "node:assert/strict";
import { test } from "node:test";
import { initialState, step, type Wait } from "./command-machine.ts";

for (const wait of ["input", "confirm", "selection", "idle", "session"] as Wait[]) {
  test(`${wait} preserves exact operation ownership and rejects stale observations`, () => {
    let state = step(initialState(), { type: "operation", operation: "add" }).state;
    state = step(state, { type: "target", target: "/linked/worker" }).state;
    state = step(state, { type: "wait", wait }).state;
    assert.equal(state.target, "/linked/worker");
    const resume = {
      type: "resume" as const,
      revision: state.revision,
      current: true,
      aborted: false,
      target: { registered: true, sameIdentity: true, available: true },
    };
    assert.equal(step(state, resume).state.phase, "active");
    for (const target of [
      undefined,
      { ...resume.target, registered: false },
      { ...resume.target, sameIdentity: false },
      { ...resume.target, available: false },
    ]) {
      const rejected = step(state, { ...resume, target });
      assert.equal(rejected.rejection, "stale-target");
      assert.equal(rejected.state.phase, "cancelled");
      assert.equal(step(rejected.state, { type: "wait", wait }).rejection, "cancelled");
    }
    assert.equal(step(state, { ...resume, current: false }).rejection, "superseded");
    assert.equal(step(state, { ...resume, aborted: true }).rejection, "aborted");
    assert.equal(step(state, { ...resume, revision: state.revision - 1 }).rejection, "phase");
    assert.equal(step(state, { type: "target", target: "/other" }).rejection, "phase");
    assert.equal(step(state, { type: "wait", wait }).rejection, "phase");
    assert.equal(
      step(state, { type: "wait-failed", revision: state.revision }).state.phase,
      "active",
    );
    assert.equal(
      step(state, { type: "wait-failed", revision: state.revision - 1 }).rejection,
      "phase",
    );
    assert.equal(step(state, { type: "operation", operation: "remove" }).rejection, "phase");
    assert.equal(step(state, { type: "policy", event: { type: "preview" } }).rejection, "phase");
  });
}
test("removal repreview remains unbounded for a changing available target", () => {
  let state = step(initialState(), { type: "operation", operation: "remove" }).state;
  state = step(state, { type: "target", target: "/worker" }).state;
  for (let count = 0; count < 10; count++) {
    state = step(state, { type: "policy", event: { type: "preview" } }).state;
    state = step(state, { type: "wait", wait: "confirm" }).state;
    const result = step(state, {
      type: "resume",
      revision: state.revision,
      current: true,
      aborted: false,
      target: { registered: true, sameIdentity: false, available: true },
    });
    assert.equal(result.rejection, undefined);
    assert.equal(result.state.repreview, true);
    state = result.state;
    state = step(state, { type: "policy", event: { type: "confirm", accepted: true } }).state;
    const decision = step(state, {
      type: "policy",
      event: { type: "removal-identity", same: false },
    });
    assert.equal(decision.decision?.effect, "repreview");
    state = decision.state;
  }
  state = step(state, { type: "wait", wait: "confirm" }).state;
  assert.equal(
    step(state, {
      type: "resume",
      revision: state.revision,
      current: true,
      aborted: false,
      target: { registered: false, sameIdentity: false, available: false },
    }).rejection,
    "stale-target",
  );
});
test("the command owns the exact target snapshot used by shell observations", () => {
  const record = {
    path: "/linked/worker",
    head: "approved",
    branchRef: "refs/heads/work",
    detached: false,
    isMain: false,
    bare: false,
  };
  const state = step(initialState(), { type: "target", target: record.path, record }).state;
  record.head = "changed";
  assert.equal(state.targetRecord?.head, "approved");
  assert.equal(
    step(state, { type: "operation", operation: "prune" }).state.targetRecord,
    undefined,
  );
});
test("add decisions remain inside the same command across input waits", () => {
  const main = { type: "main" as const, present: true, bare: false, pathExists: true };
  const rejected = step(initialState(), { type: "add", event: { ...main, present: false } });
  assert.equal(rejected.addDecision?.rejection, "missing-main");
  assert.equal(rejected.rejection, "missing-main");
  const accepted = step(initialState(), { type: "add", event: main });
  assert.deepEqual(accepted.state.add, accepted.addDecision?.state);
  const waiting = step(accepted.state, { type: "wait", wait: "input" }).state;
  assert.equal(step(waiting, { type: "add", event: main }).rejection, "phase");
  const resumed = step(waiting, {
    type: "resume",
    revision: waiting.revision,
    aborted: false,
    current: true,
  });
  assert.deepEqual(resumed.state.add, accepted.state.add);
});
test("resume requires a wait and policy results stay in the command", () => {
  assert.equal(
    step(initialState(), { type: "resume", revision: 0, current: true, aborted: false }).rejection,
    "phase",
  );
  assert.equal(step(initialState(), { type: "wait-failed", revision: 0 }).rejection, "phase");
  let session = step(initialState(), { type: "session", event: { type: "prepare" } });
  assert.equal(session.state.session.phase, "preparing");
  session = step(session.state, { type: "session", event: { type: "prepare" } });
  assert.equal(session.rejection, "session-phase");
  let failedSession = step(initialState(), { type: "session", event: { type: "prepare" } }).state;
  failedSession = step(failedSession, { type: "wait", wait: "session" }).state;
  failedSession = step(failedSession, {
    type: "resume",
    revision: failedSession.revision,
    aborted: true,
    current: false,
  }).state;
  const failed = step(failedSession, { type: "session", event: { type: "failed" } });
  assert.equal(failed.state.phase, "cancelled");
  assert.equal(failed.state.session.phase, "failed");
  const waiting = step(initialState(), { type: "wait", wait: "session" }).state;
  assert.equal(step(waiting, { type: "session", event: { type: "prepare" } }).rejection, "phase");
  const state = step(initialState(), { type: "policy", event: { type: "preview" } }).state;
  assert.equal(state.policy.phase, "preview");
  assert.equal(
    step(state, { type: "policy", event: { type: "confirm", accepted: true } }).state.policy.phase,
    "confirmed",
  );
});
