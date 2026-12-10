import test from "node:test";
import assert from "node:assert/strict";
import { decideMergedWorktreeReap } from "./merged-worktree-reap.ts";
import type { OwnedWorktree } from "./subagent-worktrees.ts";
import type { CompletionInspection } from "./worktree-completion.ts";

const record: OwnedWorktree = {
  version: 1,
  ownerSessionId: "owner",
  taskId: "task",
  childId: "child",
  title: "fixture",
  repo: "/repo",
  commonDir: "/repo/.git",
  path: "/repo-worker",
  cwd: "/repo-worker",
  branch: "worker/topic",
  baseCommit: "a".repeat(40),
  includedChanges: false,
  createdAt: new Date(0).toISOString(),
  released: true,
  state: "ready",
};
const inspection: CompletionInspection = {
  owned: true,
  released: true,
  retained: false,
  active: false,
  remainingFiles: false,
  identityChanged: false,
  worktreeExists: true,
  registeredWorktree: true,
  branchOid: "b".repeat(40),
  branchIdentity: "c".repeat(64),
};
function host(
  facts: Partial<CompletionInspection> = {},
  baseMerged = true,
  prContainsBranch = true,
) {
  const calls: string[] = [];
  return {
    calls,
    inspectForReap: async () => {
      calls.push("inspect");
      return { ...inspection, ...facts };
    },
    commitMergedForReap: async (_owner: string, _task: string, _oid: string, head?: string) => {
      calls.push(head ? `pr:${head}` : "merged");
      return head ? prContainsBranch : baseMerged;
    },
  };
}

test("host observations feed reducer and select clean merged cleanup", async () => {
  const h = host();
  const result = await decideMergedWorktreeReap(h, record);
  assert.equal(result.decision, "remove");
  assert.deepEqual(h.calls, ["inspect", "merged"]);
});

test("dirty host observations refuse cleanup and retain changed-file names", async () => {
  const h = host({ remainingFiles: true, remainingPaths: ["partial.ts"] });
  const result = await decideMergedWorktreeReap(h, record);
  assert.equal(result.decision, "refuse");
  assert.match(result.reason!, /partial\.ts/);
});

test("unmerged clean branch is retained", async () => {
  const result = await decideMergedWorktreeReap(host({}, false), record);
  assert.equal(result.decision, "retain");
});

test("exact recorded PR task and branch head ancestry authorizes cleanup", async () => {
  const completed = {
    ...record,
    completion: {
      version: 1 as const,
      taskId: record.taskId,
      ownerSessionId: record.ownerSessionId,
      decidedBySessionId: "actor",
      reason: "PR merged",
      completedAt: new Date(0).toISOString(),
      branchOid: "b".repeat(40),
      branchName: record.branch,
      phase: "removal-pending" as const,
      mergedPr: {
        goalId: "goal",
        ref: "example.invalid/org/repo#1",
        repository: "example.invalid/org/repo",
        branch: record.branch,
        head: "c".repeat(40),
      },
    },
  };
  const result = await decideMergedWorktreeReap(host({}, false, true), completed);
  assert.equal(result.decision, "remove");
  const wrongTask = {
    ...completed,
    completion: {
      ...completed.completion,
      taskId: "different-task",
    },
  };
  assert.equal(
    (await decideMergedWorktreeReap(host({}, false, true), wrongTask)).decision,
    "retain",
  );
});

test("forced cleanup selects audited retention without inspecting or mutating", async () => {
  const h = host({ remainingFiles: true });
  const result = await decideMergedWorktreeReap(h, record, true);
  assert.equal(result.decision, "audit");
  assert.deepEqual(h.calls, []);
});

test("active/shared/identity-uncertain worktrees are refused", async () => {
  for (const facts of [
    { active: true },
    { activityUnavailable: "activity unknown" },
    { identityChanged: true },
  ]) {
    assert.equal((await decideMergedWorktreeReap(host(facts), record)).decision, "refuse");
  }
  const shared = {
    ...record,
    borrowers: [{ ownerSessionId: "other", taskId: "borrower", childId: "child", released: false }],
  };
  assert.equal((await decideMergedWorktreeReap(host(), shared)).decision, "refuse");
});
