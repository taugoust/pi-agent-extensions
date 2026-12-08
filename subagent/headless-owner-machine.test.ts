import assert from "node:assert/strict";
import { test } from "node:test";
import { step, type OwnerState, type OwnerEvent } from "./headless-owner-machine.ts";
const initial: OwnerState = { phase: "inactive" };
const activate: OwnerEvent = {
  type: "activate",
  owner: "session",
  lock: "/external/state/owner.lock",
  token: "10:123",
  registered: "absent",
};
function accepted(state: OwnerState, event: OwnerEvent, effect: string) {
  const result = step(state, event);
  assert.equal(result.accepted, true);
  if (!result.accepted) throw new Error("Rejected test transition");
  assert.equal(result.effect, effect);
  return result.state;
}
const acquiring = accepted(initial, activate, "acquire");
const active = accepted(acquiring, { type: "acquired" }, "observe");
function rejected(state: OwnerState, event: OwnerEvent) {
  const result = step(state, event);
  assert.equal(result.accepted, false);
  assert.equal(result.state, state);
}
test("activation and reactivation preserve exact session, path and process token", () => {
  assert.equal(active.owner, activate.owner);
  assert.equal(active.lock, activate.lock);
  assert.equal(active.token, activate.token);
  accepted(active, { ...activate, registered: "self" }, "none");
  rejected(initial, { ...activate, registered: "other" });
  rejected(active, { ...activate, lock: "/other/owner.lock" });
  accepted(acquiring, { ...activate, lock: "/other/owner.lock" }, "acquire");
  rejected(initial, { ...activate, token: undefined });
  const closing = accepted(active, { type: "shutdown-start" }, "shutdown");
  accepted(closing, { type: "shutdown-start" }, "none");
  accepted(
    closing,
    { type: "shutdown-lock", pid: 10, token: "10:123", currentPid: 10 },
    "release-lock",
  );
  accepted(closing, { type: "shutdown-lock", pid: 20, token: "10:123", currentPid: 10 }, "none");
  accepted(closing, { type: "shutdown-lock", pid: 10, token: "10:456", currentPid: 10 }, "none");
  accepted(closing, { type: "shutdown-registration", self: true }, "unregister");
  accepted(closing, { type: "shutdown-registration", self: false }, "none");
  const closed = accepted(closing, { type: "shutdown-finish" }, "none");
  assert.equal(closed.phase, "closed");
  assert.equal(closed.lock, undefined);
  accepted(closed, { type: "shutdown-start" }, "none");
  accepted(closed, activate, "acquire");
  accepted(initial, { type: "shutdown-start" }, "shutdown");
});
test("same-process takeover waits until the old instance closes and rechecks registry", () => {
  const closing = accepted(active, { type: "shutdown-start" }, "shutdown");
  assert.equal(closing.phase, "closing");
  assert.equal(accepted(initial, { ...activate, registered: "closing" }, "wait"), initial);
  assert.equal(accepted(closing, { ...activate, registered: "closing" }, "wait"), closing);
  accepted(closing, { type: "shutdown-finish" }, "none");
  rejected(initial, { ...activate, registered: "other" });
  accepted(initial, activate, "acquire");
});
test("lock proofs distinguish alive foreign, alive self, dead and unknown", () => {
  const failure: OwnerEvent = {
    type: "acquisition-failed",
    exists: true,
    valid: true,
    proof: "alive",
    selfIdentity: false,
  };
  rejected(acquiring, failure);
  rejected(acquiring, { ...failure, exists: false });
  rejected(acquiring, { ...failure, valid: false });
  for (const proof of ["alive", "dead", "unknown"] as const) {
    const retry = accepted(acquiring, { ...failure, proof, selfIdentity: true }, "reclaim");
    const last = accepted(retry, { ...failure, proof, selfIdentity: true }, "reclaim");
    rejected(last, { ...failure, proof, selfIdentity: true });
    accepted(retry, { type: "acquired" }, "observe");
  }
  accepted(acquiring, { ...failure, proof: "dead" }, "reclaim");
  accepted(acquiring, { ...failure, proof: "unknown" }, "reclaim");
});
test("out-of-order completion events reject without changing state", () => {
  for (const phase of ["inactive", "active", "closing", "closed"] as const) {
    rejected({ phase }, { type: "acquired" });
    rejected(
      { phase },
      {
        type: "acquisition-failed",
        exists: true,
        valid: true,
        proof: "dead",
        selfIdentity: false,
      },
    );
  }
  for (const phase of ["inactive", "acquiring", "active", "closed"] as const) {
    rejected({ phase }, { type: "shutdown-finish" });
    rejected({ phase }, { type: "shutdown-registration", self: true });
    rejected({ phase }, { type: "shutdown-lock", pid: 10, token: "10:123", currentPid: 10 });
  }
  accepted(acquiring, { type: "shutdown-start" }, "shutdown");
});
test("step does not mutate frozen input", () => {
  const state = Object.freeze({ ...initial });
  const event = Object.freeze({ ...activate });
  accepted(state, event, "acquire");
  assert.deepEqual(state, initial);
});
