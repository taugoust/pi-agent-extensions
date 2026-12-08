import assert from "node:assert/strict";
import { test } from "node:test";
import { step, type Event, type Status } from "./native-lifecycle-observation-machine.ts";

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
const report: Extract<Event, { type: "liveReport" }> = {
  type: "liveReport",
  error: false,
  cancelled: false,
  waiting: false,
  assignedGoalIncomplete: false,
  parentCancelledIdle: false,
};

test("live report settlement applies error, abort, cancellation, waiting precedence", () => {
  for (const status of statuses)
    for (const error of [false, true])
      for (const stopReason of [undefined, "error", "aborted", "stop"])
        for (const cancelled of [false, true])
          for (const waiting of [false, true]) {
            const event = { ...report, error, stopReason, cancelled, waiting };
            const result = step({ kind: "child", status }, event);
            const expected =
              error || stopReason === "error"
                ? "failed"
                : stopReason === "aborted" || cancelled
                  ? "cancelled"
                  : waiting
                    ? "waiting"
                    : "completed";
            assert.deepEqual(result, {
              accepted: true,
              state: { kind: "child", status: expected },
            });
          }
});

test("live report waiting facts and Goal/cancelled-idle overrides are honored", () => {
  for (const waiting of [false, true]) {
    assert.equal(
      (step({ kind: "child", status: "running" }, { ...report, waiting }) as any).state.status,
      waiting ? "waiting" : "completed",
    );
  }
  assert.equal(
    (
      step(
        { kind: "child", status: "failed" },
        { ...report, error: true, assignedGoalIncomplete: true },
      ) as any
    ).state.status,
    "waiting",
  );
  assert.equal(
    (
      step(
        { kind: "child", status: "running" },
        { ...report, assignedGoalIncomplete: true, parentCancelledIdle: true },
      ) as any
    ).state.status,
    "cancelled",
  );
});

test("raw report evidence decides every waiting reason without coercing unknown facts", () => {
  for (const verificationRequired of [false, true])
    for (const outcomeState of [undefined, "delivered", "partial"])
      for (const waitingOnJobs of [undefined, false, true, "true"])
        for (const activeJobs of [undefined, 0, 1, -1, 0.5, "1", NaN])
          for (const verificationStatus of [undefined, "checking", "passed"])
            for (const hasOutcome of [false, true])
              for (const stopReason of ["stop", "toolUse"]) {
                const waiting = {
                  verificationRequired,
                  outcomeState,
                  waitingOnJobs,
                  activeJobs,
                  verificationStatus,
                  hasOutcome,
                };
                const expected =
                  (verificationRequired && outcomeState !== "delivered") ||
                  waitingOnJobs === true ||
                  (Number.isSafeInteger(activeJobs) && (activeJobs as number) > 0) ||
                  (verificationRequired && verificationStatus === "checking") ||
                  (stopReason === "toolUse" && !hasOutcome);
                const result = step(
                  { kind: "child", status: "running" },
                  { ...report, stopReason, waiting },
                );
                assert.equal((result as any).state.status, expected ? "waiting" : "completed");
              }
});

test("launch publication records start, skip, and stopped versus unresolved failure", () => {
  for (const status of statuses) {
    assert.equal(
      (step({ kind: "child", status }, { type: "prepareLaunch" }) as any).state.status,
      "pending",
    );
    assert.equal(
      (step({ kind: "child", status }, { type: "beginLaunch" }) as any).state.status,
      "launching",
    );
    assert.equal(
      (step({ kind: "child", status }, { type: "skipLaunch" }) as any).state.status,
      "skipped",
    );
    assert.equal(
      (step({ kind: "child", status }, { type: "launchFailurePublished", stopped: true }) as any)
        .state.status,
      "failed",
    );
    assert.equal(
      (step({ kind: "child", status }, { type: "launchFailurePublished", stopped: false }) as any)
        .state.status,
      "launching",
    );
  }
});

test("unstarted launch publication preserves the authoritative launch-policy status", () => {
  for (const status of statuses)
    for (const policyStatus of [...statuses, undefined]) {
      assert.deepEqual(
        step(
          { kind: "child", status },
          {
            type: "unstartedLaunchPublished",
            policyStatus,
          },
        ),
        { accepted: true, state: { kind: "child", status: policyStatus ?? "failed" } },
      );
    }
});

test("reaped observation publishes lost only when an active worker lacks settlement", () => {
  for (const active of [false, true])
    for (const retainedSettled of [false, true]) {
      const status = active && !retainedSettled ? "lost" : "running";
      assert.deepEqual(
        step({ kind: "child", status: "running" }, { type: "reaped", active, retainedSettled }),
        { accepted: true, state: { kind: "child", status } },
      );
    }
});

test("activity sets running and initial launch publishes only after confirmation", () => {
  for (const status of statuses) {
    assert.deepEqual(step({ kind: "child", status }, { type: "liveActivity" }), {
      accepted: true,
      state: { kind: "child", status: "running" },
    });
    assert.equal(
      (step({ kind: "child", status }, { type: "initialLaunchPublished", confirmed: false }) as any)
        .state.status,
      status,
    );
    assert.equal(
      (step({ kind: "child", status }, { type: "initialLaunchPublished", confirmed: true }) as any)
        .state.status,
      status === "launching" ? "running" : status,
    );
  }
});

test("workerGone preserves inactive state and leaves Goal coordinators unexited", () => {
  for (const status of statuses) {
    assert.deepEqual(
      step(
        { kind: "child", status },
        {
          type: "workerGone",
          active: false,
          assignedGoal: false,
          retainedSettled: false,
          retainedWaiting: false,
        },
      ),
      { accepted: true, state: { kind: "child", status }, exited: true },
    );
    assert.deepEqual(
      step(
        { kind: "child", status },
        {
          type: "workerGone",
          active: true,
          assignedGoal: true,
          retainedSettled: true,
          retainedWaiting: false,
        },
      ),
      { accepted: true, state: { kind: "child", status: "lost" } },
    );
  }
});

test("workerGone retains settled non-waiting work and loses unfinished or waiting work", () => {
  for (const retainedSettled of [false, true])
    for (const retainedWaiting of [false, true]) {
      const finished = retainedSettled && !retainedWaiting;
      const status = retainedSettled ? (retainedWaiting ? "waiting" : "completed") : "running";
      assert.deepEqual(
        step(
          { kind: "child", status },
          {
            type: "workerGone",
            active: true,
            assignedGoal: false,
            retainedSettled,
            retainedWaiting,
          },
        ),
        {
          accepted: true,
          state: { kind: "child", status: finished ? "completed" : "lost" },
          exited: true,
        },
      );
    }
});

test("all decisions explicitly reject a group state without mutation", () => {
  const events: Event[] = [
    { type: "liveActivity" },
    report,
    {
      type: "workerGone",
      active: true,
      assignedGoal: false,
      retainedSettled: false,
      retainedWaiting: false,
    },
    { type: "initialLaunchPublished", confirmed: true },
    { type: "prepareLaunch" },
    { type: "beginLaunch" },
    { type: "skipLaunch" },
    { type: "launchFailurePublished", stopped: true },
    { type: "unstartedLaunchPublished", policyStatus: "failed" },
    { type: "reaped", active: false, retainedSettled: false },
  ];
  for (const event of events) {
    const state = Object.freeze({ kind: "group" as const, reaping: false });
    assert.deepEqual(step(state, event), { accepted: false, reason: "wrongState" });
    assert.equal(state.reaping, false);
  }
});
