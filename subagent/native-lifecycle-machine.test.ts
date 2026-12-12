import assert from "node:assert/strict";
import { test } from "node:test";
import {
  step,
  type Event,
  type GoalEvidence,
  type GoalIdentity,
  type Status,
} from "./native-lifecycle-machine.ts";

const statuses: Status[] = [
  "pending",
  "launching",
  "running",
  "waiting",
  "completed",
  "failed",
  "cancelled",
  "lost",
  "skipped",
];
const reap: Extract<Event, { type: "admitReap" }> = {
  type: "admitReap",
  children: [],
  allowFinishedWaiters: false,
  descendantBlockers: [],
};
const settle: Extract<Event, { type: "settleRetained" }> = {
  type: "settleRetained",
  error: false,
  cancelled: false,
  waiting: false,
};

test("retained settlement covers every source and all precedence combinations", () => {
  for (const status of statuses)
    for (const error of [false, true])
      for (const stopReason of [undefined, "error", "aborted", "stop"])
        for (const cancelled of [false, true])
          for (const waiting of [false, true]) {
            const state = Object.freeze({ kind: "child" as const, status });
            const event = Object.freeze({ ...settle, error, stopReason, cancelled, waiting });
            const expected =
              error || stopReason === "error"
                ? "failed"
                : cancelled || stopReason === "aborted"
                  ? "cancelled"
                  : waiting
                    ? "waiting"
                    : "completed";
            assert.deepEqual(step(state, event), {
              accepted: true,
              state: { kind: "child", status: expected },
            });
            assert.equal(state.status, status);
          }
});

test("reap tests every child status and both finished Goal hold facts", () => {
  for (const status of statuses)
    for (const allowFinishedWaiters of [false, true])
      for (const finishedGoal of [false, true]) {
        const result = step(
          { kind: "group", reaping: false },
          {
            ...reap,
            children: [{ status, finishedGoal }],
            allowFinishedWaiters,
          },
        );
        const reason =
          status === "running" || (status === "waiting" && !(allowFinishedWaiters && finishedGoal))
            ? "busy"
            : status === "pending" || status === "launching"
              ? "pending"
              : undefined;
        assert.deepEqual(
          result,
          reason
            ? { accepted: false, reason }
            : {
                accepted: true,
                state: { kind: "group", reaping: true },
              },
        );
      }
});

test("Goal coordinator integration worktrees never borrow a shared or borrowed checkout", () => {
  const decide = (event: Extract<Event, { type: "coordinatorWorktree" }>) => {
    const result = step({ kind: "child", status: "pending" }, event);
    assert.ok("decision" in result);
    return result.decision;
  };
  assert.equal(
    decide({
      type: "coordinatorWorktree",
      gitCheckout: false,
      retainedWorktree: false,
      borrowedWorktree: false,
    }),
    "skip",
  );
  assert.equal(
    decide({
      type: "coordinatorWorktree",
      gitCheckout: true,
      retainedWorktree: true,
      borrowedWorktree: false,
    }),
    "reuse",
  );
  for (const retainedWorktree of [false, true])
    assert.equal(
      decide({
        type: "coordinatorWorktree",
        gitCheckout: true,
        retainedWorktree,
        borrowedWorktree: true,
      }),
      "create",
    );
});

test("live legacy Goal coordinators cannot resume from a shared Git checkout", () => {
  const decide = (event: Extract<Event, { type: "coordinatorResume" }>) => {
    const result = step({ kind: "child", status: "waiting" }, event);
    assert.ok("decision" in result);
    return result.decision;
  };
  assert.equal(
    decide({
      type: "coordinatorResume",
      gitCheckout: true,
      priorProcessDead: false,
      ownedIntegrationWorktree: false,
    }),
    "stop-and-relaunch",
  );
  assert.equal(
    decide({
      type: "coordinatorResume",
      gitCheckout: true,
      priorProcessDead: false,
      ownedIntegrationWorktree: true,
    }),
    "reuse",
  );
  assert.equal(
    decide({
      type: "coordinatorResume",
      gitCheckout: false,
      priorProcessDead: false,
      ownedIntegrationWorktree: false,
    }),
    "reuse",
  );
  assert.equal(
    decide({
      type: "coordinatorResume",
      gitCheckout: true,
      priorProcessDead: true,
      ownedIntegrationWorktree: false,
    }),
    "relaunch",
  );
});

