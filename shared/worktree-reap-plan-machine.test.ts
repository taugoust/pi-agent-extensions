import assert from "node:assert/strict";
import { test } from "node:test";
import { initial, step, type Event, type State } from "./worktree-reap-plan-machine.ts";
import type { OwnedWorktree } from "./subagent-worktrees.ts";
import type { CompletionInspection } from "./worktree-completion.ts";
import type { WorktreeReapRequest } from "./worktree-reap.ts";

const physicalIdentity = { dev: "11", ino: "22", birthtimeMs: "33", gitDir: "/opaque/gitdir" };
const checkoutIdentity = { dev: "44", ino: "55", birthtimeMs: "66" };
function record(
  owner: string,
  task: string,
  child = `${task}-child`,
  path = `/opaque/${task}`,
  changes: Partial<OwnedWorktree> = {},
): OwnedWorktree {
  return {
    version: 1,
    ownerSessionId: owner,
    taskId: task,
    childId: child,
    title: task,
    repo: `/repo/${task}`,
    commonDir: `/opaque/common/${task}`,
    path,
    cwd: path,
    branch: `branch-${task}`,
    baseCommit: "a".repeat(40),
    includedChanges: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    released: true,
    state: "ready",
    physicalIdentity,
    checkoutIdentity,
    ...changes,
  };
}
const rootIdentity = { ownerSessionId: "root-owner", taskId: "root-task", childId: "root-child" };
const makeRequest = (changes: Partial<WorktreeReapRequest> = {}): WorktreeReapRequest => ({
  actorSessionId: "authenticated-actor",
  root: rootIdentity,
  descendants: [],
  ownedSessionIds: ["worker-owner", "root-owner"],
  context: {
    cwd: "/opaque/cwd",
    isIdle: () => true,
    hasPendingMessages: () => false,
  },
  ...changes,
});
type PlannedState = Extract<State, { phase: "planned" }>;
function planned(
  request = makeRequest(),
  inventory: OwnedWorktree[] = [],
  managedActivityAvailable = false,
): PlannedState {
  const start = initial(request);
  const result = step(start, {
    type: "inventory",
    inventory,
    managedActivityAvailable,
  });
  assert.equal(result.ok, true, result.error);
  if (!result.ok) throw new Error(result.error);
  assert.equal(result.state.phase, "planned");
  if (result.state.phase !== "planned") throw new Error("Expected planned state");
  return result.state;
}
function advance(state: PlannedState, event: Event): PlannedState {
  const result = step(state, event);
  assert.equal(result.ok, true, result.error);
  if (!result.ok) throw new Error(result.error);
  if (result.state.phase !== "planned") throw new Error("Expected planned state");
  return result.state;
}
function rejects(state: State, event: Event, label?: string) {
  const report = state.phase === "planned" ? structuredClone(state.report) : undefined;
  const result = step(state, event);
  assert.equal(result.ok, false, label);
  if (state.phase === "planned") assert.deepEqual(state.report, report);
}
const cleanInspection: CompletionInspection = {
  owned: true,
  released: true,
  retained: false,
  active: false,
  remainingFiles: false,
  identityChanged: false,
  worktreeExists: true,
  branchOid: "a".repeat(40),
  branchIdentity: "b".repeat(64),
  branchName: "branch-task",
};

test("default safety excludes only the exact root from descendant lifecycle lookup", () => {
  const root = record(rootIdentity.ownerSessionId, rootIdentity.taskId, rootIdentity.childId);
  const descendant = record("worker-owner", "leaf");
  const state = planned(
    makeRequest({ descendants: [{ ...descendant, reaped: false }] }),
    [root, descendant],
    true,
  );
  for (const [row, active] of [
    [root, false],
    [descendant, true],
    [{ ...root, childId: "replacement-child" }, true],
  ] as const) {
    const result = step(state, { type: "default-safety", record: row });
    assert.equal(result.ok, true);
    if (!result.ok) throw new Error(result.error);
    assert.deepEqual(result.safety, { active, retained: false });
  }
});

test("blocked reports preserve raw dirty facts and changed paths for caller refusal policy", () => {
  const descendant = record("worker-owner", "leaf");
  const start = planned(
    makeRequest({ descendants: [{ ...descendant, reaped: true }] }),
    [descendant],
    true,
  );
  const result = advance(start, {
    type: "blocked",
    record: descendant,
    reason: "opaque prior guard failure",
    inspection: { remainingFiles: true, remainingPaths: ["deep/untracked.txt"] },
  });
  assert.equal(result.report.blocked[0].remainingFiles, true);
  assert.deepEqual(result.report.blocked[0].remainingPaths, ["deep/untracked.txt"]);
  assert.ok(result.report.blocked[0].reason.includes("deep/untracked.txt"));
  assert.deepEqual(start.report.blocked, []);
});

