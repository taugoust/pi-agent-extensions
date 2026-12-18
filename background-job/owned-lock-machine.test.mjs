import assert from "node:assert/strict";
import { ownerIsDead } from "./owned-lock-machine.js";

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