test("empty and terminal groups admit but descendants independently hold reap", () => {
  assert.deepEqual(step({ kind: "group", reaping: false }, reap), {
    accepted: true,
    state: { kind: "group", reaping: true },
  });
  assert.deepEqual(
    step(
      { kind: "group", reaping: false },
      {
        ...reap,
        descendantBlockers: ["exact-group/exact-child waiting"],
      },
    ),
    { accepted: false, reason: "descendants" },
  );
});

test("rejection precedence is existing flight then busy then pending then descendants", () => {
  const event = {
    ...reap,
    children: [
      { status: "pending" as const, finishedGoal: false },
      { status: "running" as const, finishedGoal: false },
    ],
    descendantBlockers: ["child"],
  };
  assert.deepEqual(step({ kind: "group", reaping: true }, event), {
    accepted: false,
    reason: "alreadyReaping",
  });
  assert.deepEqual(step({ kind: "group", reaping: false }, event), {
    accepted: false,
    reason: "busy",
  });
  assert.deepEqual(
    step(
      { kind: "group", reaping: false },
      {
        ...event,
        children: event.children.slice(0, 1),
      },
    ),
    { accepted: false, reason: "pending" },
  );
});

test("process proof keeps absent, alive, dead, and unknown distinct", () => {
  const decide = (event: Event) => {
    const result = step({ kind: "child", status: "completed" }, event);
    assert.ok("decision" in result);
    return result.decision;
  };
  for (const launchDidNothing of [false, true]) {
    assert.equal(
      decide({
        type: "processProof",
        manifest: "absent",
        launchDidNothing,
        inspection: "unknown",
      }),
      launchDidNothing,
    );
  }
  assert.equal(
    decide({
      type: "processProof",
      manifest: "present",
      launchDidNothing: false,
      inspection: "dead",
    }),
    true,
  );
  assert.equal(
    decide({
      type: "processProof",
      manifest: "present",
      launchDidNothing: false,
      inspection: "alive",
    }),
    false,
  );
  assert.equal(
    decide({
      type: "processProof",
      manifest: "present",
      launchDidNothing: false,
      inspection: "unknown",
    }),
    "unknown",
  );
});

test("Goal evidence compares session and full child attempt identity in the reducer", () => {
  const expected: GoalIdentity = {
    ownerSessionId: "owner-session",
    ownerEpoch: null,
    goalId: "goal-1",
    taskId: "task-1",
    jobId: "group-1",
    childId: "child-1",
    attempt: 2,
    workerEpoch: null,
  };
  const record = (
    child: Extract<GoalEvidence, { kind: "registry" }>["entries"][number]["child"],
    status = "active",
    sessionId = expected.ownerSessionId,
  ): GoalEvidence => ({
    kind: "registry",
    expected,
    sessionId,
    entries: [{ id: expected.goalId, status, child }],
  });
  const decide = (type: "goalLeftAttempt" | "goalRecordsAttempt", evidence: GoalEvidence) => {
    const result = step({ kind: "child", status: "completed" }, { type, evidence });
    assert.ok("decision" in result);
    return result.decision;
  };
  const exact = { taskId: "task-1", jobId: "group-1", childId: "child-1", attempt: 2 };
  assert.equal(decide("goalLeftAttempt", record(null)), true);
  assert.equal(decide("goalLeftAttempt", record(exact)), false);
  assert.equal(decide("goalLeftAttempt", record(exact, "paused")), true);
  for (const field of ["jobId", "childId", "attempt"] as const) {
    const mismatch =
      field === "attempt"
        ? { ...exact, attempt: 3 }
        : field === "jobId"
          ? { ...exact, jobId: "different" }
          : { ...exact, childId: "different" };
    assert.equal(decide("goalLeftAttempt", record(mismatch)), field === "attempt");
    assert.equal(decide("goalRecordsAttempt", record(mismatch)), false);
  }
  assert.equal(decide("goalLeftAttempt", record(exact, "active", "other-session")), "unknown");
  for (const kind of ["pending", "unavailable"] as const) {
    assert.equal(decide("goalLeftAttempt", { kind, expected }), "unknown");
    assert.equal(decide("goalRecordsAttempt", { kind, expected }), "unknown");
  }
  assert.equal(decide("goalRecordsAttempt", record(exact)), true);
  assert.equal(decide("goalRecordsAttempt", record(null)), false);
  const wrongGoal = {
    ...record(exact),
    entries: [{ id: "other-goal", status: "active", child: exact }],
  };
  assert.equal(decide("goalLeftAttempt", wrongGoal), true);
  assert.equal(decide("goalRecordsAttempt", wrongGoal), false);
});

