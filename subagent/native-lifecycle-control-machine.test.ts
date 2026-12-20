import assert from "node:assert/strict";
import { test } from "node:test";
import { step, type Event } from "./native-lifecycle-control-machine.ts";

const decide = (event: Event) => {
  const result = step({}, event);
  return result.accepted ? { accepted: true as const, decision: result.decision } : result;
};

test("an in-flight reap rejects mutation operations but permits reads and cancellation", () => {
  for (const groupReaping of [undefined, false, true])
    for (const operation of [
      "status",
      "output",
      "result",
      "cancel",
      "reap",
      "resume",
      "prompt",
      "promote",
      "verify",
      "unknown",
    ]) {
      const state = Object.freeze({ groupReaping });
      const result = step(state, { type: "operation", operation });
      if (groupReaping && !["status", "output", "result", "cancel"].includes(operation))
        assert.deepEqual(result, { accepted: false, reason: "groupReaping" });
      else assert.deepEqual(result, { accepted: true, state, decision: "operationAllowed" });
    }
});

test("automatic child reap refuses its target controls including cancellation", () => {
  for (const childReaping of [undefined, false, true])
    for (const operation of [
      "status",
      "output",
      "result",
      "cancel",
      "reap",
      "resume",
      "prompt",
      "promote",
      "verify",
    ]) {
      const state = Object.freeze({ childReaping });
      const result = step(state, { type: "operation", operation });
      if (childReaping && !["status", "output", "result"].includes(operation))
        assert.deepEqual(result, { accepted: false, reason: "childReaping" });
      else assert.deepEqual(result, { accepted: true, state, decision: "operationAllowed" });
    }
});

test("foreground abort publication and post-await continuation preserve rejection order", () => {
  for (const background of [false, true])
    for (const closed of [false, true]) {
      const state = { groupCancelled: false };
      assert.deepEqual(step(state, { type: "abortForeground", background, closed }), {
        accepted: true,
        decision: !background && !closed ? "abortForeground" : "skipForegroundAbort",
        state: !background && !closed ? { groupCancelled: true } : state,
      });
    }
  for (const closed of [false, true])
    for (const aborted of [false, true]) {
      const state = { groupCancelled: false };
      assert.deepEqual(
        step(state, { type: "foregroundContinuation", closed, aborted }),
        closed
          ? { accepted: false, reason: "controllerClosed" }
          : {
              accepted: true,
              state,
              decision: aborted ? "cancelForeground" : "continueForeground",
            },
      );
    }
});

test("cancellation chooses exactly one child path with pending taking precedence", () => {
  assert.deepEqual(
    step(
      { childStatus: "pending" },
      {
        type: "cancelChild",
        pending: true,
        reaped: false,
        launching: false,
      },
    ),
    {
      accepted: true,
      decision: "cancelPending",
      state: { childStatus: "cancelled" },
    },
  );
  for (const pending of [false, true])
    for (const reaped of [false, true])
      for (const launching of [false, true]) {
        const decision = decide({ type: "cancelChild", pending, reaped, launching });
        const expected = pending
          ? "cancelPending"
          : reaped
            ? "discardReaped"
            : launching
              ? "failLaunching"
              : "cancelWorker";
        assert.deepEqual(decision, { accepted: true, decision: expected });
      }
});

test("root cancellation is limited to the exact stopped owner's unallocated Pending child", () => {
  const pending = {
    type: "cancelPendingDescendant" as const,
    exactGroup: true,
    exactChild: true,
    ownerCannotSchedule: true,
    pending: true,
    allocated: false,
    hasManifest: false,
    launchAmbiguous: false,
    reaped: false,
  };
  assert.deepEqual(step({ childStatus: "pending" }, pending), {
    accepted: true,
    decision: "cancelPending",
    state: { childStatus: "cancelled" },
  });
  for (const patch of [
    { exactGroup: false },
    { exactChild: false },
    { ownerCannotSchedule: false },
    { pending: false },
    { allocated: true },
    { hasManifest: true },
    { launchAmbiguous: true },
    { reaped: true },
  ])
    assert.deepEqual(step({ childStatus: "pending" }, { ...pending, ...patch }), {
      accepted: false,
      reason: "pendingDescendantUnavailable",
    });
});
test("force stop publishes cancellation only with verified identity and process death", () => {
  for (const [identityVerified, processDead] of [
    [false, true],
    [true, false],
    [false, false],
  ] as const) {
    assert.deepEqual(
      step(
        { childStatus: "running", groupCancelled: false },
        { type: "verifiedForceStop", identityVerified, processDead, cancelGroup: true },
      ),
      {
        accepted: true,
        decision: "forceStopUnverified",
        state: { childStatus: "running", groupCancelled: false },
      },
    );
  }
  for (const [cancelGroup, groupCancelled] of [
    [false, false],
    [true, true],
  ] as const)
    assert.deepEqual(
      step(
        { childStatus: "running", groupCancelled: false },
        {
          type: "verifiedForceStop",
          identityVerified: true,
          processDead: true,
          cancelGroup,
        },
      ),
      {
        accepted: true,
        decision: "forceStopPublished",
        state: {
          childStatus: "cancelled",
          groupCancelled,
          verifiedProcessStopped: true,
        },
      },
    );
});

