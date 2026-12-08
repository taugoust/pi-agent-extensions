import assert from "node:assert/strict";
import { test } from "node:test";
import { step, type Event } from "./native-lifecycle-goal-machine.ts";
import type { Status, GoalEvidence, GoalIdentity } from "./native-lifecycle-machine.ts";
const state = Object.freeze({ kind: "goalEvidence" as const });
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
function decide(event: Event) {
  const result = step(state, event);
  assert.equal(result.accepted, true);
  assert.equal(result.state, state);
  return result.decision;
}
test("Goal stop, launch and settle proofs reject incomplete or unknown evidence", () => {
  for (const statusOk of [false, true])
    for (const workerActive of [undefined, false, true, "false"])
      for (const goalStatus of ["active", "complete", "paused", "failed"])
        for (const executionStopped of [undefined, false, true, "true"])
          assert.equal(
            decide({ type: "goalStopProof", statusOk, workerActive, goalStatus, executionStopped }),
            statusOk &&
              workerActive === false &&
              goalStatus !== "active" &&
              executionStopped === true,
          );
  for (const groupPresent of [false, true])
    for (const childPresent of [false, true])
      for (const childStatus of [...statuses, undefined])
        assert.equal(
          decide({ type: "goalLaunchProof", groupPresent, childPresent, childStatus }),
          groupPresent && childPresent && childStatus !== "failed" && childStatus !== "lost",
        );
  for (const now of [99, 100, 101])
    assert.equal(decide({ type: "retryGoalSettle", now, deadline: 100 }), now < 100);
});

test("finished runs require a report only for waiting assignments", () => {
  for (const status of statuses)
    for (const hasReport of [false, true])
      for (const verificationStatus of [undefined, "checking", "passed", "failed"]) {
        const expected = !["pending", "launching", "running", "waiting"].includes(status)
          ? true
          : status === "waiting" && hasReport && verificationStatus !== "checking"
            ? "readReport"
            : false;
        assert.equal(
          decide({ type: "finishedRun", status, hasReport, verificationStatus }),
          expected,
        );
      }
  for (const stopReason of [undefined, null, 3, "", "toolUse", "stop", "error", "aborted"])
    for (const hasOutcome of [false, true])
      assert.equal(
        decide({ type: "finishedReport", stopReason, hasOutcome }),
        (typeof stopReason === "string" && stopReason !== "toolUse") || hasOutcome,
      );
  for (const allowed of [false, true])
    for (const status of statuses)
      assert.equal(
        decide({ type: "idleFinishedWaiter", allowed, status }),
        allowed && status === "waiting",
      );
});
test("parent completion needs an exact recorded Goal attempt", () => {
  const expected: GoalIdentity = {
    ownerSessionId: "owner",
    ownerEpoch: null,
    goalId: "goal",
    taskId: "task",
    jobId: "job",
    childId: "child",
    attempt: 2,
    workerEpoch: null,
  };
  const child = { taskId: "task", jobId: "job", childId: "child", attempt: 2 };
  const entry = { id: "goal", child, status: "complete" };
  const registry = { kind: "registry" as const, expected, sessionId: "owner", entries: [entry] };
  const evidence: GoalEvidence[] = [
    registry,
    { kind: "unavailable", expected },
    { kind: "pending", expected },
    { ...registry, sessionId: "other" },
    { ...registry, entries: [{ ...entry, child: null }] },
    { ...registry, entries: [{ ...entry, status: "active" }] },
    { ...registry, entries: [{ ...entry, id: "other-goal" }] },
    ...["taskId", "jobId", "childId", "attempt"].map((key) => ({
      ...registry,
      entries: [{ ...entry, child: { ...child, [key]: key === "attempt" ? 3 : "other" } }],
    })),
  ];
  for (const [index, fact] of evidence.entries())
    assert.equal(decide({ type: "parentCompleted", evidence: fact }), index === 0);
  for (const assigned of [false, true])
    for (const status of [undefined, null, "complete", "active"])
      for (const parentCompleted of [false, true])
        assert.equal(
          decide({ type: "goalDone", assigned, status, parentCompleted }),
          (assigned && status === "complete") || parentCompleted,
        );
});
test("owner evidence is selected by exact worker session and assignment kind", () => {
  for (const kind of ["goal", "coordinator"] as const)
    for (const assigned of [false, true])
      for (const reaped of [false, true])
        for (const workerSessionId of [undefined, "other", "owner"])
          assert.equal(
            decide({
              type: "ownerCandidate",
              owner: "owner",
              workerSessionId,
              assigned,
              reaped,
              kind,
            }),
            workerSessionId === "owner" && !reaped && (kind === "goal" ? assigned : !assigned),
          );
  for (const attention of [false, true])
    for (const observationError of [false, true])
      for (const finishedRun of [false, true])
        assert.equal(
          decide({ type: "finishedCoordinator", attention, observationError, finishedRun }),
          !attention && !observationError && finishedRun,
        );
});
test("stopped Goal evidence never mistakes a completed or active coordinator for stopped", () => {
  for (const status of statuses)
    for (const observationError of [false, true])
      for (const goalStatus of [
        undefined,
        null,
        "active",
        "complete",
        "paused",
        "blocked",
        "usage_limited",
        "budget_limited",
      ])
        assert.equal(
          decide({ type: "stoppedCoordinator", status, observationError, goalStatus }),
          ["cancelled", "failed", "lost"].includes(status) ||
            (status === "waiting" &&
              !observationError &&
              ["paused", "blocked", "usage_limited", "budget_limited"].includes(goalStatus ?? "")),
        );
  for (const goalDone of [false, true])
    for (const coordinatorStopped of [false, true])
      assert.equal(
        decide({ type: "stoppedGoalEvidence", goalDone, coordinatorStopped }),
        !goalDone && coordinatorStopped,
      );
});
test("post-await Goal evidence chooses continue, completion or a fresh Goal query", () => {
  for (const finishedRun of [false, true])
    for (const parentCompleted of [false, true])
      for (const observationError of [false, true])
        for (const assigned of [false, true])
          for (const status of [undefined, null, "complete", "active"])
            assert.equal(
              decide({
                type: "finishedGoalEvidence",
                finishedRun,
                parentCompleted,
                observationError,
                assigned,
                status,
              }),
              !finishedRun
                ? "continue"
                : parentCompleted
                  ? true
                  : observationError || !assigned || status !== "complete"
                    ? "continue"
                    : "queryGoal",
            );
  for (const goalId of [undefined, "other", "goal"])
    for (const status of [undefined, "active", "complete"])
      for (const executionStopped of [undefined, false, true, "true"])
        assert.equal(
          decide({
            type: "finishedGoalResponse",
            expectedGoalId: "goal",
            goalId,
            status,
            executionStopped,
          }),
          goalId === "goal" && status === "complete" && executionStopped === true,
        );
});
test("idle cancellation retries only a busy worker before its deadline", () => {
  for (const ok of [false, true])
    for (const code of [undefined, "busy", "closed"])
      for (const now of [99, 100, 101])
        assert.equal(
          decide({ type: "retryIdleCancel", ok, code, now, deadline: 100 }),
          !ok && code === "busy" && now < 100,
        );
});
