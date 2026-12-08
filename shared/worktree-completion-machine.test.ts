import assert from "node:assert/strict";
import test from "node:test";
import {
  initial,
  step,
  mergedPrBranchCandidates,
  selectMergedPrWorktree,
  type State,
  type Event,
} from "./worktree-completion-machine.ts";
import type { CompletionInspection, WorktreeCompletion } from "./worktree-completion.ts";

const oid = "a".repeat(40);
const tip = "b".repeat(40);
const identity = "c".repeat(64);
const marker: WorktreeCompletion = {
  version: 1,
  taskId: "task",
  ownerSessionId: "owner",
  decidedBySessionId: "actor",
  reason: "Done",
  completedAt: "2026-01-01T00:00:00.000Z",
  branchOid: oid,
  branchIdentity: identity,
  branchName: "work",
  phase: "marked",
};
const intent = {
  goalId: "goal",
  ref: "github.com/owner/repo#1",
  repository: "github.com/owner/repo",
  branch: "work",
  head: oid,
};
const clean: CompletionInspection = {
  owned: true,
  released: true,
  retained: false,
  active: false,
  remainingFiles: false,
  identityChanged: false,
  worktreeExists: true,
  branchOid: oid,
  branchIdentity: identity,
  branchName: "work",
};
const mark: Event = {
  type: "mark",
  owner: "owner",
  actor: "actor",
  task: "task",
  reason: " Done ",
  now: marker.completedAt,
};
function send(state: State, event: Event): State {
  const before = structuredClone(state);
  const input = structuredClone(event);
  const result = step(state, event);
  assert.deepEqual(state, before);
  assert.deepEqual(event, input);
  assert.equal(result.ok, true, result.error);
  return result.state;
}
function refused(state: State, event: Event) {
  const result = step(state, event);
  assert.equal(result.ok, false);
  assert.equal(result.state, state);
}
const inspect = (state: State, inspection = clean) =>
  send(state, { type: "inspection", inspection });
const saved = (state: State) => send(state, { type: "saved" });
const merged = (state: State, value: boolean) => send(state, { type: "merged", merged: value });
const start = (value: WorktreeCompletion = marker) => send(initial(value), { type: "cleanup" });
const request = (value: WorktreeCompletion = marker) =>
  send(initial(value), { type: "request", intent });
function effect(state: State, type: string) {
  assert.equal(state.effects[0]?.type, type);
}
function done(state: State) {
  assert.equal(saved(state).stage, "done");
}

test("PR candidate selection requires one exact branch and repository match", () => {
  const expected = { host: "github.com", path: "owner/repo" };
  const one = { branch: "work", taskId: "one" };
  const two = { branch: "work", taskId: "two" };
  const other = { branch: "other", taskId: "other" };
  assert.deepEqual(mergedPrBranchCandidates([one, other, two], "work"), [one, two]);
  assert.deepEqual(selectMergedPrWorktree("work", expected, []), { kind: "none" });
  assert.deepEqual(
    selectMergedPrWorktree("work", expected, [
      { record: other, repositories: undefined },
      { record: one, repositories: [{ host: "github.com", path: "foreign/repo" }] },
    ]),
    { kind: "none" },
  );
  assert.deepEqual(
    selectMergedPrWorktree("work", expected, [{ record: one, repositories: [expected] }]),
    { kind: "one", record: one },
  );
  assert.deepEqual(
    selectMergedPrWorktree("work", expected, [
      { record: one, repositories: [expected] },
      { record: two, repositories: [expected] },
    ]),
    { kind: "ambiguous" },
  );
  for (const repositories of [undefined, [], [undefined], [expected, undefined]]) {
    assert.deepEqual(
      selectMergedPrWorktree("work", expected, [
        { record: one, repositories: [expected] },
        { record: two, repositories },
      ]),
      { kind: "none" },
    );
  }
  assert.deepEqual(
    selectMergedPrWorktree("work", expected, [
      { record: one, repositories: [{ host: "foreign.example", path: "owner/repo" }] },
    ]),
    { kind: "none" },
  );
});

