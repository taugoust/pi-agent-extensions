import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  step,
  type Action,
  type Stage,
  type State,
  type Transport,
  type Event,
  type Readiness,
} from "./launch-commit-machine.ts";
import { LaunchCommitProtocol } from "./launch-commit.ts";

const stages: Stage[] = [
  "reserved",
  "locked",
  "sessionPrepared",
  "intentSaved",
  "processCreated",
  "manifestSaved",
  "nameClaimed",
  "gateReleased",
];
const actions = stages.slice(1) as Action[];
for (const transport of ["tmux", "headless"] as Transport[]) {
  const ordered: Stage[] =
    transport === "tmux"
      ? stages
      : [
          "reserved",
          "locked",
          "sessionPrepared",
          "processCreated",
          "manifestSaved",
          "nameClaimed",
          "intentSaved",
          "gateReleased",
        ];
  for (const [index, stage] of ordered.entries()) {
    test(`${transport} ${stage} authorizes only the next I/O and waits for its result`, () => {
      const state: State = { transport, stage };
      for (const target of actions) {
        assert.equal(step(state, { type: "completed", stage: target }).ok, false);
        const result = step(state, { type: "authorize", stage: target });
        assert.equal(result.ok, target === ordered[index + 1]);
        if (result.ok) {
          assert.deepEqual(result.state, { ...state, pending: target });
          for (const competing of actions) {
            assert.equal(step(result.state, { type: "authorize", stage: competing }).ok, false);
            const completed = step(result.state, { type: "completed", stage: competing });
            assert.equal(completed.ok, competing === target);
            if (completed.ok) assert.deepEqual(completed.state, { transport, stage: target });
          }
          const failed = step(result.state, { type: "failed" });
          assert.ok(failed.ok);
          assert.deepEqual(failed.state, { ...state, failed: true });
        } else {
          // The same adapter used by both real launchers must reject before I/O.
          const protocol = new LaunchCommitProtocol(transport);
          for (const prior of ordered.slice(1, index + 1) as Action[]) {
            protocol.authorize(prior);
            protocol.completed(prior);
          }
          let effects = 0;
          assert.throws(() => {
            protocol.authorize(target);
            effects++;
          });
          assert.equal(effects, 0);
        }
        assert.deepEqual(state, { transport, stage });
      }
      const failed = step(state, { type: "failed" });
      assert.ok(failed.ok);
      assert.deepEqual(failed.state, { ...state, failed: true });
      for (const target of actions) {
        assert.equal(step(failed.state, { type: "authorize", stage: target }).ok, false);
        assert.equal(step(failed.state, { type: "completed", stage: target }).ok, false);
      }
      assert.equal(step(failed.state, { type: "failed" }).ok, false);
    });
  }
}
test("readiness begins only after commit and cannot restart", () => {
  const event: Event = { type: "readyBegin", now: 100, timeoutMs: 30_000 };
  for (const stage of stages) {
    assert.equal(step({ transport: "tmux", stage }, event).ok, stage === "gateReleased");
  }
  assert.equal(
    step({ transport: "tmux", stage: "gateReleased", pending: "gateReleased" }, event).ok,
    false,
  );
  const result = step({ transport: "tmux", stage: "gateReleased" }, event);
  assert.ok(result.ok);
  assert.deepEqual(result.state.readiness, {
    phase: "status",
    started: 100,
    timeoutMs: 30_000,
    deadline: 30_100,
    inspectedAt: -Infinity,
    tries: 0,
    answered: false,
    reportedReady: false,
  });
  assert.equal(step(result.state, event).ok, false);
});
test("readiness authorizes one observation at a time and rejects all out of order results", () => {
  const base: Readiness = {
    phase: "status",
    started: 0,
    timeoutMs: 100,
    deadline: 100,
    inspectedAt: 0,
    tries: 2,
    answered: false,
    reportedReady: false,
  };
  const events: [Event, Readiness["phase"]][] = [
    [{ type: "readyStatus", answered: true, ready: false }, "status"],
    [{ type: "readyPoll", now: 10, reportedReady: false }, "poll"],
    [{ type: "readyInspected", now: 10, dead: false }, "inspect"],
    [{ type: "readyPaused" }, "pause"],
  ];
  for (const phase of [
    "status",
    "poll",
    "inspect",
    "pause",
    "ready",
    "timeout",
    "exited",
  ] as const) {
    const state: State = {
      transport: "tmux",
      stage: "gateReleased",
      readiness: { ...base, phase },
    };
    for (const [event, expected] of events) {
      assert.equal(step(state, event).ok, phase === expected);
      assert.equal(step({ transport: "tmux", stage: "gateReleased" }, event).ok, false);
      assert.equal(step({ ...state, failed: true }, event).ok, false);
    }
  }
  const apply = (phase: Readiness["phase"], event: Event, patch: Partial<Readiness> = {}) => {
    const result = step(
      { transport: "tmux", stage: "gateReleased", readiness: { ...base, phase, ...patch } },
      event,
    );
    assert.ok(result.ok);
    return result.state.readiness!;
  };
  assert.deepEqual(apply("status", { type: "readyStatus", answered: true, ready: true }), {
    ...base,
    phase: "ready",
    tries: 3,
    answered: true,
  });
  assert.equal(
    apply("status", { type: "readyStatus", answered: false, ready: false }, { answered: true })
      .answered,
    true,
  );
  assert.equal(
    step(
      { transport: "tmux", stage: "gateReleased", readiness: base },
      { type: "readyStatus", answered: false, ready: true },
    ).ok,
    false,
  );
  assert.equal(
    apply("poll", { type: "readyPoll", now: 100, reportedReady: false }).phase,
    "timeout",
  );
  assert.equal(
    apply("poll", { type: "readyPoll", now: 100, reportedReady: true }).deadline,
    60_100,
  );
  assert.equal(
    apply("poll", { type: "readyPoll", now: 2000, reportedReady: false }, { deadline: 5000 }).phase,
    "inspect",
  );
  assert.equal(apply("poll", { type: "readyPoll", now: 10, reportedReady: false }).phase, "pause");
  assert.equal(apply("inspect", { type: "readyInspected", now: 20, dead: true }).phase, "exited");
  assert.equal(apply("inspect", { type: "readyInspected", now: 20, dead: false }).inspectedAt, 20);
  assert.equal(apply("pause", { type: "readyPaused" }).phase, "status");
});
test("adapter reports failures and never authorizes another launch stage", () => {
  const protocol = new LaunchCommitProtocol("tmux");
  protocol.authorize("locked");
  protocol.failed();
  assert.throws(() => protocol.completed("locked"));
  assert.throws(() => protocol.authorize("locked"));
});
