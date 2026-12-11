import assert from "node:assert/strict";
import { test } from "node:test";
import {
  step,
  type Publication,
  type Event,
  type State,
} from "./native-lifecycle-publication-machine.ts";
const empty: Publication = { kind: "publication" };
const facts = {
  token: "run",
  now: 100,
  reaped: false,
  finished: true,
  activeGoal: false,
  background: true,
  guidanceYielded: false,
};
function accepted(state: State, event: Event) {
  const result = step(state, event);
  assert.equal(result.accepted, true);
  if (!result.accepted) throw new Error(result.reason);
  return result;
}
function reject(state: State, event: Event, reason: string) {
  assert.deepEqual(step(state, event), { accepted: false, reason });
}
for (const type of ["eligible", "prepare"] as const) {
  reject(empty, { type, ...facts, reaped: true }, "unfinished");
  reject(empty, { type, ...facts, finished: false }, "unfinished");
  reject(empty, { type, ...facts, activeGoal: true }, "activeGoal");
  accepted(empty, { type, ...facts });
}
for (const key of ["delivered", "failure"] as const) {
  const state =
    key === "delivered"
      ? { ...empty, delivered: "run" }
      : { ...empty, failure: { token: "run", attempts: 5, error: "failure" } };
  reject(state, { type: "prepare", ...facts }, "alreadyPublished");
  accepted(state, { type: "prepare", ...facts, token: "next" });
}
const retry = { token: "run", attempts: 1, error: "failure", retryAt: 101 };
reject({ ...empty, retry }, { type: "prepare", ...facts }, "retryLater");
accepted({ ...empty, retry }, { type: "prepare", ...facts, now: 101 });
const changed = accepted({ ...empty, retry }, { type: "prepare", ...facts, token: "next" });
assert.equal(changed.state.kind === "publication" && changed.state.retry, undefined);
for (const background of [false, true])
  for (const guidanceYielded of [false, true]) {
    const result = accepted(empty, { type: "prepare", ...facts, background, guidanceYielded });
    assert.equal(result.effect, background || guidanceYielded ? "notify" : undefined);
    if (!background && !guidanceYielded)
      assert.equal(result.state.kind === "publication" && result.state.delivered, "run");
  }
let publication: State = empty;
for (const [index, delay] of [1000, 5000, 15000, 60000, undefined].entries()) {
  const result = accepted(publication, {
    type: "published",
    token: "run",
    accepted: false,
    error: "failure",
    now: 100,
  });
  assert.equal(result.state.kind, "publication");
  if (result.state.kind !== "publication") throw new Error("wrong state");
  assert.equal(result.state.retry?.retryAt, delay === undefined ? undefined : delay + 100);
  assert.equal(result.state.retry?.attempts ?? result.state.failure?.attempts, index + 1);
  assert.equal(result.effect, delay === undefined ? "saveFailure" : undefined);
  publication = result.state;
}
const published = accepted(
  { ...empty, retry },
  {
    type: "published",
    token: "run",
    accepted: true,
    error: "",
    now: 0,
  },
);
assert.equal(published.state.kind === "publication" && published.state.delivered, "run");
assert.equal(published.state.kind === "publication" && published.state.retry, undefined);
const reset = accepted(
  { ...empty, retry },
  {
    type: "published",
    token: "next",
    accepted: false,
    error: "failure",
    now: 0,
  },
);
assert.equal(reset.state.kind === "publication" && reset.state.retry?.attempts, 1);
const a = {},
  b = {};
const flights: State = { kind: "flights", reaps: [] };
accepted(flights, { type: "inspectRefresh" });
reject(empty, { type: "inspectRefresh" }, "wrongState");
const begun = accepted(flights, { type: "beginRefresh", flight: a }).state;
reject(begun, { type: "inspectRefresh" }, "refreshOwned");
reject(begun, { type: "beginRefresh", flight: b }, "refreshOwned");
reject(begun, { type: "endRefresh", flight: b }, "notOwner");
assert.deepEqual(accepted(begun, { type: "endRefresh", flight: a }).state, {
  ...flights,
  refresh: undefined,
});
const reaping = accepted(flights, { type: "beginReap", flight: a }).state;
reject(reaping, { type: "beginReap", flight: a }, "alreadyOwned");
reject(reaping, { type: "endReap", flight: b }, "notOwner");
const both = accepted(reaping, { type: "beginReap", flight: b }).state;
assert.deepEqual(accepted(both, { type: "endReap", flight: a }).state, {
  kind: "flights",
  reaps: [b],
});
for (const event of [
  { type: "eligible", ...facts },
  { type: "prepare", ...facts },
  { type: "published", token: "run", accepted: true, error: "", now: 0 },
] as Event[])
  reject(flights, event, "wrongState");
