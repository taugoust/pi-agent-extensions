import assert from "node:assert/strict";
import { step } from "./completion-removal-machine.mjs";

function accepted(state, event, phase, effects = [], value) {
  const before = structuredClone(state);
  const result = step(Object.freeze(state), Object.freeze(event));
  assert.deepEqual(state, before);
  assert.equal(result.accepted, true);
  assert.equal(result.state.phase, phase);
  assert.deepEqual(result.effects, effects);
  if (value !== undefined) assert.equal(result.value, value);
}
function rejected(state, event, reason) {
  const result = step(state, event);
  assert.equal(result.accepted, false);
  assert.equal(result.state, state);
  assert.deepEqual(result.effects, []);
  assert.equal(result.reason, reason);
}

const delivery = { kind: "store", phase: "unclaimed" };
const owner = {
  hostname: "host",
  machineId: "machine",
  bootId: "boot",
  pidNamespace: "ns",
  pid: 12,
  startToken: "start",
  token: "token",
};
accepted(
  delivery,
  { type: "compare-owner", prior: owner, current: { ...owner } },
  "unclaimed",
  [],
  true,
);
for (const key of Object.keys(owner)) {
  accepted(
    delivery,
    {
      type: "compare-owner",
      prior: owner,
      current: { ...owner, [key]: `${owner[key]}-other` },
    },
    "unclaimed",
    [],
    false,
  );
}
accepted(
  delivery,
  { type: "notified-result", succeeded: true, errorCode: undefined },
  "marked",
  [],
  true,
);
rejected(
  delivery,
  { type: "notified-result", succeeded: false, errorCode: undefined },
  "unexpected notification error",
);
accepted(
  delivery,
  { type: "notified-result", succeeded: false, errorCode: "EEXIST" },
  "marked",
  [],
  false,
);
accepted(delivery, { type: "notified-result", succeeded: false, errorCode: "ENOENT" }, "missing");
rejected(
  delivery,
  { type: "notified-result", succeeded: false, errorCode: "EACCES" },
  "unexpected notification error",
);
rejected(delivery, { type: "unknown" }, "invalid store event");

const removal = { kind: "store", phase: "intent" };
for (const sourceExists of [false, true]) {
  accepted(
    removal,
    { type: "inspect-intent", cleaned: true, sourceExists },
    sourceExists ? "reset" : "done",
    ["remove-intent"],
  );
}
accepted(removal, { type: "inspect-intent", cleaned: false, sourceExists: true }, "continuing");
for (const matches of [false, true]) {
  for (const reapVerified of [false, true]) {
    const result = step(removal, { type: "verify-intent", matches, reapVerified });
    assert.equal(result.accepted, true);
    if (!matches) {
      assert.equal(result.state.phase, "reset");
      assert.deepEqual(result.effects, ["remove-intent"]);
    } else if (!reapVerified) {
      assert.deepEqual(result.effects, ["upgrade-intent"]);
    } else assert.deepEqual(result.effects, []);
  }
}
const verification = { metadata: { id: "job" }, launch: undefined, result: { code: 0 } };
accepted(
  removal,
  {
    type: "compare-verification",
    current: structuredClone(verification),
    expected: structuredClone(verification),
  },
  "intent",
  [],
  true,
);
accepted(
  removal,
  {
    type: "compare-verification",
    current: { ...verification, result: { code: 1 } },
    expected: verification,
  },
  "intent",
  [],
  false,
);
accepted(removal, { type: "verify-snapshot", matches: true }, "continuing", ["write-intent"]);
rejected(removal, { type: "verify-snapshot", matches: false }, "verification changed");
accepted(removal, { type: "rename-source", sourceExists: true }, "renamed", ["rename-source"]);
accepted(removal, { type: "rename-source", sourceExists: false }, "renamed");
accepted(removal, { type: "delete-tombstones", complete: true }, "deleted", ["remove-intent"]);
accepted(removal, { type: "delete-tombstones", complete: false }, "retry", ["retain-intent"]);
const tombstone = "job-0123456789abcdef01234567.removing-42";
accepted(
  removal,
  {
    type: "legacy-removal-candidate",
    name: tombstone,
    isDirectory: true,
    isSymlink: false,
    hasIntent: false,
  },
  "legacy-candidate",
  ["remove-legacy"],
  "job-0123456789abcdef01234567",
);
for (const patch of [
  { name: "not-a-tombstone" },
  { isDirectory: false },
  { isSymlink: true },
  { hasIntent: true },
]) {
  accepted(
    removal,
    {
      type: "legacy-removal-candidate",
      name: tombstone,
      isDirectory: true,
      isSymlink: false,
      hasIntent: false,
      ...patch,
    },
    "skipped",
  );
}
accepted(
  removal,
  { type: "remove-tree-failure", code: "ENOENT", attempt: 0, maxRetries: 5 },
  "removed",
);
for (const code of ["ENOTEMPTY", "EBUSY"]) {
  for (const attempt of [0, 4])
    accepted(removal, { type: "remove-tree-failure", code, attempt, maxRetries: 5 }, "retry", [
      "retry-remove",
    ]);
  accepted(
    removal,
    { type: "remove-tree-failure", code, attempt: 5, maxRetries: 5 },
    "incomplete",
    ["stop-retries"],
  );
}
rejected(
  removal,
  { type: "remove-tree-failure", code: "EACCES", attempt: 0, maxRetries: 5 },
  "remove failed",
);
rejected(removal, { type: "unknown" }, "invalid store event");
rejected({ kind: "unknown" }, { type: "unknown" }, "invalid state");
for (const value of [undefined, null, false, 1, "claim", {}, []])
  accepted(
    delivery,
    { type: "claim-value", value },
    "unclaimed",
    [],
    !!value && typeof value === "object",
  );
for (const prior of [
  undefined,
  {},
  { version: 2 },
  { version: 1 },
  { version: 1, owner: { token: 1 } },
  { version: 1, owner: { token: "t" }, sessionFile: 2 },
  { version: 1, owner: { token: "t" } },
  { version: 1, owner: { token: "t" }, sessionFile: "session" },
])
  accepted(
    delivery,
    { type: "claim-validity", prior },
    "unclaimed",
    [],
    !prior ||
      (prior.version === 1 &&
        typeof prior.owner?.token === "string" &&
        (prior.sessionFile === undefined || typeof prior.sessionFile === "string")),
  );
for (const storedSession of [undefined, "same", "other"])
  accepted(
    delivery,
    { type: "claim-session", storedSession, currentSession: "same" },
    "unclaimed",
    [],
    storedSession === "same",
  );
for (const prior of [false, true])
  for (const valid of [false, true])
    accepted(
      delivery,
      { type: "claim-probe", prior, valid },
      "unclaimed",
      prior && valid ? ["read-saved-completion"] : [],
    );
for (const saved of [undefined, false, true])
  for (const ours of [false, true])
    accepted(
      delivery,
      { type: "claim-death-probe", saved, ours },
      "unclaimed",
      saved !== true && !ours ? ["probe-owner-death"] : [],
    );
for (const intent of [false, true])
  for (const verification of [false, true])
    accepted(delivery, { type: "intent-admission", intent, verification }, "unclaimed", [
      !intent ? "create-intent" : verification ? "verify-intent" : "inspect-intent",
    ]);
console.log("completion store transitions passed");