// The reducer receives opaque path and checkout facts. It must not infer ownership by parsing them.
test("inventory recognizes linked borrowed roots with opaque paths", () => {
  const worker = record(
    "worker-owner",
    "worker-task",
    "worker-child",
    "opaque://linked checkout ☃",
  );
  const attachedRoot = record(
    "harness-owner",
    "harness-task",
    "harness-child",
    "opaque://harness checkout",
    {
      released: false,
      borrowers: [{ ...rootIdentity, released: false }],
    },
  );
  const state = planned(
    makeRequest({
      root: rootIdentity,
      cleanupBorrowedRoot: true,
      ownedSessionIds: ["worker-owner"],
      descendants: [
        { ...rootIdentity, reaped: true },
        {
          ownerSessionId: worker.ownerSessionId,
          taskId: worker.taskId,
          childId: worker.childId,
          reaped: true,
        },
      ],
    }),
    [worker, attachedRoot],
  );
  assert.equal(state.borrowedRoot, attachedRoot);
  assert.deepEqual(state.request.root, {
    ownerSessionId: "harness-owner",
    taskId: "harness-task",
    childId: "harness-child",
  });
  assert.deepEqual(state.selected, [worker, attachedRoot]);
  assert.deepEqual(state.report.retainedParentWorktrees, []);
  assert.equal(state.report.blocked.length, 1);
  assert.equal(state.report.blocked.length, 1);
  assert.equal(state.report.blocked[0].path, attachedRoot.path);
});

test("borrowed roots are retained unless explicit cleanup or force requests removal", () => {
  const borrowed = record("harness-owner", "harness-task", "harness-child", "/opaque/borrowed", {
    borrowers: [{ ...rootIdentity, released: true }],
  });
  for (const options of [
    {},
    { cleanupBorrowedRoot: true },
    { force: true, reason: "operator cleanup" },
  ]) {
    const state = planned(makeRequest({ ...options, ownedSessionIds: ["harness-owner"] }), [
      borrowed,
    ]);
    if (!options.cleanupBorrowedRoot && !options.force) {
      assert.equal(state.request.root, undefined);
      assert.deepEqual(state.selected, []);
      assert.deepEqual(state.report.retainedParentWorktrees, [
        {
          ownerSessionId: borrowed.ownerSessionId,
          taskId: borrowed.taskId,
          childId: borrowed.childId,
          path: borrowed.path,
          physicalIdentity,
        },
      ]);
    } else assert.deepEqual(state.selected, [borrowed]);
  }
});

test("inventory rejects ambiguity, duplicate targets, missing actors and invalid reasons", () => {
  const twoBorrowers = ["one", "two"].map((task, i) =>
    record(`owner-${i}`, task, `child-${i}`, `/opaque/${i}`, {
      borrowers: [{ ...rootIdentity, released: true }],
    }),
  );
  const inventory = initial(makeRequest());
  rejects(
    inventory,
    { type: "inventory", inventory: twoBorrowers },
    "Ambiguous worktree attachment ownership. Refusing reap",
  );
  for (const descendants of [
    [
      { ...rootIdentity, reaped: true },
      { ...rootIdentity, reaped: false },
    ],
  ])
    rejects(
      initial(makeRequest({ descendants })),
      { type: "inventory", inventory: [] },
      "Duplicate attributed reap target",
    );
  rejects(
    initial(makeRequest({ actorSessionId: "" })),
    { type: "inventory", inventory: [] },
    "Authenticated actor session is required",
  );
  for (const reason of [undefined, " \n", "é".repeat(501)])
    rejects(
      initial(makeRequest({ force: true, reason })),
      { type: "inventory", inventory: [] },
      "Force audit requires a reason of 1–1000 bytes",
    );
  assert.equal(
    new TextEncoder().encode(
      planned(makeRequest({ force: true, reason: "☃".repeat(333) })).request.reason,
    ).length,
    999,
  );
});

test("inventory checks requested root child identity and accounts for every owned record", () => {
  const replacement = record("root-owner", "root-task", "new-child", "/opaque/new");
  const orphan = record("worker-owner", "unattributed", "orphan-child", "/opaque/orphan");
  const state = planned(
    makeRequest({
      descendants: [
        {
          ownerSessionId: orphan.ownerSessionId,
          taskId: orphan.taskId,
          childId: orphan.childId,
          reaped: true,
        },
      ],
    }),
    [replacement, orphan],
  );
  assert.deepEqual(state.selected, [orphan]);
  assert.equal(state.report.blocked.length, 1);
  assert.equal(state.remainingCandidates.length, 2);
  const force = planned(makeRequest({ force: true, reason: "replace" }), [replacement]);
  assert.deepEqual(force.selected, [replacement]);
  assert.equal(
    force.report.blocked.length,
    0,
    "force audit may inspect but never remove the newer root",
  );
});