// Collect actual reachable states for a complete unexpected-event cross product.
const reachable: State[] = [initial(), initial(marker)];
function remember(state: State) {
  reachable.push(state);
  return state;
}

test("mark snapshots observed identities and repeated completion never moves it", () => {
  let s = remember(send(initial(), mark));
  effect(s, "inspect");
  s = remember(inspect(s));
  effect(s, "save");
  assert.deepEqual(s.marker, { ...marker, branchFsType: undefined });
  s = remember(saved(s));
  assert.equal(s.stage, "done");
  assert.equal(send(initial(marker), mark).marker, marker);
  for (const reason of ["", " ", "x".repeat(2001)]) refused(initial(), { ...mark, reason });
  for (const observation of [{ owned: false }, { identityChanged: true }, { branchOid: undefined }])
    refused(send(initial(), mark), {
      type: "inspection",
      inspection: { ...clean, ...observation },
    });
  refused(send(initial(), { ...mark, now: "invalid" }), { type: "inspection", inspection: clean });
});

test("absent checkout completion requires exact cleaned reap evidence", () => {
  const reap = {
    phase: "cleaned" as const,
    branchOid: oid,
    branchIdentity: identity,
    branchName: "work",
  };
  const absent = { ...clean, worktreeExists: false, reap };
  const s = inspect(send(initial(), mark), absent);
  assert.equal(s.marker?.branchOid, oid);
  done(s);
  for (const patch of [
    { reap: undefined },
    { reap: { ...reap, phase: "intent" as const } },
    { owned: false },
    { released: false },
    { retained: true },
    { active: true },
    { activityUnavailable: "unknown" },
    { identityChanged: true },
    { remainingFiles: true },
    { reap: { ...reap, branchOid: "bad" } },
    { reap: { ...reap, branchIdentity: undefined } },
    { reap: { ...reap, branchIdentity: "bad" } },
    { branchIdentity: "d".repeat(64) },
    { branchName: "replacement" },
  ])
    refused(send(initial(), mark), { type: "inspection", inspection: { ...absent, ...patch } });
  const removed = inspect(send(initial(), mark), { ...absent, branchOid: undefined });
  assert.equal(removed.marker?.branchOid, oid);
});

test("PR intent is saved and may learn but never replace a known head or identity", () => {
  refused(initial(), { type: "request", intent });
  for (const invalid of [
    { ...intent, goalId: "" },
    { ...intent, repository: "repo" },
    { ...intent, ref: "other#1" },
    { ...intent, branch: "" },
    { ...intent, head: "bad" },
  ])
    refused(initial(marker), { type: "request", intent: invalid });
  const s = remember(request());
  effect(s, "save");
  done(s);
  assert.equal(send(initial(s.marker), { type: "request", intent }).stage, "done");
  for (const patch of [
    { goalId: "another" },
    { ref: "github.com/owner/repo#2" },
    { repository: "github.com/other/repo", ref: "github.com/other/repo#1" },
    { branch: "other" },
    { head: tip },
  ])
    refused(initial(s.marker), { type: "request", intent: { ...intent, ...patch } });
  const older = { ...marker, mergedPr: { ...intent, head: undefined } };
  assert.equal(request(older).marker?.mergedPr?.head, oid);
  assert.equal(
    send(initial(s.marker), { type: "request", intent: { ...intent, head: undefined } }).marker,
    s.marker,
  );
});

test("cleanup journals intent before authorization, removal and branch deletion", () => {
  refused(initial(), { type: "cleanup" });
  assert.equal(start({ ...marker, phase: "cleaned" }).stage, "done");
  let s = remember(start());
  s = remember(inspect(s));
  assert.equal(s.marker?.phase, "removal-pending");
  effect(s, "save");
  s = remember(saved(s));
  effect(s, "inspect");
  s = remember(inspect(s));
  effect(s, "authorize");
  s = remember(send(s, { type: "authorized" }));
  effect(s, "remove");
  assert.equal(s.effects[0].type === "remove" && s.effects[0].oid, oid);
  s = remember(send(s, { type: "removed" }));
  assert.equal(s.marker?.phase, "worktree-removed");
  s = remember(saved(s));
  effect(s, "inspect");
  s = remember(inspect(s, { ...clean, worktreeExists: false }));
  effect(s, "authorize");
  s = remember(send(s, { type: "authorized" }));
  effect(s, "delete");
  s = remember(send(s, { type: "deleted" }));
  assert.equal(s.marker?.phase, "cleaned");
  done(s);
});

