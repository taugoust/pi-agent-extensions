import { registerHooks } from "node:module";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@earendil-works/pi-coding-agent")
      return {
        shortCircuit: true,
        url: "data:text/javascript,export const getAgentDir=()=>process.env.REGISTRY_TEST_ROOT",
      };
    if (context.parentURL?.endsWith("/shared/subagent-worktrees.ts")) {
      if (specifier.includes("/git.ts"))
        return {
          shortCircuit: true,
          url:
            "data:text/javascript,export const addWorktree=0,currentWorktreePath=0," +
            "defaultWorktreePath=0,listWorktrees=0,pathEntryExists=0,resolveCommit=0," +
            "unresolvableSymlinkAncestor=0,validateBranch=0",
        };
      if (specifier.includes("settings"))
        return {
          shortCircuit: true,
          url: "data:text/javascript,export function loadWorktreeSettings(){}",
        };
    }
    return next(specifier, context);
  },
});
const worktrees = await import("./subagent-worktrees.ts");
async function fixture(action) {
  const root = await fs.mkdtemp(join(tmpdir(), "worktree-registry-"));
  process.env.REGISTRY_TEST_ROOT = root;
  try {
    await action(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    delete process.env.REGISTRY_TEST_ROOT;
  }
}
function record(root, n = 1) {
  return {
    version: 1,
    ownerSessionId: "parent",
    taskId: `subagent-task-${n.toString(16).padStart(24, "0")}`,
    childId: `subagent-child-${n.toString(16).padStart(24, "0")}`,
    title: "fixture",
    repo: root,
    commonDir: join(root, ".git"),
    path: join(root, `tree-${n}`),
    cwd: join(root, `tree-${n}`),
    branch: `fixture-${n}`,
    baseCommit: "a".repeat(40),
    includedChanges: false,
    createdAt: new Date().toISOString(),
    released: true,
    state: "ready",
    reap: {
      version: 1,
      phase: "cleaned",
      requestedAt: new Date().toISOString(),
      branchOid: "a".repeat(40),
    },
  };
}
test("forgetting requires a missing checkout and no unreaped references", async () => {
  await fixture(async (root) => {
    const row = record(root);
    await worktrees.saveOwnedWorktree(row);
    await worktrees.pruneOwnedWorktrees(async () => false);
    assert.equal((await worktrees.ownedWorktrees()).length, 1);
    await fs.mkdir(row.path);
    await worktrees.pruneOwnedWorktrees(async () => true);
    assert.equal((await worktrees.ownedWorktrees()).length, 1);
    await fs.rmdir(row.path);
    await worktrees.pruneOwnedWorktrees(async () => true);
    assert.equal((await worktrees.ownedWorktrees()).length, 0);
  });
});
test("released borrowers and completed cleanup remain required", async () => {
  await fixture(async (root) => {
    for (const patch of [
      { released: false },
      { retain: true },
      { state: "preparing" },
      { error: "retain evidence" },
      {
        borrowers: [
          {
            ownerSessionId: "borrower",
            taskId: record(root).taskId,
            childId: record(root).childId,
            released: false,
          },
        ],
      },
      {
        completion: {
          version: 1,
          ownerSessionId: "parent",
          taskId: record(root).taskId,
          decidedBySessionId: "parent",
          reason: "done",
          completedAt: new Date().toISOString(),
          branchOid: "a".repeat(40),
          phase: "marked",
        },
      },
    ]) {
      await worktrees.saveOwnedWorktree({ ...record(root), ...patch });
      await worktrees.pruneOwnedWorktrees(async () => true);
      assert.equal((await worktrees.ownedWorktrees()).length, 1);
    }
  });
});
test("a registry above the old limit stays readable and shrinks in one sweep", async () => {
  await fixture(async (root) => {
    for (let n = 1; n <= 1001; n++) await worktrees.saveOwnedWorktree(record(root, n));
    assert.equal((await worktrees.ownedWorktrees()).length, 1001);
    await worktrees.pruneOwnedWorktrees(async (row) => row.taskId !== record(root).taskId);
    assert.equal((await worktrees.ownedWorktrees()).length, 1);
  });
});