test(
  "stale root reconciles only exact newer registry identity with checkout " + "and Git absent",
  () => {
    const newer = record(
      rootIdentity.ownerSessionId,
      rootIdentity.taskId,
      "new-child",
      "/new-root",
    );
    const orphan = record("worker-owner", "leaf");
    const request = makeRequest({
      actorSessionId: rootIdentity.ownerSessionId,
      descendants: [
        {
          ownerSessionId: orphan.ownerSessionId,
          taskId: orphan.taskId,
          childId: orphan.childId,
          reaped: true,
        },
      ],
    });
    const state = planned(request, [newer, orphan]);
    assert.deepEqual(state.selected, [orphan]);
    assert.equal(state.staleRootCandidate, newer);
    assert.equal(state.report.blocked.length, 1);
    const absence = {
      ...cleanInspection,
      worktreeExists: false,
      registeredWorktree: false,
    };
    const reconciled = step(state, {
      type: "stale-root-inspection",
      record: newer,
      latest: newer,
      inspection: absence,
    });
    assert.equal(reconciled.ok, true);
    if (!reconciled.ok || reconciled.state.phase !== "planned")
      throw new Error("Expected stale-root reconciliation");
    assert.equal(reconciled.state.staleRootReconciled, true);
    assert.equal(reconciled.state.report.blocked.length, 0);
    assert.deepEqual(reconciled.state.selected, [orphan]);
    assert.deepEqual(reconciled.state.remainingCandidates, [orphan]);
    assert.equal(reconciled.state.retainedRecords[0], newer);
    for (const changes of [
      { worktreeExists: true },
      { registeredWorktree: true },
      { identityChanged: true },
      { active: true },
      { released: false },
      { retained: true },
      { owned: false },
      { remainingFiles: true },
    ]) {
      assert.equal(
        step(state, {
          type: "stale-root-inspection",
          record: newer,
          latest: newer,
          inspection: { ...absence, ...changes },
        }).ok,
        false,
        `unsafe stale-root observation must block: ${JSON.stringify(changes)}`,
      );
    }
    assert.equal(
      step(state, {
        type: "stale-root-inspection",
        record: newer,
        latest: { ...newer, path: "/replacement" },
        inspection: absence,
      }).ok,
      false,
    );
    assert.equal(
      step(state, {
        type: "stale-root-inspection",
        record: newer,
        latest: newer,
        inspection: absence,
      }).ok,
      true,
      "rechecking absence is safe but never selects the newer root for removal",
    );
    const force = planned(makeRequest({ force: true, reason: "operator" }), [newer]);
    assert.deepEqual(force.selected, [newer], "force selects only for its audit-only path");
    assert.equal(force.report.blocked.length, 0);
  },
);

test("missing target candidate requires direct owner and managed activity observer", () => {
  const row = record("authenticated-actor", "task-a");
  const request = makeRequest({
    root: undefined,
    ownedSessionIds: [row.ownerSessionId],
    descendants: [],
  });
  const unavailable = planned(request, [row]);
  assert.equal(unavailable.report.blocked.length, 1);
  const state = planned(request, [row], true);
  assert.equal(state.report.blocked.length, 0);
  assert.equal(state.missingTargetCandidates.has(`${row.ownerSessionId}\0${row.taskId}`), true);
  assert.equal(
    step(state, {
      type: "validate-record",
      record: row,
      latest: row,
      auditOnly: false,
    }).ok,
    false,
    "candidate cannot enter normal cleanup before a dedicated absence observation",
  );
  const absence = {
    ...cleanInspection,
    worktreeExists: false,
    registeredWorktree: false,
  };
  const inspected = step(state, {
    type: "missing-target-inspection",
    record: row,
    latest: row,
    inspection: absence,
  });
  assert.equal(inspected.ok, true);
  if (!inspected.ok || inspected.state.phase !== "planned") throw new Error("Expected proof state");
  assert.equal(
    step(inspected.state, {
      type: "missing-target-inspection",
      record: row,
      latest: row,
      inspection: { ...absence, worktreeExists: true, registeredWorktree: true },
    }).ok,
    false,
    "an absent checkout restored after preflight cannot become a removal candidate",
  );
  const validated = step(inspected.state, {
    type: "validate-record",
    record: row,
    latest: row,
    auditOnly: false,
  });
  assert.equal(validated.ok, true);
  const safety = step(inspected.state, { type: "default-safety", record: row });
  assert.equal(safety.ok, true);
  if (safety.ok) assert.deepEqual(safety.safety, { active: false, retained: false });

  assert.equal(
    step(state, {
      type: "missing-target-inspection",
      record: row,
      latest: { ...row, path: "/replaced/path" },
      inspection: absence,
    }).ok,
    false,
    "a replaced registry identity cannot reconcile",
  );
  for (const changes of [
    { worktreeExists: true },
    { registeredWorktree: true },
    { registeredWorktree: undefined },
    { identityChanged: true },
    { active: true },
    { remainingFiles: true },
    { retained: true },
    { activityUnavailable: "activity unknown" },
    { branchOid: "a".repeat(40), branchIdentity: undefined },
  ]) {
    assert.equal(
      step(state, {
        type: "missing-target-inspection",
        record: row,
        latest: row,
        inspection: { ...absence, ...changes },
      }).ok,
      false,
      `unsafe missing-target observation must block: ${JSON.stringify(changes)}`,
    );
  }

  assert.equal(
    planned(makeRequest({ ...request, actorSessionId: "another-owner" }), [row], true).report
      .blocked.length,
    1,
  );
  assert.equal(
    planned(request, [{ ...row, physicalIdentity: undefined }], true).report.blocked.length,
    1,
  );
  assert.equal(
    planned(request, [{ ...row, checkoutIdentity: undefined }], true).report.blocked.length,
    1,
  );
  assert.equal(planned(request, [{ ...row, released: false }], true).report.blocked.length, 1);
});