test("reap records a verified stop without rewriting the terminal child outcome", () => {
  assert.deepEqual(
    step(
      { childStatus: "completed", groupCancelled: false },
      {
        type: "verifiedForceStop",
        identityVerified: true,
        processDead: true,
        cancelGroup: false,
        publishCancellation: false,
      },
    ),
    {
      accepted: true,
      decision: "forceStopPublished",
      state: {
        childStatus: "completed",
        groupCancelled: false,
        verifiedProcessStopped: true,
      },
    },
  );
});

test("force reap never admits an active child", () => {
  for (const [force, active, expected] of [
    [false, false, "forceReapRejected"],
    [false, true, "forceReapRejected"],
    [true, true, "forceReapRejected"],
    [true, false, "forceReapAllowed"],
  ] as const)
    assert.deepEqual(decide({ type: "forceReapAdmission", force, active }), {
      accepted: true,
      decision: expected,
    });
});

test("cancellation reducer records its observation sequence cutoff", () => {
  const cancelled = step(
    { childStatus: "running", groupCancelled: false },
    { type: "publishCancellation", cancelled: true, lastSequence: 4 },
  );
  assert.equal(cancelled.accepted, true);
  if (!cancelled.accepted) throw new Error("Cancellation transition was rejected");
  assert.deepEqual(cancelled, {
    accepted: true,
    decision: "cancellationPublished",
    state: {
      childStatus: "cancelled",
      groupCancelled: false,
      cancelledRunSequence: 4,
    },
  });
  assert.deepEqual(
    step(cancelled.state, {
      type: "observationAdmission",
      childStatus: cancelled.state.childStatus,
      groupCancelled: false,
      cancelledRunSequence: cancelled.state.cancelledRunSequence,
      observedSequence: 4,
    }),
    {
      accepted: true,
      decision: "ignoreStoppedObservation",
      state: cancelled.state,
    },
  );
});

test("observation admission ignores snapshots after cancellation or verified process stop", () => {
  for (const [
    childStatus,
    verifiedProcessStopped,
    processDead,
    groupCancelled,
    cancelledRunSequence,
    observedSequence,
    expected,
  ] of [
    ["running", false, false, false, undefined, undefined, "observeSnapshot"],
    ["completed", false, false, false, undefined, undefined, "observeSnapshot"],
    ["cancelled", false, false, false, 4, 4, "ignoreStoppedObservation"],
    ["cancelled", false, false, false, 4, 5, "observeSnapshot"],
    ["cancelled", false, false, true, 4, 5, "ignoreStoppedObservation"],
    ["cancelled", false, true, false, 4, 4, "observeProcessDeath"],
    ["running", true, true, false, undefined, undefined, "ignoreStoppedObservation"],
  ] as const)
    assert.deepEqual(
      decide({
        type: "observationAdmission",
        childStatus,
        verifiedProcessStopped,
        processDead,
        groupCancelled,
        cancelledRunSequence,
        observedSequence,
      }),
      { accepted: true, decision: expected },
    );
});

