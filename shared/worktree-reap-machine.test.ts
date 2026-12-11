import assert from "node:assert/strict";
import { test } from "node:test";
import { initial, step, type State, type Event, type Marker } from "./worktree-reap-machine.ts";
import type { OwnedWorktree } from "./subagent-worktrees.ts";
import type { CompletionInspection } from "./worktree-completion.ts";

const oid = "a".repeat(40);
const fingerprint = "b".repeat(64);
const record = {
  baseCommit: oid,
  path: "/worker",
  ownerSessionId: "owner",
  taskId: "task",
  childId: "child",
} as OwnedWorktree;
const inspection: CompletionInspection = {
  owned: true,
  released: true,
  retained: false,
  active: false,
  remainingFiles: false,
  identityChanged: false,
  worktreeExists: true,
  registeredWorktree: true,
  branchOid: oid,
  branchIdentity: fingerprint,
};
const marker: Marker = {
  version: 1,
  phase: "intent",
  requestedAt: "now",
  branchOid: oid,
  branchIdentity: fingerprint,
};
const observe = (changes: Partial<CompletionInspection> = {}): Event => ({
  type: "inspected",
  inspection: {
    ...inspection,
    registeredWorktree:
      changes.registeredWorktree ?? (changes.worktreeExists === false ? false : true),
    ...changes,
  },
  requestedAt: "now",
});
function advance(state: State, event: Event, phase: State["phase"], effect: string): State {
  const result = step(state, event);
  assert.equal(result.ok, true);
  if (!result.ok) throw new Error(result.error);
  assert.equal(result.state.phase, phase);
  assert.equal(result.effect, effect);
  return result.state;
}
const start = () => initial(record, false);

test("durable intent precedes revalidation, removal and durable cleaned acknowledgement", () => {
  let s = advance(start(), observe(), "save-intent", "save");
  assert.equal(s.marker?.branchOid, oid);
  s = advance(s, { type: "saved" }, "revalidate", "inspect");
  s = advance(s, observe(), "remove", "remove");
  s = advance(s, { type: "removed" }, "save-removed", "save");
  s = advance(s, { type: "saved" }, "verify", "inspect");
  s = advance(s, observe({ worktreeExists: false }), "save-cleaned", "save");
  assert.equal(s.marker?.phase, "cleaned");
  advance(s, { type: "saved" }, "done", "done");
});

for (const changes of [
  { owned: false },
  { activityUnavailable: "unknown" },
  { retained: true },
  { active: true },
  { released: false },
  { identityChanged: true },
  { remainingFiles: true },
  { branchOid: undefined },
])
  test(`initial safety rejection ${JSON.stringify(changes)}`, () => {
    assert.equal(step(start(), observe(changes)).ok, false);
  });

test("replaced directory and active borrower are rejected again after intent", () => {
  const s: State = { ...start(), phase: "revalidate", marker };
  for (const changes of [
    { identityChanged: true },
    { active: true },
    { branchIdentity: "replacement" },
  ])
    assert.equal(step(s, observe(changes)).ok, false);
});

test("missing provenance cannot authorize missing checkout recovery", () => {
  assert.equal(
    step(start(), observe({ worktreeExists: false, branchIdentity: undefined })).ok,
    false,
  );
  assert.equal(
    step(
      initial({ ...record, baseCommit: "unknown" }, false),
      observe({ worktreeExists: false, branchOid: undefined }),
    ).ok,
    false,
  );
});

test("missing checkout recovery requires both path and Git registration to be absent", () => {
  const s: State = { ...start(), phase: "revalidate", marker };
  for (const registeredWorktree of [true, undefined])
    assert.equal(
      step(s, observe({ worktreeExists: false, registeredWorktree })).ok,
      false,
      "a missing path with a surviving or unknown Git registration is not cleaned",
    );
  advance(s, observe({ worktreeExists: false, registeredWorktree: false }), "save-removed", "save");
});