test("descendant evidence requires exact child, reaped state and released record", () => {
  const row = record("worker-owner", "task-a");
  const descendant = {
    ownerSessionId: row.ownerSessionId,
    taskId: row.taskId,
    childId: row.childId,
    reaped: true,
  };
  for (const changes of [
    { descendants: [] },
    { descendants: [{ ...descendant, childId: "different" }] },
    { descendants: [{ ...descendant, reaped: false }] },
  ]) {
    const state = planned(makeRequest(changes), [row]);
    assert.equal(state.report.blocked.length, 1);
  }
  const unreleased = record(row.ownerSessionId, row.taskId, row.childId, row.path, {
    released: false,
  });
  assert.equal(
    planned(makeRequest({ descendants: [descendant] }), [unreleased]).report.blocked.length,
    1,
  );
});

test("selected descendants sort deterministically before root and force includes root", () => {
  const root = record(rootIdentity.ownerSessionId, rootIdentity.taskId, rootIdentity.childId);
  const rows = [record("worker-z", "task-z"), record("worker-b", "task-a"), root];
  const normal = planned(
    makeRequest({
      ownedSessionIds: rows.map((row) => row.ownerSessionId),
      descendants: rows.slice(0, 2).map((row) => ({
        ownerSessionId: row.ownerSessionId,
        taskId: row.taskId,
        childId: row.childId,
        reaped: true,
      })),
    }),
    rows,
  );
  assert.deepEqual(
    normal.selected.map((row) => row.taskId),
    ["task-a", "task-z", "root-task"],
  );
  const forced = planned(
    makeRequest({
      force: true,
      reason: "audit",
      ownedSessionIds: rows.map((r) => r.ownerSessionId),
    }),
    rows,
  );
  assert.deepEqual(
    forced.selected.map((row) => row.taskId),
    ["task-a", "task-z", "root-task"],
  );
});

test("audit records provenance, actor and trimmed UTF-8 reason", () => {
  const row = record("worker-owner", "audit-task", "audit-child", "/opaque/audit-path");
  const state = planned(
    makeRequest({
      force: true,
      reason: "  café ☃  ",
      root: undefined,
      ownedSessionIds: [row.ownerSessionId],
    }),
    [row],
  );
  const verifiedResult = step(state, {
    type: "audit",
    record: row,
    latest: row,
    at: "stamp",
    observedPathIdentity: { dev: "1", ino: "2", birthtimeMs: "3" },
    regularDirectory: true,
    inspection: cleanInspection,
  });
  assert.equal(verifiedResult.ok, true);
  if (!verifiedResult.ok) throw new Error(verifiedResult.error);
  assert.deepEqual(verifiedResult.save?.reapAudits?.[0], {
    at: "stamp",
    actorSessionId: "authenticated-actor",
    recordedIdentity: {
      ownerSessionId: row.ownerSessionId,
      taskId: row.taskId,
      childId: row.childId,
    },
    reason: "café ☃",
    path: row.path,
    recordedPhysicalIdentity: physicalIdentity,
    observedPathIdentity: { dev: "1", ino: "2", birthtimeMs: "3" },
    provenance: "verified",
  });
  const uncertainResult = step(state, {
    type: "audit",
    record: row,
    latest: row,
    at: "stamp-2",
    observedPathIdentity: { dev: "1", ino: "2", birthtimeMs: "3" },
    regularDirectory: false,
  });
  assert.equal(uncertainResult.ok, true);
  if (!uncertainResult.ok) throw new Error(uncertainResult.error);
  assert.equal(uncertainResult.save?.reapAudits?.[0].provenance, "uncertain");
  assert.equal(
    uncertainResult.save?.reapAudits?.[0].uncertainty,
    "Recorded path is not a regular worktree directory",
  );
  const missingResult = step(state, {
    type: "audit",
    record: row,
    latest: row,
    at: "stamp-3",
    observationError: "ENOENT: no such file",
  });
  assert.equal(missingResult.ok, true);
  if (!missingResult.ok) throw new Error(missingResult.error);
  assert.equal(missingResult.save?.reapAudits?.[0].provenance, "missing");
});