test("descendant evidence and Goal auto-reap candidates are explicit", () => {
  const decide = (event: Event) => {
    const result = step({ kind: "child", status: "completed" }, event);
    assert.ok("decision" in result);
    return result.decision;
  };
  assert.equal(decide({ type: "descendantsReaped", groups: [] }), true);
  assert.equal(decide({ type: "descendantsReaped", groups: [[], [true], [true, true]] }), true);
  assert.equal(decide({ type: "descendantsReaped", groups: [[true], [true, false]] }), false);
  assert.equal(decide({ type: "descendantsReaped", groups: "unknown" }), "unknown");
  const candidate = {
    type: "goalAttemptCandidate" as const,
    background: true,
    groupReaping: false,
    reapReserved: false,
    childCount: 1,
    assignedGoal: true,
    childReaped: false,
    status: "completed" as const,
  };
  assert.equal(decide(candidate), true);
  for (const patch of [
    { background: false },
    { groupReaping: true },
    { reapReserved: true },
    { childCount: 2 },
    { assignedGoal: false },
    { childReaped: true },
    { status: "waiting" as const },
  ])
    assert.equal(decide({ ...candidate, ...patch }), false);
});

test("auto-reap gates completion delivery and descendant settlement", () => {
  const result = (event: Extract<Event, { type: "autoReap" }>) => {
    const decision = step({ kind: "child", status: "completed" }, event);
    assert.ok("decision" in decision);
    return decision.decision;
  };
  const ready = {
    type: "autoReap" as const,
    completionDelivered: true,
    descendantsReaped: true,
  };
  assert.equal(result(ready), true);
  assert.equal(result({ ...ready, completionDelivered: false }), false);
  assert.equal(result({ ...ready, descendantsReaped: false }), false);
});

test("scheduler owner leases require exact process-gone evidence", () => {
  for (const ownerProcessGone of [false, "unknown", true] as const) {
    const result = step(
      { kind: "child", status: "completed" },
      {
        type: "schedulerLeaseAdmission",
        ownerProcessGone,
      },
    );
    assert.deepEqual(result, {
      accepted: true,
      decision: ownerProcessGone === true,
    });
  }
});

test("restoring a reaping fence retains live or unknown owners and clears dead or legacy", () => {
  for (const ownerLiveness of ["alive", "unknown", "dead", "legacy", "completed"] as const) {
    const result = step(
      { kind: "group", reaping: true },
      { type: "restoreReapingFence", reaping: true, ownerLiveness },
    );
    assert.deepEqual(result, {
      accepted: true,
      decision: ownerLiveness === "alive" || ownerLiveness === "unknown",
    });
    assert.deepEqual(
      step(
        { kind: "group", reaping: false },
        { type: "restoreReapingFence", reaping: false, ownerLiveness },
      ),
      { accepted: true, decision: false },
    );
  }
});

test("auto-reap descendant cascade requires exited owners, settled trees and all leases", () => {
  const decide = (descendants: Extract<Event, { type: "autoReapDescendants" }>["descendants"]) => {
    const result = step(
      { kind: "child", status: "completed" },
      { type: "autoReapDescendants", descendants },
    );
    assert.ok("decision" in result);
    return result.decision;
  };
  const finishedOwner = { ownerProcessGone: true, settled: true, leaseAvailable: true };
  assert.equal(decide([finishedOwner]), true);
  assert.equal(decide([{ ...finishedOwner, ownerProcessGone: false }]), false);
  assert.equal(decide([{ ...finishedOwner, ownerProcessGone: "unknown" }]), "unknown");
  assert.equal(decide([{ ...finishedOwner, settled: false }]), false);
  assert.equal(decide([{ ...finishedOwner, leaseAvailable: false }]), false);
  assert.equal(
    decide([finishedOwner, { ...finishedOwner, settled: false }]),
    false,
    "one blocker refuses the entire cascade",
  );
});

