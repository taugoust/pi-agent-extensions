import test from "node:test";
import assert from "node:assert/strict";
import { initial, step, type Event, type State } from "./merged-worktree-reap-machine.ts";

function transition(state: State, event: Event): State {
  const result = step(state, event);
  assert.equal(result.ok, true);
  if (!result.ok) throw new Error(result.error);
  return result.state;
}
const observed = (patch: Partial<Extract<Event, { type: "observed" }>> = {}) => ({
  type: "observed" as const,
  force: false,
  owned: true,
  active: false,
  subject: {
    ownerSessionId: "owner",
    taskId: "task",
    childId: "child",
    branch: "worker/topic",
  },
  branchOid: "b".repeat(40),
  branchIdentity: "c".repeat(64),
  borrowers: [],
  identityChanged: false,
  dirty: false,
  worktreeExists: true,
  worktreeRegistered: true,
  completionRemovalVerified: false,
  genericAbsenceReconciled: false,
  baseMerged: true,
  ...patch,
});
function decide(event: Extract<Event, { type: "observed" }>) {
  const state = transition(initial(), { type: "start", force: event.force });
  return transition(state, event);
}

test("clean merged worktree is selected for guarded cleanup", () => {
  const policy = transition(initial(), {
    type: "start",
    force: false,
    applyMergedRoot: true,
  });
  assert.equal(policy.policyTarget, "default-root");
  assert.equal(transition(policy, observed()).decision, "remove");
});

test("forced audits preserve the root cleanup policy target", () => {
  const policy = transition(initial(), {
    type: "start",
    force: true,
    applyMergedRoot: true,
  });
  assert.equal(policy.policyTarget, "default-root");
  assert.equal(policy.decision, "audit");
});

test("dirty worktree refuses and reports changed paths", () => {
  const state = decide(observed({ dirty: true, dirtyPaths: ["z.txt", "a.txt"] }));
  assert.equal(state.decision, "refuse");
});

test("forced reap selects audit and never removal even with dirty evidence", () => {
  const state = decide(
    observed({ force: true, dirty: true, dirtyPaths: ["partial.txt"], baseMerged: true }),
  );
  assert.equal(state.decision, "audit");
});

test("retry after fully recorded worktree and branch removal completes idempotently", () => {
  const state = decide(
    observed({
      worktreeExists: false,
      worktreeRegistered: false,
      branchOid: undefined,
      reapMarker: {
        phase: "cleaned",
        branchOid: "a".repeat(40),
        branchIdentity: "b".repeat(64),
      },
    }),
  );
  assert.equal(state.decision, "done");
});

test("branch-only retry requires exact durable removal evidence and absent registration", () => {
  const retry = decide(
    observed({
      worktreeExists: false,
      worktreeRegistered: false,
      reapMarker: {
        phase: "cleaned",
        branchOid: "b".repeat(40),
        branchIdentity: "c".repeat(64),
      },
    }),
  );
  assert.equal(retry.decision, "retry-branch");
  assert.equal(
    decide(
      observed({
        worktreeExists: false,
        worktreeRegistered: false,
        reapMarker: {
          phase: "cleaned",
          branchOid: "a".repeat(40),
          branchIdentity: "c".repeat(64),
        },
      }),
    ).decision,
    "refuse",
  );
  assert.equal(
    decide(
      observed({
        worktreeExists: false,
        worktreeRegistered: true,
        reapMarker: {
          phase: "cleaned",
          branchOid: "b".repeat(40),
          branchIdentity: "c".repeat(64),
        },
      }),
    ).decision,
    "refuse",
  );
});

test("generic reducer reconciles an absent root and preserves an unmerged branch", () => {
  const state = decide(
    observed({
      worktreeExists: false,
      worktreeRegistered: false,
      genericAbsenceReconciled: true,
      baseMerged: false,
    }),
  );
  assert.equal(state.decision, "reconcile-root");
  assert.equal(state.deleteBranchAfterReconcile, false);
});

test("generic reducer can reconcile an authenticated fully absent root without mutation", () => {
  const state = decide(
    observed({
      worktreeExists: false,
      worktreeRegistered: false,
      branchOid: undefined,
      genericAbsenceReconciled: true,
    }),
  );
  assert.equal(state.decision, "done");
  assert.equal(
    decide(
      observed({
        worktreeExists: false,
        worktreeRegistered: false,
        branchOid: undefined,
      }),
    ).decision,
    "refuse",
  );
});

test("missing path without cleanup provenance or registration proof is refused", () => {
  assert.equal(
    decide(observed({ worktreeExists: false, worktreeRegistered: false, branchOid: undefined }))
      .decision,
    "refuse",
  );
  assert.equal(
    decide(
      observed({
        worktreeExists: false,
        worktreeRegistered: undefined,
        branchOid: undefined,
        completionRemovalVerified: true,
      }),
    ).decision,
    "refuse",
  );
});