test("audit uncertainty covers missing identity, mismatch and observation errors", () => {
  const row = record("worker-owner", "audit-task", "audit-child", "/opaque/audit-path");
  const state = planned(
    makeRequest({
      force: true,
      reason: "reason",
      root: undefined,
      ownedSessionIds: [row.ownerSessionId],
    }),
    [row],
  );
  const unregistered = record(row.ownerSessionId, row.taskId, row.childId, row.path, {
    physicalIdentity: undefined,
  });
  const unregisteredResult = step(state, {
    type: "audit",
    record: unregistered,
    latest: unregistered,
    at: "1",
    regularDirectory: true,
    inspection: cleanInspection,
  });
  assert.equal(unregisteredResult.ok, true);
  if (!unregisteredResult.ok) throw new Error(unregisteredResult.error);
  assert.equal(
    unregisteredResult.save?.reapAudits?.[0].uncertainty,
    "Registry physical identity is unavailable",
  );
  const changedResult = step(state, {
    type: "audit",
    record: row,
    latest: row,
    at: "2",
    regularDirectory: true,
    inspection: { ...cleanInspection, identityChanged: true },
  });
  assert.equal(changedResult.ok, true);
  if (!changedResult.ok) throw new Error(changedResult.error);
  assert.equal(
    changedResult.save?.reapAudits?.[0].uncertainty,
    "Worktree provenance could not be verified",
  );
  const errorResult = step(state, {
    type: "audit",
    record: row,
    latest: row,
    at: "3",
    observationError: "permission denied",
  });
  assert.equal(errorResult.ok, true);
  if (!errorResult.ok) throw new Error(errorResult.error);
  assert.equal(errorResult.save?.reapAudits?.[0].uncertainty, "permission denied");
  rejects(
    state,
    { type: "audit", record: row, latest: undefined, at: "4" },
    "Owned registry identity changed",
  );
  rejects(
    state,
    {
      type: "audit",
      record: row,
      latest: record(row.ownerSessionId, row.taskId, row.childId, row.path, { branch: "changed" }),
      at: "5",
    },
    "Owned registry identity changed",
  );
});

test("audit deduplicates timestamps and enforces the history cap", () => {
  const row = record("worker-owner", "audit-task", "audit-child", "/opaque/audit-path");
  const state = planned(
    makeRequest({
      force: true,
      reason: "reason",
      root: undefined,
      ownedSessionIds: [row.ownerSessionId],
    }),
    [row],
  );
  const event: Event = {
    type: "audit",
    record: row,
    latest: row,
    at: "first",
    observationError: "uncertain",
  };
  const once = step(state, event);
  assert.equal(once.ok, true);
  if (!once.ok || !once.save) throw new Error("Expected audit save");
  const again = step(state, { ...event, latest: once.save, at: "second" });
  assert.equal(again.ok, true);
  if (!again.ok) throw new Error(again.error);
  assert.equal(again.save, undefined);
  const full = record(row.ownerSessionId, row.taskId, row.childId, row.path, {
    reapAudits: Array.from({ length: 32 }, (_, i) => ({
      at: `old-${i}`,
      actorSessionId: "actor",
      recordedIdentity: {
        ownerSessionId: row.ownerSessionId,
        taskId: row.taskId,
        childId: row.childId,
      },
      reason: "other",
      path: row.path,
      provenance: "uncertain" as const,
    })),
  });
  const fullState = planned(
    makeRequest({
      force: true,
      reason: "reason",
      root: undefined,
      ownedSessionIds: [row.ownerSessionId],
    }),
    [full],
  );
  rejects(
    fullState,
    { type: "audit", record: full, latest: full, at: "new", observationError: "new identity" },
    "Durable worktree reap audit history is full. Operator review/archive required",
  );
});