test("Goal stop, restart and prior-attempt choices cover all evidence", () => {
  for (const stopped of [false, true])
    assert.deepEqual(decide({ type: "goalStop", stopped }), {
      accepted: true,
      decision: stopped ? "verifyStopped" : "cancelGoal",
    });
  for (const cancelled of [false, true])
    for (const childCancelled of [false, true])
      assert.deepEqual(decide({ type: "goalResume", cancelled, childCancelled }), {
        accepted: true,
        decision: cancelled || childCancelled ? "resumeGoal" : "keepGoalState",
      });
  for (const reaped of [false, true])
    for (const processDead of [false, true])
      assert.deepEqual(decide({ type: "goalPriorAttempt", reaped, processDead }), {
        accepted: true,
        decision: !reaped && !processDead ? "reuseGoalWorker" : "resumeGoalSession",
      });
  for (const status of ["complete", "paused", "active", "failed"])
    assert.deepEqual(decide({ type: "goalStopResult", status }), {
      accepted: true,
      decision: status === "complete" ? "goalCompleted" : "goalCancelled",
    });
  for (const accepted of [false, true])
    assert.deepEqual(decide({ type: "goalCancelResult", accepted }), {
      accepted: true,
      decision: accepted ? "goalCancelConfirmed" : "goalCancelUnconfirmed",
    });
  for (const active of [false, true])
    assert.deepEqual(decide({ type: "goalPromptStatus", active }), {
      accepted: true,
      decision: active ? "goalPromptAllowed" : "goalPromptRejected",
    });
  assert.deepEqual(decide({ type: "goalCancelFailure" }), {
    accepted: true,
    decision: "recordGoalCancelFailure",
  });
  assert.deepEqual(
    step(
      { childStatus: "waiting", groupCancelled: false },
      {
        type: "goalStopResult",
        status: "complete",
      },
    ),
    {
      accepted: true,
      decision: "goalCompleted",
      state: { childStatus: "completed", groupCancelled: false },
    },
  );
  assert.deepEqual(
    step(
      { childStatus: "waiting", groupCancelled: false },
      {
        type: "goalStopResult",
        status: "paused",
      },
    ),
    {
      accepted: true,
      decision: "goalCancelled",
      state: { childStatus: "cancelled", groupCancelled: true },
    },
  );
  assert.deepEqual(
    step(
      { childStatus: "cancelled", groupCancelled: true },
      {
        type: "goalResume",
        cancelled: true,
        childCancelled: true,
      },
    ),
    {
      accepted: true,
      decision: "resumeGoal",
      state: { childStatus: "waiting", groupCancelled: false },
    },
  );
  assert.deepEqual(step({ childStatus: "launching" }, { type: "publishGoalStart" }), {
    accepted: true,
    decision: "goalStartPublished",
    state: { childStatus: "waiting" },
  });
  assert.deepEqual(
    step({ childStatus: "waiting", groupCancelled: false }, { type: "goalCancelFailure" }),
    {
      accepted: true,
      decision: "recordGoalCancelFailure",
      state: { childStatus: "waiting", groupCancelled: true },
    },
  );
  for (const launchFailed of [false, true])
    assert.deepEqual(decide({ type: "cancelLaunchResult", launchFailed }), {
      accepted: true,
      decision: launchFailed ? "cancelLaunchSettled" : "cancelLaunchUnconfirmed",
    });
});

test("exit grace and attempt tokens are published by step", () => {
  for (const finishedSince of [undefined, { token: "old", at: 1 }, { token: "run", at: 10 }])
    for (const now of [9, 10, 14, 15, 16]) {
      const state = { finishedSince };
      const result = step(state, { type: "exitGrace", token: "run", now, graceMs: 5 });
      assert.deepEqual(
        result,
        finishedSince?.token !== "run"
          ? {
              accepted: true,
              decision: "stampExitGrace",
              state: { finishedSince: { token: "run", at: now } },
            }
          : {
              accepted: true,
              decision: now - finishedSince.at < 5 ? "waitExitGrace" : "exitGraceElapsed",
              state,
            },
      );
    }
  assert.deepEqual(step({ exitAttempt: "old" }, { type: "publishExitAttempt", token: "new" }), {
    accepted: true,
    decision: "exitAttemptPublished",
    state: { exitAttempt: "new" },
  });
});

