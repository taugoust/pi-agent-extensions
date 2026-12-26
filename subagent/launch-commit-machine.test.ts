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
  const ordered = stages;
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
    statusTimeoutMs: 1000,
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
    [{ type: "readyStatus", answered: true, statusOk: true, readyForPrompts: false }, "status"],
    [{ type: "readyPoll", now: 10, reportedReady: false }, "poll"],
    [{ type: "readyInspected", now: 10, dead: false }, "inspect"],
    [{ type: "readyPaused" }, "pause"],
    [{ type: "readyTimeoutDiagnosed", trustPrompt: false }, "timeout"],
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
  assert.deepEqual(
    apply("status", { type: "readyStatus", answered: true, statusOk: true, readyForPrompts: true }),
    {
      ...base,
      phase: "ready",
      tries: 3,
      answered: true,
    },
  );
  assert.equal(
    apply(
      "status",
      { type: "readyStatus", answered: false, statusOk: false, readyForPrompts: false },
      { answered: true },
    ).answered,
    true,
  );
  assert.equal(
    step(
      { transport: "tmux", stage: "gateReleased", readiness: base },
      { type: "readyStatus", answered: false, statusOk: true, readyForPrompts: true },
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
test("startup exit diagnostics preserve signal diagnosis", () => {
  const readiness: Readiness = {
    phase: "exited",
    started: 0,
    timeoutMs: 1,
    deadline: 1,
    inspectedAt: 0,
    tries: 1,
    answered: false,
    reportedReady: false,
  };
  const state: State = { transport: "tmux", stage: "gateReleased", readiness };
  for (const exitSignal of [undefined, 0, 9]) {
    const result = step(state, { type: "readyExitDiagnosed", exitSignal });
    assert.ok(result.ok);
    assert.equal(
      result.state.readiness!.exitReason,
      exitSignal ? "worker-signaled-before-ready" : "worker-exited-before-ready",
    );
    assert.equal(step(result.state, { type: "readyExitDiagnosed" }).ok, false);
  }
  for (const phase of ["status", "poll", "inspect", "pause", "ready", "timeout"] as const) {
    assert.equal(
      step({ ...state, readiness: { ...readiness, phase } }, { type: "readyExitDiagnosed" }).ok,
      false,
    );
  }
  assert.equal(
    step({ transport: "tmux", stage: "gateReleased" }, { type: "readyExitDiagnosed" }).ok,
    false,
  );
});
test("startup needs a successful status and explicit prompt readiness", () => {
  for (const statusOk of [false, true])
    for (const readyForPrompts of [false, true]) {
      const begin = step(
        { transport: "tmux", stage: "gateReleased" },
        { type: "readyBegin", now: 0, timeoutMs: 100 },
      );
      assert.ok(begin.ok);
      const result = step(begin.state, {
        type: "readyStatus",
        answered: true,
        statusOk,
        readyForPrompts,
      });
      assert.ok(result.ok);
      assert.equal(result.state.readiness!.phase, statusOk && readyForPrompts ? "ready" : "poll");
    }
});
test("timeout diagnosis authorizes one bounded failure record from observed facts", () => {
  for (const answered of [false, true])
    for (const reportedReady of [false, true]) {
      for (const trustPrompt of [false, true]) {
        const state: State = {
          transport: "tmux",
          stage: "gateReleased",
          readiness: {
            phase: "timeout",
            started: 0,
            timeoutMs: 1,
            deadline: 1,
            inspectedAt: 0,
            tries: 1,
            answered,
            reportedReady,
          },
        };
        const result = step(state, { type: "readyTimeoutDiagnosed", trustPrompt });
        assert.ok(result.ok);
        assert.equal(
          result.state.readiness!.timeoutReason,
          trustPrompt
            ? "project-trust-prompt"
            : answered
              ? "not-ready-for-prompts"
              : reportedReady
                ? "status-unanswered"
                : "no-ready-report",
        );
        assert.equal(step(result.state, { type: "readyTimeoutDiagnosed", trustPrompt }).ok, false);
      }
    }
});
test("failure cannot prove no effect after process request or exclusive conflict", () => {
  for (const processRequested of [false, true])
    for (const exclusiveConflict of [false, true]) {
      const protocol = new LaunchCommitProtocol("tmux");
      const kind = protocol.failed({ processRequested, exclusiveConflict });
      assert.equal(
        kind,
        !processRequested && !exclusiveConflict ? "beforeProcess" : "uncertainProcess",
      );
      assert.throws(() => protocol.authorize("locked"));
      assert.throws(() => protocol.failed({ processRequested, exclusiveConflict }));
    }
});
test("manager policies are evaluated through commit step and fenced after failure", () => {
  const state: State = { transport: "tmux", stage: "reserved" };
  const native: Event = {
    type: "nativePolicy",
    state: {},
    event: {
      type: "authorize",
      action: "observe",
      facts: { reaped: false, pending: false },
    },
  };
  const nativeResult = step(state, native);
  assert.ok(nativeResult.ok);
  assert.equal(nativeResult.nativePolicy!.accepted, true);
  assert.equal(step({ ...state, failed: true }, native).ok, false);
  const headless: Event = {
    type: "headlessPolicy",
    state: { phase: "idle", processRequested: false },
    event: { type: "begin", epoch: "epoch", deadline: 100 },
  };
  const headlessResult = step(state, headless);
  assert.ok(headlessResult.ok);
  assert.equal(headlessResult.headlessPolicy!.accepted, true);
  assert.equal(step({ ...state, failed: true }, headless).ok, false);
});
test("adapter reports failures and never authorizes another launch stage", () => {
  const protocol = new LaunchCommitProtocol("tmux");
  protocol.authorize("locked");
  protocol.failed();
  assert.throws(() => protocol.completed("locked"));
  assert.throws(() => protocol.authorize("locked"));
});