test("remaining paths and worktree identities aggregate separately", () => {
  const one = record("worker-owner", "one", "child-1", "/opaque/one");
  const replacement = record("worker-owner", "one", "child-2", "/opaque/replacement");
  const two = record("worker-owner", "two", "child-2", "/opaque/two");
  let state = planned(makeRequest({ root: undefined, ownedSessionIds: ["worker-owner"] }), [
    one,
    two,
  ]);
  state = advance(state, {
    type: "remaining",
    observations: [
      { record: one, exists: true },
      { record: one, exists: true },
      { record: two, exists: false },
      { record: replacement, exists: true },
    ],
  });
  assert.deepEqual(state.report.remaining, [one.path, replacement.path]);
  assert.deepEqual(state.report.remainingWorktrees, [
    {
      ownerSessionId: one.ownerSessionId,
      taskId: one.taskId,
      childId: "child-2",
      path: replacement.path,
      physicalIdentity,
    },
  ]);
  const pathsOnly = advance(state, {
    type: "remaining",
    pathsOnly: true,
    observations: [{ record: two, exists: true }],
  });
  assert.deepEqual(pathsOnly.report.remaining, [one.path, replacement.path, two.path]);
  assert.deepEqual(pathsOnly.report.remainingWorktrees, state.report.remainingWorktrees);
});

test("retained root reconciliation excludes only its exact identity and keeps descendants", () => {
  const root = record("root-owner", "root-task", "root-child");
  const descendant = record("worker-owner", "worker-task", "worker-child");
  const changedRoot = { ...root, branch: "replacement-branch" };
  const request = makeRequest({
    root: { ownerSessionId: root.ownerSessionId, taskId: root.taskId, childId: root.childId },
    descendants: [
      {
        ownerSessionId: descendant.ownerSessionId,
        taskId: descendant.taskId,
        childId: descendant.childId,
        reaped: true,
      },
    ],
  });
  const state = planned(request, [root, descendant]);
  const retained = advance(state, {
    type: "retained-root",
    record: root,
    reason: "kept",
    exists: true,
  });
  assert.equal(retained.report.retainedWorktrees?.[0]?.path, root.path);
  const scoped = step(retained, {
    type: "reconcile-scope",
    inventory: [root, descendant, changedRoot],
  });
  assert.equal(scoped.ok, true);
  if (!scoped.ok) throw new Error(scoped.error);
  assert.deepEqual(scoped.scope, [descendant, changedRoot]);
});

test("reconciliation blocks changed or remaining worktrees except in audit mode", () => {
  const known = record("worker-owner", "known");
  const changed = record("worker-owner", "new", "new-child", "/opaque/new");
  const state = planned(
    makeRequest({
      root: undefined,
      ownedSessionIds: ["worker-owner"],
      descendants: [
        {
          ownerSessionId: known.ownerSessionId,
          taskId: known.taskId,
          childId: known.childId,
          reaped: true,
        },
      ],
    }),
    [known],
  );
  const normal = advance(state, {
    type: "reconcile",
    auditOnly: false,
    observations: [
      { record: known, exists: true },
      { record: changed, exists: true },
    ],
  });
  assert.equal(normal.report.blocked.length, 2);
  assert.deepEqual(normal.report.remaining, [known.path, changed.path]);
  const audit = advance(state, {
    type: "reconcile",
    auditOnly: true,
    observations: [{ record: known, exists: true }],
  });
  assert.equal(audit.report.blocked.length, 0);
  assert.deepEqual(audit.report.remaining, []);
});

test("reconciliation excludes retained parents and out-of-scope inventory", () => {
  const borrowed = record("borrower-owner", "parent", "parent-child", "/opaque/parent", {
    borrowers: [{ ...rootIdentity, released: true }],
  });
  const outside = record("unowned", "outside");
  const state = planned(makeRequest({ root: rootIdentity, ownedSessionIds: ["worker-owner"] }), [
    borrowed,
  ]);
  assert.equal(state.report.retainedParentWorktrees.length, 1);
  const reconciled = advance(state, {
    type: "reconcile",
    auditOnly: false,
    observations: [
      { record: borrowed, exists: true },
      { record: outside, exists: true },
    ],
  });
  assert.equal(reconciled.report.blocked.length, 0);
  assert.deepEqual(reconciled.report.remaining, []);
});