test("settled and explicit reap decisions cover staged evidence and rechecks", () => {
  const decide = (event: Event) => {
    const result = step({ kind: "child", status: "completed" }, event);
    assert.ok("decision" in result);
    return result.decision;
  };
  const candidate = {
    type: "settledReapCandidate" as const,
    background: true,
    groupReaping: false,
    reapReserved: false,
    childReaped: false,
    status: "completed" as const,
    goalAssigned: false,
    hasVerification: false,
    cleanupWorktreeRequested: false,
    cleanupWorktreesOnReap: false,
    unfinishedWorktree: false,
  };
  assert.equal(decide(candidate), true);
  assert.equal(decide({ ...candidate, unfinishedWorktree: true }), false);
  assert.equal(decide({ type: "settledReapNotificationProof", notificationCurrent: true }), true);
  assert.equal(decide({ type: "settledReapNotificationProof", notificationCurrent: false }), false);
  assert.equal(decide({ ...candidate, hasVerification: true }), false);
  assert.equal(decide({ ...candidate, cleanupWorktreeRequested: true }), false);
  assert.equal(decide({ ...candidate, cleanupWorktreesOnReap: true }), false);
  assert.equal(
    decide({ type: "settledReapProcessProof", exited: false, neverLaunched: true }),
    true,
  );
  assert.equal(
    decide({ type: "settledReapProcessProof", exited: false, neverLaunched: false }),
    false,
  );
  assert.equal(decide({ type: "settledReapDeliveryProof", completionDelivered: true }), true);
  assert.equal(decide({ type: "settledReapDeliveryProof", completionDelivered: false }), false);
  assert.equal(
    decide({
      type: "reapAfterExitCandidate",
      background: false,
      childReaped: false,
      status: "completed",
      goalAssigned: false,
      hasVerification: false,
      cleanupWorktreeRequested: false,
      cleanupWorktreesOnReap: false,
      unfinishedWorktree: false,
    }),
    false,
  );
  const exitCandidate = {
    type: "reapAfterExitCandidate" as const,
    background: true,
    childReaped: false,
    status: "completed" as const,
    goalAssigned: false,
    hasVerification: false,
    cleanupWorktreeRequested: false,
    cleanupWorktreesOnReap: false,
    unfinishedWorktree: false,
  };
  assert.equal(decide(exitCandidate), true);
  assert.equal(decide({ ...exitCandidate, unfinishedWorktree: true }), false);
  assert.equal(
    decide({ type: "reapChildAdmission", status: "running", allowFinishedWaiter: true }),
    false,
  );
  assert.equal(
    decide({ type: "reapChildAdmission", status: "waiting", allowFinishedWaiter: false }),
    false,
  );
  assert.equal(
    decide({ type: "reapChildAdmission", status: "waiting", allowFinishedWaiter: true }),
    true,
  );
  assert.equal(decide({ type: "prepareReapAdmission", children: [] }), true);
  assert.equal(
    decide({
      type: "prepareReapAdmission",
      children: [{ status: "waiting", finishedWaiter: true }],
    }),
    true,
  );
  assert.equal(
    decide({
      type: "prepareReapAdmission",
      children: [{ status: "waiting", finishedWaiter: false }],
    }),
    false,
  );
});

test("reap and exit completion publish reducer state patches only with proof", () => {
  const child = { kind: "child" as const, status: "completed" as const };
  assert.deepEqual(step(child, { type: "markExited", processProof: true }), {
    accepted: true,
    state: { ...child, exited: true },
  });
  assert.deepEqual(step(child, { type: "markExited", processProof: "unknown" }), {
    accepted: false,
    reason: "evidenceUnavailable",
  });
  assert.deepEqual(step(child, { type: "markReaped", cleanupComplete: true }), {
    accepted: true,
    state: { ...child, reaped: true },
  });
  assert.deepEqual(step(child, { type: "markReaped", cleanupComplete: false }), {
    accepted: false,
    reason: "incompleteCleanup",
  });
  assert.deepEqual(
    step(
      { kind: "group", reaping: true },
      {
        type: "finishGroupReap",
        childrenReaped: [true, true],
      },
    ),
    {
      accepted: true,
      state: { kind: "group", reaping: false, allChildrenReaped: true },
    },
  );
  assert.deepEqual(
    step(
      { kind: "group", reaping: true },
      {
        type: "finishGroupReap",
        childrenReaped: [true, false],
      },
    ),
    {
      accepted: true,
      state: { kind: "group", reaping: false, allChildrenReaped: false },
    },
  );
  assert.deepEqual(
    step(
      { kind: "group", reaping: false },
      {
        type: "reapFlightOwner",
        closed: false,
        ownerMatches: true,
      },
    ),
    { accepted: true, decision: true },
  );
  assert.deepEqual(
    step(
      { kind: "group", reaping: false },
      {
        type: "reapFlightOwner",
        closed: true,
        ownerMatches: true,
      },
    ),
    { accepted: true, decision: false },
  );
});

test("cross-machine events explicitly reject without mutating state", () => {
  assert.deepEqual(step({ kind: "child", status: "completed" }, reap), {
    accepted: false,
    reason: "wrongState",
  });
  assert.deepEqual(step({ kind: "group", reaping: false }, settle), {
    accepted: false,
    reason: "wrongState",
  });
});