test("exact recorded merged PR head can authorize a non-ancestor base tip", () => {
  const state = decide(
    observed({
      baseMerged: false,
      branchOid: "d".repeat(40),
      prAncestry: {
        ancestorOid: "d".repeat(40),
        headOid: "d".repeat(40),
        ancestor: true,
      },
      recordedPr: {
        ownerSessionId: "owner",
        taskId: "task",
        branch: "worker/topic",
        head: "d".repeat(40),
        phase: "removal-pending",
      },
    }),
  );
  assert.equal(state.decision, "remove");
  const mismatches = [
    {
      ownerSessionId: "owner",
      taskId: "other-task",
      branch: "worker/topic",
      head: "d".repeat(40),
      phase: "removal-pending",
    },
    {
      ownerSessionId: "owner",
      taskId: "task",
      branch: "other/topic",
      head: "d".repeat(40),
      phase: "removal-pending",
    },
  ];
  for (const recordedPr of mismatches)
    assert.equal(
      decide(
        observed({
          baseMerged: false,
          branchOid: "d".repeat(40),
          prAncestry: {
            ancestorOid: "d".repeat(40),
            headOid: "d".repeat(40),
            ancestor: true,
          },
          recordedPr,
        }),
      ).decision,
      "retain",
    );
  const mismatchedHead = decide(
    observed({
      baseMerged: false,
      branchOid: "d".repeat(40),
      prAncestry: {
        ancestorOid: "d".repeat(40),
        headOid: "e".repeat(40),
        ancestor: true,
      },
      recordedPr: {
        ownerSessionId: "owner",
        taskId: "task",
        branch: "worker/topic",
        head: "d".repeat(40),
        phase: "removal-pending",
      },
    }),
  );
  assert.equal(mismatchedHead.decision, "retain");
});

test("clean unmerged worktree is retained and report transition is explicit", () => {
  const state = decide(observed({ baseMerged: false }));
  assert.equal(state.decision, "retain");
  assert.equal(transition(state, { type: "retained-reported" }).decision, "retained-reported");
});

test("a clean pushed but unmerged worktree is removed and its local branch kept", () => {
  const state = decide(observed({ baseMerged: false, branchPushed: true }));
  assert.equal(state.decision, "remove");
  assert.equal(state.deleteBranchAfterReconcile, false);
  assert.equal(transition(state, { type: "retained-reported" }).decision, "retained-reported");
});

test("a switched checkout with unsaved work refuses with its own reason", () => {
  const reason = "The worktree has branch other checked out, and its commit is not pushed";
  const state = decide(observed({ identityChanged: true, checkoutUnsaved: reason }));
  assert.equal(state.decision, "refuse");
  assert.equal(state.reason, reason);
});

test("missing authenticated root record refuses cleanup", () => {
  const started = transition(initial(), {
    type: "start",
    force: false,
    applyMergedRoot: true,
  });
  const state = transition(started, { type: "missing-root-record" });
  assert.equal(state.decision, "refuse");
});

test("ownership, activity, shared use, and identity guards refuse cleanup", () => {
  for (const patch of [
    { owned: false },
    { active: true },
    { activityUnavailable: "activity unknown" },
    {
      borrowers: [
        {
          ownerSessionId: "another-owner",
          taskId: "another-task",
          childId: "another-child",
          released: false,
        },
      ],
    },
    { identityChanged: true },
  ])
    assert.equal(decide(observed(patch)).decision, "refuse");
});

test("worktree removal requires a matching immutable branch identity before deletion", () => {
  const selected = decide(observed());
  const checking = transition(selected, { type: "worktree-removed" });
  const deletion = transition(checking, {
    type: "branch-observed",
    owned: true,
    active: false,
    identityChanged: false,
    worktreeExists: false,
    worktreeRegistered: false,
    branchOid: "a".repeat(40),
    expectedOid: "a".repeat(40),
    branchIdentity: "b".repeat(64),
    expectedIdentity: "b".repeat(64),
    subject: { ownerSessionId: "owner", taskId: "task", branch: "worker/topic" },
    baseMerged: true,
  });
  assert.equal(deletion.decision, "delete-branch");
  assert.equal(transition(deletion, { type: "branch-deleted" }).decision, "done");
});

test("branch cleanup refuses when the branch changes or checkout remains", () => {
  const checking = transition(decide(observed()), { type: "worktree-removed" });
  const event = {
    type: "branch-observed" as const,
    owned: true,
    active: false,
    identityChanged: false,
    worktreeExists: false,
    worktreeRegistered: false,
    branchOid: "a".repeat(40),
    expectedOid: "a".repeat(40),
    branchIdentity: "b".repeat(64),
    expectedIdentity: "b".repeat(64),
    subject: { ownerSessionId: "owner", taskId: "task", branch: "worker/topic" },
    baseMerged: true,
  };
  assert.equal(transition(checking, { ...event, branchOid: "c".repeat(40) }).decision, "refuse");
  assert.equal(transition(checking, { ...event, worktreeExists: true }).decision, "refuse");
  const noLongerMerged = transition(checking, { ...event, baseMerged: false });
  assert.equal(noLongerMerged.decision, "refuse");
});

test("invalid event ordering is rejected", () => {
  assert.equal(step(initial(), observed()).ok, false);
  const terminal = decide(observed());
  assert.equal(step(terminal, observed()).ok, false);
});
