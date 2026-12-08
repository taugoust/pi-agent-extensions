import assert from "node:assert/strict";
import { step } from "./completion-removal-machine.mjs";

const completion = { kind: "completion", phase: "unclaimed" };
const claim = {
  type: "claim",
  exists: true,
  notified: false,
  sameSession: true,
  valid: true,
  prior: false,
  ours: false,
  saved: undefined,
  dead: false,
};
function effect(state, event, expected, phase) {
  const before = structuredClone(state);
  const result = step(Object.freeze(state), Object.freeze(event));
  assert.deepEqual(state, before);
  assert.equal(result.accepted, true);
  assert.deepEqual(result.effects, expected ? [expected] : []);
  assert.equal(result.state.phase, phase);
}
function reject(state, event) {
  const result = step(state, event);
  assert.equal(result.accepted, false);
  assert.equal(result.state, state);
  assert.deepEqual(result.effects, []);
}
effect(completion, claim, "write-claim", "claimed");
for (const patch of [{ exists: false }, { notified: true }, { sameSession: false }])
  effect(completion, { ...claim, ...patch }, "already delivered", "notified");
for (const patch of [{ exists: "unknown" }, { valid: false }])
  reject(completion, { ...claim, ...patch });
for (const ours of [true, false]) {
  for (const dead of [true, false]) {
    for (const saved of [true, false, undefined]) {
      const event = { ...claim, prior: true, ours, dead, saved };
      if (saved === true) effect(completion, event, "mark-notified", "notified");
      else if (ours || (dead && saved === false))
        effect(completion, event, "write-claim", "claimed");
      else reject(completion, event);
    }
  }
}
for (const phase of ["unclaimed", "claimed", "notified"]) {
  const state = { kind: "completion", phase };
  effect(state, { type: "acknowledge" }, "mark-notified", "notified");
  if (phase === "claimed") effect(state, { type: "release" }, undefined, "unclaimed");
  else reject(state, { type: "release" });
  reject(state, { type: "renamed" });
}
const retention = { kind: "retention", phase: "unread" };
const read = {
  type: "output-read",
  terminal: true,
  launch: true,
  pane: false,
  infrastructure: false,
  verification: false,
};
effect(retention, read, "mark-retrieved", "retrieved");
for (const patch of [
  { terminal: false },
  { launch: false },
  { pane: true },
  { infrastructure: true },
  { verification: true },
])
  reject(retention, { ...read, ...patch });
reject(retention, { type: "acknowledge" });
for (const retrieved of [undefined, 91, 90, 0]) {
  const hint = { type: "retention-due", retrieved, now: 100, retentionMs: 10 };
  if (retrieved !== undefined && retrieved <= 90)
    effect(retention, hint, "lock-recheck", "eligible");
  else reject(retention, hint);
  for (const eligible of [true, false]) {
    const event = {
      type: "reap",
      retrieved,
      now: 100,
      retentionMs: 10,
      terminal: eligible,
      launch: true,
      infrastructure: false,
      verification: false,
      observed: false,
      pane: false,
    };
    if (retrieved !== undefined && retrieved <= 90 && eligible)
      effect(retention, event, "reap", "eligible");
    else reject(retention, event);
  }
}
for (const patch of [
  { launch: false },
  { infrastructure: true },
  { verification: true },
  { observed: true },
  { pane: true },
]) {
  reject(retention, {
    type: "reap",
    retrieved: 0,
    now: 100,
    retentionMs: 10,
    terminal: true,
    launch: true,
    infrastructure: false,
    verification: false,
    observed: false,
    pane: false,
    ...patch,
  });
}
const removal = { kind: "removal", phase: "decided" };
effect(removal, { type: "renamed" }, "delete-tombstones", "renamed");
effect(
  { kind: "removal", phase: "renamed" },
  { type: "deleted", complete: true },
  "remove-intent",
  "deleted",
);
reject({ kind: "removal", phase: "renamed" }, { type: "deleted", complete: false });
for (const phase of ["decided", "renamed", "deleted", "receipt", "expired"]) {
  const state = { kind: "removal", phase };
  if (phase !== "decided") reject(state, { type: "renamed" });
  if (phase !== "renamed") reject(state, { type: "deleted", complete: true });
  reject(state, { type: "claim" });
}
const recovery = {
  type: "recovery",
  complete: true,
  sourceRemains: false,
  tombstoneRemains: false,
  cleanedAt: undefined,
  now: 100,
  receiptTtl: 10,
  reapVerified: false,
};
for (const complete of [true, false]) {
  for (const sourceRemains of [true, false]) {
    for (const tombstoneRemains of [true, false]) {
      if (complete && !sourceRemains && !tombstoneRemains) continue;
      reject(removal, { ...recovery, complete, sourceRemains, tombstoneRemains });
    }
  }
}
effect(removal, recovery, "remove-intent", "deleted");
effect(removal, { ...recovery, reapVerified: true }, "write-receipt", "receipt");
effect(removal, { ...recovery, cleanedAt: 91 }, undefined, "receipt");
effect(removal, { ...recovery, cleanedAt: 90 }, "remove-intent", "expired");
reject({ kind: "invalid" }, { type: "acknowledge" });
console.log("completion and removal transitions passed");