for (const [name, patch] of Object.entries({
  unowned: { owned: false },
  retained: { retained: true },
  unknown: { activityUnavailable: "unknown" },
  active: { active: true },
  attached: { released: false },
  identity: { identityChanged: true },
  dirty: { remainingFiles: true, remainingPaths: ["dirty"] },
  oid: { branchOid: tip },
  fingerprint: { branchIdentity: "d".repeat(64) },
  missing: { branchOid: undefined },
  legacyNfs: { branchFsType: String(0x6969), branchIdentity: "d".repeat(64) },
}))
  test(`inspection blocks ${name} without issuing destructive effects`, () => {
    const observed = { ...clean, ...patch };
    const value = marker;
    for (const phase of ["marked", "removal-pending", "worktree-removed"] as const) {
      const s = inspect(start({ ...value, phase }), observed);
      effect(s, "save");
      assert.ok(s.marker?.blockedReason);
      done(s);
    }
    const pending = saved(inspect(start(value)));
    const s = inspect(pending, observed);
    effect(s, "save");
    assert.ok(s.marker?.blockedReason);
  });

test("reinspection catches path reuse and activity after durable intent", () => {
  let s = saved(inspect(start()));
  s = inspect(s, { ...clean, active: true });
  assert.ok(s.marker?.blockedReason);
  done(s);
  s = inspect(start({ ...marker, phase: "worktree-removed" }), { ...clean, worktreeExists: true });
  assert.ok(s.marker?.blockedReason);
  done(s);
  const postRemoval = inspect(start({ ...marker, phase: "worktree-removed" }), {
    ...clean,
    worktreeExists: false,
  });
  s = inspect(postRemoval, { ...clean, worktreeExists: false, released: false });
  assert.ok(s.marker?.blockedReason);
  done(s);
});

test("externally removed checkout and branch finish safely", () => {
  const absent = { ...clean, worktreeExists: false, branchOid: undefined };
  let s = inspect(start(), absent);
  s = saved(s);
  s = inspect(s, absent);
  assert.equal(s.marker?.phase, "worktree-removed");
  s = saved(s);
  s = inspect(s, absent);
  assert.equal(s.marker?.phase, "cleaned");
  done(s);
});

test("merged evidence is required before both checkout removal and branch deletion", () => {
  for (const head of [undefined, oid]) {
    const m = { ...marker, mergedPr: { ...intent, head } };
    for (const phase of ["marked", "worktree-removed"] as const) {
      let s = inspect(start({ ...m, phase }), { ...clean, worktreeExists: phase === "marked" });
      if (phase === "worktree-removed") s = inspect(s, { ...clean, worktreeExists: false });
      effect(s, "commitMerged");
      remember(s);
      let refusedMerge = merged(s, false);
      if (head) {
        effect(refusedMerge, "commitMerged");
        remember(refusedMerge);
        refusedMerge = merged(refusedMerge, false);
      }
      assert.ok(refusedMerge.marker?.blockedReason);
      done(refusedMerge);
      const yes = merged(s, true);
      effect(yes, phase === "marked" ? "save" : "authorize");
      if (head) {
        const fallback = merged(merged(s, false), true);
        effect(fallback, phase === "marked" ? "save" : "authorize");
      }
    }
  }
});