test("removal guard rejects safety blockers and accepts exact identity", () => {
  const row = record("worker-owner", "task");
  const state = planned(makeRequest({ root: undefined, ownedSessionIds: [row.ownerSessionId] }), [
    row,
  ]);
  const good: Event = {
    type: "removal-guard",
    record: row,
    inspection: cleanInspection,
    root: false,
    branchOid: "a".repeat(40),
    branchIdentity: "b".repeat(64),
  };
  assert.equal(step(state, good).ok, true);
  assert.equal(step(initial(makeRequest()), good).ok, true);
  const blockers: [Partial<CompletionInspection>, string][] = [
    [{ owned: false }, "Harness ownership cannot be verified"],
    [{ released: false }, "Worktree lifecycle is not released"],
    [{ retained: true }, "Explicit retention or retained evidence prevents worktree reap"],
    [{ activityUnavailable: "activity unknown" }, "activity unknown"],
    [{ active: true }, "An agent, process, or user is still using the worktree"],
    [
      { identityChanged: true },
      "Worktree path, physical identity, repository, or branch identity changed",
    ],
    [
      { remainingFiles: true, remainingPaths: ["opaque file"] },
      "Worktree contains remaining files",
    ],
    [{ worktreeExists: false }, "Recorded worktree path is missing before removal"],
    [{ branchOid: "c".repeat(40) }, "Branch identity or history changed since reap intent"],
    [{ branchIdentity: "d".repeat(64) }, "Branch identity or history changed since reap intent"],
    [{ branchName: "replacement" }, "Branch identity or history changed since reap intent"],
  ];
  for (const [patch, error] of blockers) {
    const event = { ...good, inspection: { ...cleanInspection, ...patch } } as Event;
    if (patch.remainingFiles) {
      const result = step(state, event);
      assert.equal(result.ok, false);
    } else rejects(state, event, error);
  }
  rejects(
    state,
    { ...good, branchOid: "c".repeat(40) },
    "Branch identity or history changed since reap intent",
  );
  const fsTypeRecord = record(row.ownerSessionId, row.taskId, row.childId, row.path, {
    reap: {
      version: 1,
      phase: "intent",
      requestedAt: "now",
      branchOid: "a".repeat(40),
      branchIdentity: "b".repeat(64),
      branchName: row.branch,
      branchFsType: "expected-fs",
    },
  });
  rejects(
    state,
    {
      ...good,
      record: fsTypeRecord,
      inspection: { ...cleanInspection, branchFsType: "changed-fs" },
    },
    "Branch identity or history changed since reap intent",
  );
});

test("root guard permits unreleased root but rejects active identity", () => {
  const row = record(
    rootIdentity.ownerSessionId,
    rootIdentity.taskId,
    rootIdentity.childId,
    "/opaque/root",
    {
      released: false,
      reap: {
        version: 1,
        phase: "intent",
        requestedAt: "now",
        branchOid: "a".repeat(40),
        branchIdentity: "b".repeat(64),
        branchName: "branch-root-task",
      },
    },
  );
  const state = planned(makeRequest({ ownedSessionIds: [row.ownerSessionId] }), [row]);
  const event: Event = {
    type: "removal-guard",
    record: row,
    inspection: { ...cleanInspection, branchName: "branch-root-task" },
    root: true,
    branchOid: "a".repeat(40),
    branchIdentity: "b".repeat(64),
  };
  assert.equal(step(state, event).ok, true);
  assert.equal(
    step(state, {
      ...event,
      inspection: { ...cleanInspection, released: false, branchName: "branch-root-task" },
    }).ok,
    true,
  );
  rejects(
    state,
    { ...event, inspection: { ...cleanInspection, active: true, branchName: "branch-root-task" } },
    "An agent, process, or user is still using the worktree",
  );
});

test("record validation rejects identity changes and unauthorized descendant cleanup", () => {
  const row = record("worker-owner", "validated");
  const target = {
    ownerSessionId: row.ownerSessionId,
    taskId: row.taskId,
    childId: row.childId,
    reaped: true,
  };
  const state = planned(
    makeRequest({ root: undefined, ownedSessionIds: [row.ownerSessionId], descendants: [target] }),
    [row],
  );
  const valid = step(state, {
    type: "validate-record",
    record: row,
    latest: row,
    auditOnly: false,
  });
  assert.equal(valid.ok, true);
  if (valid.ok) assert.equal(valid.root, false);
  rejects(
    state,
    { type: "validate-record", record: row, auditOnly: false },
    "Owned registry identity changed",
  );
  rejects(
    state,
    {
      type: "validate-record",
      record: row,
      latest: record(row.ownerSessionId, row.taskId, row.childId, "/different-path"),
      auditOnly: false,
    },
    "Owned registry identity changed",
  );
  rejects(
    state,
    {
      type: "validate-record",
      record: row,
      latest: record(row.ownerSessionId, row.taskId, row.childId, row.path, { released: false }),
      auditOnly: false,
    },
    "Descendant is not verified reaped and released",
  );
  const notReaped = planned(
    makeRequest({
      root: undefined,
      ownedSessionIds: [row.ownerSessionId],
      descendants: [{ ...target, reaped: false }],
    }),
    [row],
  );
  rejects(
    notReaped,
    { type: "validate-record", record: row, latest: row, auditOnly: false },
    "Descendant is not verified reaped and released",
  );
  assert.equal(
    step(state, {
      type: "validate-record",
      record: row,
      latest: record(row.ownerSessionId, row.taskId, row.childId, row.path, { released: false }),
      auditOnly: true,
    }).ok,
    true,
  );
  const rootState = planned(
    makeRequest({
      root: {
        ownerSessionId: row.ownerSessionId,
        taskId: row.taskId,
        childId: row.childId,
      },
      ownedSessionIds: [],
    }),
    [row],
  );
  const validRoot = step(rootState, {
    type: "validate-record",
    record: row,
    latest: record(row.ownerSessionId, row.taskId, row.childId, row.path, { released: false }),
    auditOnly: false,
  });
  assert.equal(validRoot.ok, true);
  if (validRoot.ok) assert.equal(validRoot.root, true);
});

