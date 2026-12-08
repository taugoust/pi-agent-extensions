import test from "node:test";
import assert from "node:assert/strict";
import { step, retained, transition } from "./worktree-provision-machine.ts";
const record = {
  version: 1,
  ownerSessionId: "owner",
  taskId: "task",
  childId: "child",
  repo: "/checkout",
  commonDir: "/repo/.git",
  path: "/worker",
  cwd: "/worker/sub",
  branch: "feat/test",
  baseCommit: "head",
  released: false,
  state: "preparing",
};
const identity = { dev: "1", ino: "2", birthtimeMs: "3" };
const events = [
  { type: "plan", record, dirty: false, head: "head", sourceInsideCheckout: true },
  {
    type: "reserve",
    branchOccupied: false,
    pathOccupied: false,
    unsafeSymlink: false,
    insideCheckout: false,
  },
  { type: "prepare", contextCurrent: true, sourceUnchanged: true },
  { type: "added", valid: true, physicalIdentity: identity, checkoutIdentity: identity },
  { type: "include", sourceUnchanged: true },
  { type: "ready", valid: true, contextCurrent: true, cwd: "/worker/sub" },
  { type: "failed", error: "failure" },
  {
    type: "borrow",
    attachment: { ownerSessionId: "owner", taskId: "borrower", childId: "b", released: false },
    supervisors: [],
    reusable: true,
    activityClear: true,
    contextCurrent: true,
  },
  { type: "resume", childId: "next", reusable: true, activityClear: true, contextCurrent: true },
  { type: "release", identity: record },
  { type: "prune", canForget: true, pathAbsent: true, branchAbsent: true },
];
test("preparing intent precedes add and failures retain exact reservation", () => {
  let state = { phase: "empty" };
  for (const index of [0, 1, 2]) state = transition(state, events[index]);
  assert.equal(state.record.state, "preparing");
  assert.equal(state.record.path, "/worker");
  const failed = transition(state, { type: "failed", error: "x".repeat(3000) });
  assert.equal(failed.record.error.length, 2000);
  assert.equal(failed.record.released, true);
  assert.equal(failed.record.branch, record.branch);
  assert.equal(step(failed, events[0]).ok, false);
  for (const index of [3, 4, 5]) state = transition(state, events[index]);
  assert.equal(state.record.state, "ready");
  assert.equal(state.record.repo, "/checkout");
  assert.equal(state.record.commonDir, "/repo/.git");
  assert.deepEqual(state.record.physicalIdentity, identity);
  state = transition(state, events[9]);
  state = transition(state, events[8]);
  assert.equal(state.record.childId, "next");
  assert.equal(state.record.released, false);
});
test("transition and phase rejection matrix", () => {
  const allowed = {
    empty: [0],
    planned: [1, 9],
    reserved: [2, 9],
    preparing: [3, 6, 9],
    added: [4, 5, 6, 9],
    ready: [6, 7, 8, 9, 10],
    failed: [9],
    forgotten: [9],
  };
  for (const [phase, indices] of Object.entries(allowed)) {
    const state = {
      phase,
      ...(phase === "empty" ? {} : { record: { ...record, released: true } }),
    };
    for (const [index, event] of events.entries()) {
      const before = structuredClone(state);
      const result = step(state, event);
      assert.equal(result.ok, indices.includes(index), `${phase} ${event.type}`);
      assert.deepEqual(state, before);
      if (!result.ok) assert.equal(result.state, state);
    }
  }
});
test("observed safety facts refuse transitions independently", () => {
  const cases = [
    ["empty", 0, { sourceInsideCheckout: false }],
    ["empty", 0, { dirty: true }],
    ["empty", 0, { dirty: true, changes: "include", head: "different" }],
    ...["branchOccupied", "pathOccupied", "unsafeSymlink", "insideCheckout"].map((key) => [
      "planned",
      1,
      { [key]: true },
    ]),
    ...["contextCurrent", "sourceUnchanged"].map((key) => ["reserved", 2, { [key]: false }]),
    ["preparing", 3, { valid: false }],
    ["preparing", 3, { physicalIdentity: undefined }],
    ["preparing", 3, { checkoutIdentity: undefined }],
    ["added", 4, { sourceUnchanged: false }],
    ["added", 5, { valid: false }],
    ["added", 5, { contextCurrent: false }],
    ...["reusable", "activityClear", "contextCurrent"].flatMap((key) => [
      ["ready", 7, { [key]: false }],
      ["ready", 8, { [key]: false }],
    ]),
    ["ready", 7, { previousChildId: "wrong" }],
    ["ready", 7, { attachment: { ownerSessionId: "foreign", taskId: "t", childId: "c" } }],
    ["ready", 8, { previousChildId: "wrong" }],
    ["ready", 9, { identity: { ownerSessionId: "foreign", taskId: "task", childId: "child" } }],
    ...["canForget", "pathAbsent", "branchAbsent"].map((key) => ["ready", 10, { [key]: false }]),
  ];
  for (const [phase, index, patch] of cases) {
    const r = {
      ...record,
      released: true,
      ...(index === 10 && patch.branchAbsent === false
        ? { completion: { phase: "worktree-removed" } }
        : {}),
    };
    assert.equal(
      step({ phase, record: r }, { ...events[index], ...patch }).ok,
      false,
      JSON.stringify([phase, index, patch]),
    );
  }
});
test("attachment provenance, replacement and retention", () => {
  const ready = { ...record, state: "ready", released: true };
  const borrow = events[7];
  for (const patch of [
    { released: false },
    { borrowers: [{ ...borrow.attachment, released: false }] },
    {
      borrowers: Array.from({ length: 32 }, (_, i) => ({
        ...borrow.attachment,
        taskId: `${i}`,
        released: true,
      })),
    },
  ])
    assert.equal(step(retained({ ...ready, ...patch }), borrow).ok, false);
  let state = transition(retained(ready), borrow);
  assert.equal(state.record.borrowers.length, 1);
  assert.equal(step(state, { ...events[8] }).ok, false);
  state = transition(state, { type: "release", identity: borrow.attachment });
  state = transition(state, {
    ...borrow,
    previousChildId: "b",
    attachment: { ...borrow.attachment, childId: "b2" },
  });
  assert.equal(state.record.borrowers.length, 1);
  assert.equal(state.record.borrowers[0].childId, "b2");
  const supervised = step(retained({ ...ready, released: false }), {
    ...borrow,
    supervisors: [ready],
    attachment: { ...borrow.attachment, ownerSessionId: "foreign", supervisor: ready },
  });
  assert.equal(supervised.ok, true);
  assert.deepEqual(supervised.state.record.borrowers[0].supervisor, ready);
  for (const patch of [
    { released: false },
    { completion: { phase: "intent" } },
    { reap: { phase: "intent" } },
    { borrowers: [{ ...borrow.attachment, released: false }] },
  ])
    assert.equal(step(retained({ ...ready, ...patch }), events[8]).ok, false);
  for (const patch of [
    { released: false },
    { retain: true },
    { error: "failure" },
    { completion: { phase: "intent" } },
    { reap: { phase: "intent" } },
    { borrowers: [{ ...borrow.attachment, released: false }] },
  ])
    assert.equal(step(retained({ ...ready, ...patch }), events[10]).ok, false);
  assert.equal(step({ phase: "ready" }, events[9]).ok, false);
  assert.throws(() => transition({ phase: "empty" }, events[9]));
});