for (const type of ["beginRefresh", "endRefresh", "beginReap", "endReap"] as const)
  reject(empty, { type, flight: a }, "wrongState");
const scan = { kind: "refresh" as const, closed: false, owner: "owner" };
const group = { type: "scanGroup" as const, owner: "owner", reaping: false };
accepted(scan, group);
reject({ ...scan, closed: true }, group, "closed");
reject(scan, { ...group, owner: "other" }, "otherOwner");
reject(scan, { ...group, reaping: true }, "reaping");
reject(empty, group, "wrongState");
for (const background of [false, true])
  for (const cancelled of [false, true])
    for (const currentParentToken of ["exact", "other", undefined]) {
      const event = {
        type: "foregroundLease" as const,
        background,
        cancelled,
        parentOwnerToken: "exact",
        currentParentToken,
      };
      const result = accepted(scan, event);
      assert.equal(
        result.cancelForeground,
        !background && !cancelled && currentParentToken !== "exact",
      );
      reject(empty, event, "wrongState");
    }
for (const report of [undefined, "report-path"])
  for (const attempt of [undefined, 1, 2])
    for (const sequence of [undefined, 0, 3])
      for (const waiting of [false, true])
        for (const waitingSummary of [undefined, "same summary", "changed summary"])
          for (const verificationRequired of [false, true])
            for (const verificationStatus of [undefined, "passed", "checking", "failed"]) {
              const event = {
                type: "identifyToken" as const,
                report,
                attempt,
                sequence,
                waiting,
                waitingSummary,
                verificationRequired,
                verificationStatus,
              };
              const result = accepted(empty, event);
              const run = waiting
                ? `waiting:${attempt ?? 1}:${waitingSummary ?? ""}`
                : (report ?? `terminal:${attempt ?? 1}:${sequence ?? 0}`);
              assert.equal(
                result.token,
                verificationRequired
                  ? `${run}:verification:${verificationStatus ?? "unavailable"}`
                  : run,
              );
              reject(flights, event, "wrongState");
            }
test("waiting publication identity ignores self-wakes but tracks real summary changes", () => {
  const identify = (sequence: number, waitingSummary: string, report?: string) =>
    accepted(empty, {
      type: "identifyToken",
      report,
      attempt: 2,
      sequence,
      waiting: true,
      waitingSummary,
      verificationRequired: false,
    }).token;
  assert.equal(identify(1, "same", "report-1"), identify(9, "same", "report-2"));
  assert.notEqual(identify(9, "same", "report-2"), identify(10, "changed", "report-3"));
});
for (const verificationRequired of [false, true])
  for (const deliveredClaim of [false, true])
    for (const verificationStatus of [undefined, "passed", "checking", "failed", "unavailable"]) {
      const event = {
        type: "notificationState" as const,
        status: "completed",
        verificationRequired,
        deliveredClaim,
        verificationStatus,
      };
      assert.equal(
        accepted(empty, event).notificationStatus,
        verificationRequired &&
          deliveredClaim &&
          !["passed", "checking"].includes(verificationStatus!)
          ? "failed"
          : "completed",
      );
      reject(flights, event, "wrongState");
    }
const context = { kind: "context" as const, owner: "owner", closed: false, reapReserved: false };
for (const closed of [false, true])
  for (const reapReserved of [false, true])
    for (const aborted of [false, true])
      for (const checkReservation of [false, true])
        for (const expectedOwner of [undefined, "owner", "other"]) {
          const current = { ...context, closed, reapReserved };
          const event = { type: "context" as const, expectedOwner, aborted, checkReservation };
          const reason = aborted
            ? "aborted"
            : closed
              ? "closed"
              : reapReserved && checkReservation
                ? "cleanupReserved"
                : expectedOwner === "other"
                  ? "otherOwner"
                  : undefined;
          if (reason) reject(current, event, reason);
          else assert.equal(accepted(current, event).state, current);
        }
reject(empty, { type: "context", aborted: false }, "wrongState");
reject({ ...context, reapReserved: true }, { type: "context", aborted: false }, "cleanupReserved");
const limitEvent = { type: "groupLimit" as const, owner: "owner", groups: [], limit: 1 };
accepted(context, limitEvent);
reject(empty, limitEvent, "wrongState");
for (const status of [
  "pending",
  "launching",
  "running",
  "waiting",
  "completed",
  "failed",
  "cancelled",
  "lost",
  "skipped",
])
  for (const owner of ["owner", "other"])
    for (const limit of [0, 1, 2]) {
      const event = { ...limitEvent, groups: [{ owner, statuses: [status] }], limit };
      const active =
        owner === "owner" && ["pending", "launching", "running", "waiting"].includes(status);
      if (Number(active) >= limit) reject(context, event, "groupLimit");
      else accepted(context, event);
    }
console.log("Native lifecycle publication transitions passed");