test("default safety reflects authenticated descendant reaped evidence without retention", () => {
  const row = record("worker-owner", "safety");
  const inactive = planned(
    makeRequest({
      root: undefined,
      ownedSessionIds: [row.ownerSessionId],
      descendants: [
        {
          ownerSessionId: row.ownerSessionId,
          taskId: row.taskId,
          childId: row.childId,
          reaped: true,
        },
      ],
    }),
    [row],
  );
  const active = planned(makeRequest({ root: undefined, ownedSessionIds: [row.ownerSessionId] }), [
    row,
  ]);
  const safe = step(inactive, { type: "default-safety", record: row });
  assert.equal(safe.ok, true);
  if (safe.ok) assert.deepEqual(safe.safety, { active: false, retained: false });
  const unsafe = step(active, { type: "default-safety", record: row });
  assert.equal(unsafe.ok, true);
  if (unsafe.ok) assert.deepEqual(unsafe.safety, { active: true, retained: false });
});

test("non-force requests cannot create force audit records", () => {
  const row = record("worker-owner", "audit");
  const state = planned(makeRequest({ root: undefined, ownedSessionIds: [row.ownerSessionId] }), [
    row,
  ]);
  rejects(
    state,
    { type: "audit", record: row, latest: row, at: "now" },
    "Force audit was not requested",
  );
});

test("events reject before inventory and repeated inventory after planning", () => {
  const start = initial(makeRequest());
  for (const event of [
    { type: "remaining", observations: [] },
    { type: "blocked", record: record("x", "x"), reason: "x" },
    { type: "removed", record: record("x", "x") },
    { type: "reconcile", observations: [], auditOnly: false },
    {
      type: "validate-record",
      record: record("x", "x"),
      latest: record("x", "x"),
      auditOnly: false,
    },
    { type: "default-safety", record: record("x", "x") },
    { type: "audit", record: record("x", "x"), latest: record("x", "x"), at: "now" },
  ] as Event[])
    rejects(start, event, "Reap inventory is required");
  const state = planned();
  rejects(state, { type: "inventory", inventory: [] }, "Unexpected reap inventory");
  const blocked = advance(state, { type: "blocked", record: record("x", "x"), reason: "why" });
  assert.equal(blocked.report.blocked[0].reason, "why");
  const removed = advance(state, { type: "removed", record: record("x", "x") });
  assert.deepEqual(removed.report.removed, ["/opaque/x"]);
});

test("audit inspection gating uses only observed directory and recorded identity", () => {
  const state = planned();
  for (const regularDirectory of [true, false])
    for (const recordedIdentity of [true, false]) {
      const event = { type: "audit-inspection", regularDirectory, recordedIdentity } as const;
      assert.equal(step(initial(makeRequest()), event).ok, false);
      const result = step(state, event);
      assert.equal(result.ok, true);
      if (result.ok) assert.equal(result.inspect, regularDirectory && recordedIdentity);
    }
});
test("reconciliation scopes observation before filesystem IO", () => {
  const own = record("worker-owner", "owned", "child", "/linked/worker");
  const root = record("root-owner", "root-task", "root-child", "/linked/root");
  const harness = record("unrelated", "harness", "child", "/linked/harness");
  const event = { type: "reconcile-scope", inventory: [own, root, harness] } as const;
  assert.equal(
    step(initial(makeRequest()), { ...event, inventory: [...event.inventory] }).ok,
    false,
  );
  const result = step(planned(), { ...event, inventory: [...event.inventory] });
  assert.equal(result.ok, true);
  if (result.ok) assert.deepEqual(result.scope, [own, root]);
  const borrowed = record("worker-owner", "borrowed", "borrowed-child", "/linked/shared", {
    borrowers: [{ ...rootIdentity, released: false }],
  });
  const state = planned(makeRequest(), [borrowed]);
  const retained = step(state, { type: "reconcile-scope", inventory: [borrowed, harness] });
  assert.equal(retained.ok, true);
  if (retained.ok) assert.deepEqual(retained.scope, []);
});