test("root absence-only mode does not narrow ordinary descendant cleanup", () => {
  const state = initial(record, false, { reconcileAbsentOnly: true });
  const intent = advance(state, observe(), "save-intent", "save");
  const revalidate = advance(intent, { type: "saved" }, "revalidate", "inspect");
  advance(revalidate, observe(), "remove", "remove");
});

test("absence-only reconciliation refuses same-identity path or registration reappearance", () => {
  const state = initial(record, true, { reconcileAbsentOnly: true });
  const first = step(state, observe({ worktreeExists: false, registeredWorktree: false }));
  assert.equal(first.ok, true);
  if (!first.ok) throw new Error(first.error);
  assert.equal(first.effect, "save");
  assert.notEqual(first.effect, "remove");
  const revalidate = advance(first.state, { type: "saved" }, "revalidate", "inspect");
  assert.equal(
    step(revalidate, observe({ worktreeExists: true, registeredWorktree: true })).ok,
    false,
  );
  assert.equal(
    step(revalidate, observe({ worktreeExists: false, registeredWorktree: true })).ok,
    false,
  );
});

test("missing checkout recovery with and without a surviving branch", () => {
  advance(start(), observe({ worktreeExists: false }), "save-intent", "save");
  advance(
    start(),
    observe({ worktreeExists: false, branchOid: undefined }),
    "save-cleaned",
    "save",
  );
  const s = { ...start(), phase: "revalidate" as const, marker };
  advance(s, observe({ worktreeExists: false }), "save-removed", "save");
});

for (const phase of ["intent", "worktree-removed", "cleaned"] as const)
  test(`resume after interruption at ${phase}`, () => {
    const s = initial({ ...record, reap: { ...marker, phase } }, false);
    if (phase === "cleaned") {
      advance(s, observe({ worktreeExists: false }), "done", "done");
      assert.equal(step(s, observe()).ok, false);
      assert.equal(step(s, observe({ worktreeExists: false, active: true })).ok, false);
    } else {
      advance(
        s,
        observe({ worktreeExists: false }),
        phase === "intent" ? "revalidate" : "verify",
        "inspect",
      );
      advance(s, observe({ worktreeExists: false, branchOid: undefined }), "save-cleaned", "save");
    }
  });

for (const changes of [
  { worktreeExists: true },
  { identityChanged: true },
  { active: true },
  { activityUnavailable: "unknown" },
  { branchOid: "changed" },
])
  test(`post-removal rejection ${JSON.stringify(changes)}`, () => {
    const s: State = { ...start(), phase: "verify", marker };
    assert.equal(step(s, observe({ worktreeExists: false, ...changes })).ok, false);
  });

test("reserved root can be unreleased but cannot be active", () => {
  const s = initial(record, true);
  advance(s, observe({ released: false }), "save-intent", "save");
  assert.equal(step(s, observe({ released: false, active: true })).ok, false);
});

for (const phase of ["marked", "worktree-removed", "cleaned"] as const)
  test(`completion recovery ${phase}`, () => {
    const s = initial(
      { ...record, completion: { ...marker, phase } as OwnedWorktree["completion"] },
      false,
    );
    advance(
      s,
      observe({
        worktreeExists: false,
        ...(phase === "worktree-removed" ? {} : { branchOid: undefined }),
      }),
      "save-cleaned",
      "save",
    );
  });

test("every unexpected acknowledgement and observation is rejected", () => {
  for (const phase of [
    "inspect",
    "save-intent",
    "revalidate",
    "remove",
    "save-removed",
    "verify",
    "save-cleaned",
    "done",
  ] as const) {
    const s: State = { ...start(), phase, marker };
    if (!["save-intent", "save-removed", "save-cleaned"].includes(phase))
      assert.equal(step(s, { type: "saved" }).ok, false);
    if (phase !== "remove") assert.equal(step(s, { type: "removed" }).ok, false);
    if (!["inspect", "revalidate", "verify"].includes(phase))
      assert.equal(step(s, observe()).ok, false);
  }
});
