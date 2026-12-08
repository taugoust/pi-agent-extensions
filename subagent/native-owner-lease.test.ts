import assert from "node:assert/strict";
import { test } from "node:test";
import {
  step,
  unownedLease,
  type LeaseState,
  type LeaseEvent,
  type LeaseEffect,
} from "./native-owner-lease.ts";
import {
  step as evidenceStep,
  type EvidenceState,
  type EvidenceEvent,
  type ProcessLiveness,
} from "../shared/process-owner-evidence.ts";

function check(state: LeaseState, event: LeaseEvent, effect: LeaseEffect, phase = state.phase) {
  const result = step(state, event);
  assert.equal(result.accepted, true);
  if (!result.accepted) throw new Error("Unexpected rejection");
  assert.equal(result.effect, effect);
  assert.equal(result.state.phase, phase);
  return result.state;
}
const candidate: LeaseState = { phase: "candidate", attempts: 1 };
const foreign: LeaseState = { phase: "foreign", attempts: 1 };
const stale: LeaseState = { phase: "stale", attempts: 1 };
const owned: LeaseState = { phase: "owned", attempts: 1 };
const observer: LeaseState = { phase: "observer", attempts: 1 };

test("acquisition, publication recovery, retries and bounded exhaustion", () => {
  assert.deepEqual(check(unownedLease, { type: "acquire" }, "publish", "candidate"), candidate);
  check(stale, { type: "acquire" }, "publish", "candidate");
  check({ phase: "unowned", attempts: 4 }, { type: "acquire" }, "refuse");
  for (const success of [false, true])
    for (const exactCandidate of [false, true]) {
      for (const missing of [false, true]) {
        check(
          candidate,
          {
            type: "published",
            success,
            candidate: { name: "owner-a", contents: "a" },
            published: exactCandidate ? { name: "owner-a", contents: "a" } : undefined,
            missing,
          },
          success || exactCandidate ? "acquired" : missing ? "retry" : "inspect",
          success || exactCandidate ? "owned" : missing ? "unowned" : "foreign",
        );
      }
    }
});
test("publication identity compares both unique filename and exact contents", () => {
  for (const published of [
    { name: "other", contents: "a" },
    { name: "owner-a", contents: "other" },
  ])
    check(
      candidate,
      {
        type: "published",
        success: false,
        candidate: { name: "owner-a", contents: "a" },
        published,
        missing: false,
      },
      "inspect",
      "foreign",
    );
});
test("inspection refuses unknown and live evidence, including legacy locks", () => {
  for (const format of ["unsafe", "legacy", "directory"] as const) {
    for (const liveness of ["unknown", "alive", "dead"] as const) {
      const retire = format !== "unsafe" && liveness === "dead";
      check(
        foreign,
        { type: "inspect", format, liveness },
        retire ? (format === "legacy" ? "retire-legacy" : "retire-owner") : "refuse",
        retire ? "stale" : "foreign",
      );
    }
  }
  for (const observed of [undefined, "changed"])
    check(stale, { type: "retire", expected: "a", observed }, "retry");
  check(stale, { type: "retire", expected: "a", observed: "a" }, "retire-owner");
  check(unownedLease, { type: "legacy-moved", expected: "a", observed: "b" }, "restore-legacy");
  check(unownedLease, { type: "legacy-moved", expected: "a", observed: "a" }, "discard-legacy");
  for (const record of [undefined, {}, { pid: 1 }, { pid: 1.5, token: "t" }])
    check(unownedLease, { type: "legacy-record", record }, "refuse");
  check(unownedLease, { type: "legacy-record", record: { pid: 1, token: "t" } }, "probe-legacy");
  check(unownedLease, { type: "legacy-token", expected: "t", observed: "t" }, "refuse");
  for (const observed of [undefined, "other"])
    check(unownedLease, { type: "legacy-token", expected: "t", observed }, "retire-legacy");
});
test("observer leases, exact release, held evidence and local wait precedence", () => {
  check(owned, { type: "observe" }, "observe", "observer");
  for (const state of [owned, observer]) {
    check(state, { type: "release", expected: "a", observed: "a" }, "release", "unowned");
    for (const observed of [undefined, "b"])
      assert.equal(step(state, { type: "release", expected: "a", observed }).accepted, false);
  }
  for (const registered of [false, true])
    for (const ownerMatches of [false, true]) {
      for (const exact of [false, true])
        check(
          unownedLease,
          {
            type: "held",
            lease: registered ? { owner: "session", contents: "a" } : undefined,
            owner: "session",
            currentOwner: ownerMatches ? "session" : "other",
            observed: exact ? "a" : undefined,
          },
          registered && ownerMatches && exact ? "held" : "not-held",
        );
    }
  check(
    unownedLease,
    {
      type: "held",
      lease: { owner: "other", contents: "a" },
      owner: "session",
      currentOwner: "session",
      observed: "a",
    },
    "not-held",
  );
  check(
    unownedLease,
    {
      type: "held",
      lease: { owner: "session", contents: "a" },
      owner: "session",
      currentOwner: "session",
      observed: "changed",
    },
    "not-held",
  );
  for (const acquired of [false, true])
    for (const localBusy of [false, true]) {
      for (const expired of [false, true])
        check(
          unownedLease,
          { type: "wait", acquired, localBusy, expired },
          acquired || !localBusy ? "acquired" : expired ? "timeout" : "wait",
        );
    }
});
test("snapshot validation rejects unsafe, ambiguous and mismatched identities", () => {
  check(unownedLease, { type: "directory", directory: true, symbolic: false }, "snapshot");
  for (const event of [
    { type: "directory", directory: false, symbolic: false },
    { type: "directory", directory: true, symbolic: true },
  ] as LeaseEvent[])
    assert.equal(step(unownedLease, event).accepted, false);
  const name = `owner-${"a".repeat(32)}`;
  check(unownedLease, { type: "entries", names: [name] }, "snapshot");
  for (const names of [[], [name, name], ["other"], ["../owner-a"], ["owner-A".repeat(32)]])
    assert.equal(step(unownedLease, { type: "entries", names }).accepted, false);
  const event: LeaseEvent = {
    type: "identity",
    ownerKey: "key",
    expectedOwnerKey: "key",
    nonce: "a".repeat(32),
    ownerFile: name,
  };
  check(unownedLease, event, "snapshot");
  for (const bad of [
    { ...event, ownerKey: "other" },
    { ...event, nonce: "other" },
  ])
    assert.equal(step(unownedLease, bad).accepted, false);
  const released = {};
  check(
    unownedLease,
    { type: "forget-observer", registered: released, released },
    "forget-observer",
  );
  for (const registered of [undefined, {}])
    check(unownedLease, { type: "forget-observer", registered, released }, "keep-observer");
});
test("phase-specific events reject every out-of-order transition", () => {
  const cases: [LeaseEvent, LeaseState["phase"][]][] = [
    [{ type: "acquire" }, ["unowned", "stale"]],
    [
      { type: "published", success: true, candidate: { name: "a", contents: "a" }, missing: false },
      ["candidate"],
    ],
    [{ type: "inspect", format: "directory", liveness: "dead" }, ["foreign"]],
    [{ type: "retire", expected: "a", observed: "a" }, ["stale"]],
    [{ type: "release", expected: "a", observed: "a" }, ["owned", "observer"]],
    [{ type: "observe" }, ["owned"]],
  ];
  for (const state of [unownedLease, candidate, foreign, stale, owned, observer]) {
    for (const [event, allowed] of cases) {
      const before = structuredClone(state);
      assert.equal(step(state, event).accepted, allowed.includes(state.phase));
      assert.deepEqual(state, before);
    }
  }
});
const current = { hostname: "host", machineId: "machine", bootId: "boot", pidNamespace: "ns" };
const record = { ...current, pid: 12, processToken: "12:42" };
function identity(value: any): EvidenceState {
  return evidenceStep({ phase: "unobserved" }, { type: "identity", record: value, current }).state;
}
test("process evidence preserves unknown and requires exact incarnation proofs", () => {
  for (const value of [
    undefined,
    {},
    { ...record, hostname: "other" },
    { ...record, machineId: "" },
    { ...record, machineId: "other" },
    { ...record, bootId: "" },
    { ...record, pidNamespace: "" },
    { ...record, pid: 0 },
    { ...record, pid: -1 },
    { ...record, pid: 1.5 },
    { ...record, processToken: undefined },
    { ...record, pidNamespace: "other" },
  ]) {
    assert.deepEqual(identity(value), { phase: "done", liveness: "unknown" });
  }
  assert.deepEqual(identity({ ...record, bootId: "old" }), { phase: "done", liveness: "dead" });
  const token = identity(record);
  assert.deepEqual(token, { phase: "token", pid: 12, expected: "12:42" });
  for (const [observed, liveness] of [
    ["12:42", "alive"],
    ["12:43", "dead"],
  ] as const)
    assert.deepEqual(evidenceStep(token, { type: "token", observed }).state, {
      phase: "done",
      liveness,
    });
  const probe = evidenceStep(token, { type: "token", observed: undefined }).state;
  assert.deepEqual(probe, { phase: "probe", pid: 12 });
  for (const result of ["alive", "dead", "unknown"] as ProcessLiveness[])
    assert.deepEqual(evidenceStep(probe, { type: "probe", result }).state, {
      phase: "done",
      liveness: result,
    });
});
test("process evidence rejects every out-of-order observation", () => {
  const states: EvidenceState[] = [
    { phase: "unobserved" },
    identity(record),
    { phase: "probe", pid: 12 },
    { phase: "done", liveness: "unknown" },
  ];
  const events: EvidenceEvent[] = [
    { type: "identity", record, current },
    { type: "token", observed: "12:42" },
    { type: "probe", result: "dead" },
  ];
  for (const [i, state] of states.entries())
    for (const [j, event] of events.entries()) {
      const before = structuredClone(state);
      assert.equal(evidenceStep(state, event).accepted, i === j);
      assert.deepEqual(state, before);
    }
});
