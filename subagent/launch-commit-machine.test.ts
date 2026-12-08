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
  type Recovery,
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
test("startup exit diagnostics need unchanged ownership and preserve signal diagnosis", () => {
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
  assert.equal(step(state, { type: "readyExitDiagnosed", authorized: false }).ok, false);
  for (const exitSignal of [undefined, 0, 9]) {
    const result = step(state, { type: "readyExitDiagnosed", authorized: true, exitSignal });
    assert.ok(result.ok);
    assert.equal(
      result.state.readiness!.exitReason,
      exitSignal ? "worker-signaled-before-ready" : "worker-exited-before-ready",
    );
    assert.equal(step(result.state, { type: "readyExitDiagnosed", authorized: true }).ok, false);
  }
  for (const phase of ["status", "poll", "inspect", "pause", "ready", "timeout"] as const) {
    assert.equal(
      step(
        { ...state, readiness: { ...readiness, phase } },
        { type: "readyExitDiagnosed", authorized: true },
      ).ok,
      false,
    );
  }
  assert.equal(
    step(
      { transport: "tmux", stage: "gateReleased" },
      { type: "readyExitDiagnosed", authorized: true },
    ).ok,
    false,
  );
});
test("startup status budgets rise and remain bounded after every retry", () => {
  for (const [tries, expected] of [
    [1, 2000],
    [2, 5000],
    [3, 10_000],
    [20, 10_000],
  ]) {
    const result = step(
      {
        transport: "tmux",
        stage: "gateReleased",
        readiness: {
          phase: "pause",
          started: 0,
          timeoutMs: 100,
          deadline: 100,
          inspectedAt: 0,
          tries,
          answered: false,
          reportedReady: false,
        },
      },
      { type: "readyPaused" },
    );
    assert.ok(result.ok);
    assert.equal(result.state.readiness!.statusTimeoutMs, expected);
  }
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
test("uncommitted recovery authorizes abort and exact process stop before effects", () => {
  const base: State = { transport: "tmux", stage: "reserved" };
  const run = (state: State, event: Event) => {
    const result = step(state, event);
    assert.ok(result.ok);
    return result.state;
  };
  for (const [pid, token] of [
    [undefined, "token"],
    [0, "token"],
    [1.5, "token"],
    [1, ""],
    [1, "bad token"],
  ]) {
    assert.equal(step(base, { type: "recoverPane", panePresent: true, pid, token }).ok, false);
  }
  let state = run(base, { type: "recoverPane", panePresent: true, pid: 7, token: "epoch:7" });
  assert.deepEqual(state.recovery, {
    phase: "abortKnown",
    panePresent: true,
    pid: 7,
    token: "epoch:7",
  });
  assert.equal(step(state, { type: "recoverPane", panePresent: false }).ok, false);
  assert.equal(step(state, { type: "authorize", stage: "locked" }).ok, false);
  state = run(state, { type: "recoverAborted" });
  assert.equal(state.recovery!.phase, "stopFound");
  state = run(state, { type: "recoverStopped" });
  assert.equal(state.recovery!.phase, "done");
  for (const panePresent of [false, true]) {
    state = run(base, { type: "recoverPane", panePresent });
    assert.equal(step(state, { type: "recoverIntent", missing: true }).ok, !panePresent);
    state = run(state, { type: "recoverIntent", missing: false });
    state = run(state, { type: "recoverAborted" });
    assert.equal(state.recovery!.phase, "search");
    assert.equal(run(state, { type: "recoverFound" }).recovery!.phase, "done");
    assert.equal(step(state, { type: "recoverFound", pid: 0, token: "token" }).ok, false);
    assert.equal(step(state, { type: "recoverFound", pid: 7 }).ok, false);
    assert.equal(
      run(state, { type: "recoverFound", pid: 7, token: "token" }).recovery!.phase,
      "stopFound",
    );
  }
  const phases: Recovery["phase"][] = [
    "abortKnown",
    "readIntent",
    "absent",
    "abortSearch",
    "search",
    "stopFound",
    "done",
  ];
  const events: [Event, Recovery["phase"][]][] = [
    [{ type: "recoverIntent", missing: false }, ["readIntent"]],
    [{ type: "recoverAborted" }, ["abortKnown", "abortSearch"]],
    [{ type: "recoverFound" }, ["search"]],
    [{ type: "recoverStopped" }, ["stopFound"]],
  ];
  for (const [event, allowed] of events) {
    assert.equal(step(base, event).ok, false);
    for (const phase of phases) {
      const current = { ...base, recovery: { phase, panePresent: false } };
      assert.equal(step(current, event).ok, allowed.includes(phase));
      assert.equal(step({ ...current, failed: true }, event).ok, false);
    }
  }
});
test("pane search fences both server observations and selects only a unique live process", () => {
  const base: State = {
    transport: "tmux",
    stage: "reserved",
    recovery: { phase: "search", panePresent: false },
  };
  const run = (state: State, event: Event) => {
    const result = step(state, event);
    assert.ok(result.ok);
    return result.state;
  };
  const identity: Event = {
    type: "recoverIdentity",
    launchToken: "a".repeat(64),
    socketPath: "/tmp/socket",
    serverEpoch: "server",
    socketAbsolute: true,
  };
  for (const patch of [
    { launchToken: "bad" },
    { socketPath: undefined },
    { serverEpoch: 5 },
    { socketAbsolute: false },
  ]) {
    assert.equal(step(base, { ...identity, ...patch } as Event).ok, false);
  }
  let state = run(base, identity);
  assert.equal(state.recovery!.phase, "serverBefore");
  assert.equal(
    step(state, { type: "recoverServer", expected: "other", observed: "other" }).ok,
    false,
  );
  const server: Event = { type: "recoverServer", expected: "server", observed: "server" };
  assert.equal(step(state, { ...server, observed: "replacement" }).ok, false);
  state = run(state, server);
  assert.equal(state.recovery!.phase, "panes");
  state = run(state, { type: "recoverPanesRead" });
  assert.equal(state.recovery!.phase, "serverAfter");
  assert.equal(step(state, { ...server, observed: "replacement" }).ok, false);
  state = run(state, server);
  assert.equal(state.recovery!.phase, "matched");
  const token = "a".repeat(64);
  for (const matches of [[], [[token, "7", "1"]], [["foreign", "7", "0"]]]) {
    assert.equal(run(state, { type: "recoverMatches", matches }).recovery!.phase, "done");
  }
  for (const matches of [
    [
      [token, "7", "0"],
      [token, "8", "0"],
    ],
    [[token, "0", "0"]],
    [[token, "7", "unknown"]],
  ]) {
    assert.equal(step(state, { type: "recoverMatches", matches }).ok, false);
  }
  state = run(state, { type: "recoverMatches", matches: [[token, "7", "0"]] });
  assert.equal(state.recovery!.phase, "identifyFound");
  assert.equal(state.recovery!.pid, 7);
  assert.equal(step(state, { type: "recoverFound", pid: 8, token: "identity" }).ok, false);
  assert.equal(step(state, { type: "recoverFound" }).ok, false);
  assert.equal(
    run(state, { type: "recoverFound", pid: 7, token: "identity" }).recovery!.phase,
    "stopFound",
  );
  const allPhases: Recovery["phase"][] = [
    "abortKnown",
    "readIntent",
    "absent",
    "abortSearch",
    "search",
    "serverBefore",
    "panes",
    "serverAfter",
    "matched",
    "identifyFound",
    "stopFound",
    "done",
  ];
  const events: [Event, Recovery["phase"][]][] = [
    [identity, ["search"]],
    [server, ["serverBefore", "serverAfter"]],
    [{ type: "recoverPanesRead" }, ["panes"]],
    [{ type: "recoverMatches", matches: [] }, ["matched"]],
  ];
  for (const [event, allowed] of events) {
    assert.equal(step({ transport: "tmux", stage: "reserved" }, event).ok, false);
    for (const phase of allPhases) {
      const current: State = {
        ...base,
        recovery: { phase, panePresent: false, serverEpoch: "server" },
      };
      assert.equal(step(current, event).ok, allowed.includes(phase));
      assert.equal(step({ ...current, failed: true }, event).ok, false);
    }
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
