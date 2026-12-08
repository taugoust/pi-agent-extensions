import assert from "node:assert/strict";
import { test } from "node:test";
import { step, type Event, type Status } from "./native-lifecycle-machine.ts";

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