test("finished-worker exit checks every independent blocker", () => {
  for (const active of [false, true])
    for (const reaped of [false, true])
      for (const exited of [false, true])
        for (const reaping of [false, true])
          assert.deepEqual(
            decide({ type: "finishedWorkerExitCandidate", active, reaped, exited, reaping }),
            {
              accepted: true,
              decision:
                !active && !reaped && !exited && !reaping ? "collectExitEvidence" : "skipExit",
            },
          );
  const base: Extract<Event, { type: "finishedWorkerExit" }> = {
    type: "finishedWorkerExit",
    active: false,
    reaped: false,
    exited: false,
    reaping: false,
    isGoal: false,
    goalLeftAttempt: false,
    hasVerification: false,
    needsAttention: false,
    hasPendingPrompts: false,
    cancelled: false,
    hasReport: true,
    notificationCurrent: true,
    exitAttemptCurrent: false,
  };
  assert.deepEqual(decide(base), { accepted: true, decision: "exitEligible" });
  const blockers: Array<keyof typeof base> = [
    "active",
    "reaped",
    "exited",
    "reaping",
    "hasVerification",
    "needsAttention",
    "hasPendingPrompts",
  ];
  for (const key of blockers)
    assert.deepEqual(decide({ ...base, [key]: true }), {
      accepted: true,
      decision: "skipExit",
    });
  for (const patch of [
    { isGoal: true, goalLeftAttempt: false },
    { hasReport: false },
    { notificationCurrent: false },
    { exitAttemptCurrent: true },
  ])
    assert.deepEqual(decide({ ...base, ...patch }), {
      accepted: true,
      decision: "skipExit",
    });
  assert.deepEqual(decide({ ...base, isGoal: true, goalLeftAttempt: true }), {
    accepted: true,
    decision: "exitEligible",
  });
  const cancelled = { ...base, cancelled: true, hasReport: false };
  assert.deepEqual(decide(cancelled), { accepted: true, decision: "exitEligible" });
  for (const patch of [
    ...blockers.map((key) => ({ [key]: true })),
    { isGoal: true, goalLeftAttempt: false },
    { notificationCurrent: false },
    { exitAttemptCurrent: true },
  ])
    assert.deepEqual(decide({ ...cancelled, ...patch }), {
      accepted: true,
      decision: "skipExit",
    });
});

test("prompt target distinguishes initial holds, startup holds, running and dead workers", () => {
  const base: Extract<Event, { type: "promptTarget" }> = {
    type: "promptTarget",
    operation: "prompt",
    pending: true,
    hasManifest: false,
    cancelled: false,
    launching: false,
    dead: false,
    exited: false,
  };
  assert.deepEqual(decide(base), { accepted: true, decision: "holdWithInitialPrompt" });
  assert.deepEqual(decide({ ...base, cancelled: true }), {
    accepted: true,
    decision: "continuePrompt",
  });
  assert.deepEqual(decide({ ...base, pending: false, launching: true }), {
    accepted: true,
    decision: "holdAfterStart",
  });
  assert.deepEqual(decide({ ...base, pending: false }), {
    accepted: true,
    decision: "continuePrompt",
  });
  assert.deepEqual(decide({ ...base, hasManifest: true }), {
    accepted: true,
    decision: "continuePrompt",
  });
  assert.deepEqual(decide({ ...base, operation: "resume" }), {
    accepted: true,
    decision: "continuePrompt",
  });
  assert.deepEqual(decide({ ...base, dead: true }), {
    accepted: true,
    decision: "rejectDeadWorker",
  });
  assert.deepEqual(decide({ ...base, dead: true, operation: "resume" }), {
    accepted: true,
    decision: "resumeDeadWorker",
  });
  assert.deepEqual(decide({ ...base, dead: true, exited: true }), {
    accepted: true,
    decision: "resumeDeadWorker",
  });
  assert.deepEqual(decide({ ...base, dead: true, hasManifest: true, exited: false }), {
    accepted: true,
    decision: "rejectDeadWorker",
  });
});

test("post-await exit checks make publication explicit", () => {
  for (const processDead of [false, true])
    assert.deepEqual(decide({ type: "finishedWorkerProcess", processDead }), {
      accepted: true,
      decision: processDead ? "workerAlreadyExited" : "exitWorker",
    });
  assert.deepEqual(step({ childExited: false }, { type: "publishExit", exited: true }), {
    accepted: true,
    decision: "exitPublished",
    state: { childExited: true },
  });
  assert.deepEqual(
    step(
      { childStatus: "waiting", groupCancelled: true },
      { type: "publishPrompt", running: true },
    ),
    {
      accepted: true,
      decision: "promptRunningPublished",
      state: { childStatus: "running", groupCancelled: false },
    },
  );
  assert.deepEqual(
    step({ childStatus: "running" }, { type: "publishCancellation", cancelled: true }),
    {
      accepted: true,
      decision: "cancellationPublished",
      state: { childStatus: "cancelled" },
    },
  );
});
