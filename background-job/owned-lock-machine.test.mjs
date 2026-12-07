import assert from "node:assert/strict";
import { step, ownerIsDead } from "./owned-lock-machine.js";

const proof = {
  valid: true,
  machineId: "machine",
  ownerMachineId: "machine",
  hostname: "host",
  ownerHostname: "host",
  bootId: "boot",
  ownerBootId: "boot",
  pidNamespace: "namespace",
  ownerPidNamespace: "namespace",
  process: "different",
};
assert.equal(ownerIsDead(proof), true);
for (const process of ["same", "unknown"]) {
  assert.equal(ownerIsDead({ ...proof, process }), false);
}
assert.equal(ownerIsDead({ ...proof, process: "absent" }), true);
for (const patch of [
  { valid: false },
  { machineId: "" },
  { machineId: "other" },
  { hostname: "other" },
  { bootId: "" },
  { pidNamespace: "" },
  { pidNamespace: "other" },
])
  assert.equal(ownerIsDead({ ...proof, ...patch }), false);
assert.equal(ownerIsDead({ ...proof, ownerBootId: "previous", process: "unknown" }), true);

const states = ["free", "candidate", "held", "stale", "retired", "released"];
const cases = [
  [{ type: "prepare" }, { free: "candidate" }],
  [{ type: "publish", published: false, exactOwner: false }, { candidate: "candidate" }],
  [{ type: "publish", published: true, exactOwner: false }, { candidate: "held" }],
  [{ type: "publish", published: false, exactOwner: true }, { candidate: "held" }],
  [{ type: "assert", exactOwner: true }, { held: "held" }],
  [{ type: "assert", exactOwner: false }, {}],
  [{ type: "prove-dead", dead: true, unchanged: true }, { held: "stale" }],
  [{ type: "prove-dead", dead: false, unchanged: true }, {}],
  [{ type: "prove-dead", dead: true, unchanged: false }, {}],
  [
    { type: "retire", renamed: true },
    { held: "retired", stale: "retired" },
  ],
  [{ type: "retire", renamed: false }, {}],
  [{ type: "release" }, { candidate: "released", retired: "released" }],
];
for (const [event, transitions] of cases) {
  for (const state of states) {
    assert.deepEqual(step(state, event), {
      accepted: state in transitions,
      state: transitions[state] ?? state,
    });
  }
}