test("advanced merged tip needs ancestry and merge proof before adopting expected identity", () => {
  const m = { ...marker, mergedPr: intent };
  const advanced = { ...clean, branchOid: tip, branchIdentity: "d".repeat(64) };
  let s = remember(inspect(start(m), advanced));
  effect(s, "commitMerged");
  const unrelated = merged(s, false);
  assert.equal(unrelated.marker?.branchOid, oid);
  assert.ok(unrelated.marker?.blockedReason);
  s = remember(merged(s, true));
  effect(s, "commitMerged");
  let no = remember(merged(s, false));
  effect(no, "commitMerged");
  no = merged(no, false);
  assert.equal(no.marker?.branchOid, oid);
  assert.ok(no.marker?.blockedReason);
  for (const yes of [merged(s, true), merged(merged(s, false), true)]) {
    effect(yes, "save");
    assert.equal(yes.marker?.branchOid, tip);
    assert.equal(yes.marker?.branchIdentity, advanced.branchIdentity);
    const pending = saved(yes);
    effect(pending, "commitMerged");
    assert.equal(pending.effects[0].type === "commitMerged" && pending.effects[0].oid, tip);
  }
  const reused = inspect(start({ ...m, phase: "worktree-removed" }), advanced);
  assert.equal(reused.effects[0]?.type, "save");
  const renamed = inspect(start(m), { ...advanced, branchName: "replacement" });
  assert.equal(renamed.effects[0]?.type, "save");
});

test("failure journals bounded reason and retry resumes from durable removal phase", () => {
  for (const phase of ["marked", "removal-pending", "worktree-removed"] as const) {
    let s = start({ ...marker, phase });
    s = send(s, { type: "failed", message: "x".repeat(3000) });
    assert.equal(s.marker?.blockedReason?.length, 2000);
    done(s);
    s = start(s.marker!);
    effect(s, "inspect");
  }
  refused(initial(), { type: "failed", message: "error" });
  refused(initial(marker), { type: "failed", message: "error" });
  refused(send(initial(), mark), { type: "failed", message: "error" });
});

test("final guards require durable phase, expected OID and exact live identity", () => {
  for (const removed of [false, true]) {
    const m = {
      ...marker,
      phase: removed ? ("worktree-removed" as const) : ("removal-pending" as const),
    };
    const inspection = { ...clean, worktreeExists: !removed };
    const event: Event = { type: "guard", expectedOid: oid, removed, inspection };
    assert.equal(send(initial(m), event).stage, "done");
    refused(initial(), event);
    refused(initial({ ...m, phase: "marked" }), event);
    refused(initial({ ...m, branchOid: tip }), event);
    refused(initial(m), { ...event, expectedOid: tip });
    for (const patch of [
      { branchOid: tip },
      { branchIdentity: "d".repeat(64) },
      { branchName: "replacement" },
      { branchFsType: "changed" },
      { released: false },
      { active: true },
      { retained: true },
      { identityChanged: true },
      { remainingFiles: true, remainingPaths: ["blocked"] },
      { worktreeExists: removed },
    ]) {
      const expected = patch.branchFsType ? { ...m, branchFsType: "original" } : m;
      refused(initial(expected), { ...event, inspection: { ...inspection, ...patch } });
    }
  }
  const terminal = saved(request());
  refused(terminal, { type: "failed", message: "late failure" });
});

test("all reachable stages reject out of order observations and commands", () => {
  const response: Record<string, string> = {
    inspect: "inspection",
    save: "saved",
    commitMerged: "merged",
    authorize: "authorized",
    remove: "removed",
    delete: "deleted",
  };
  const events: Event[] = [
    mark,
    { type: "cleanup" },
    { type: "guard", expectedOid: oid, removed: false, inspection: clean },
    { type: "request", intent },
    { type: "inspection", inspection: clean },
    { type: "saved" },
    { type: "merged", merged: true },
    { type: "authorized" },
    { type: "removed" },
    { type: "deleted" },
    { type: "checked" },
  ];
  for (const state of reachable) {
    const expected = response[state.effects[0]?.type];
    if (!expected && state.stage === "idle") continue;
    for (const event of events) if (event.type !== expected) refused(state, event);
  }
});
