import { registerHooks } from "node:module";
import { createHash } from "node:crypto";
import { constants, promises as fs } from "node:fs";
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
const { initializeWorktreePathMembership } = await import("./worktree-ownership-store.ts");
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
test("task and cross-owner path reads stay fresh and skip unrelated records", async (t) => {
  await fixture(async (root) => {
    const directory = join(root, "state", "subagent-worktrees-v1");
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const target = record(root);
    // Retained records require the explicit quiescent upgrade-floor transition.
    const key = createHash("sha256").update(`parent\0${target.taskId}`).digest("hex");
    await fs.writeFile(join(directory, `${key}.json`), JSON.stringify(target), { mode: 0o600 });
    await assert.rejects(worktrees.ownedWorktreesAtPath(target.path));
    await initializeWorktreePathMembership(root);
    assert.deepEqual(await worktrees.ownedWorktreesAtPath(target.path), [target]);
    for (let n = 2; n <= 784; n++) await worktrees.saveOwnedWorktree(record(root, n));
    const foreign = { ...record(root, 785), path: target.path, ownerSessionId: "foreign" };
    await worktrees.saveOwnedWorktree(foreign);
    await fs.mkdir(target.path);
    const alias = join(root, "alias");
    await fs.symlink(target.path, alias);
    assert.equal((await worktrees.ownedWorktreesAtPath(alias)).length, 2);
    await fs.unlink(alias);
    await fs.rmdir(target.path);
    const unpublished = record(root, 786),
      rename = fs.rename;
    try {
      fs.rename = async () => {
        throw new Error("fixture publication interrupted");
      };
      await assert.rejects(worktrees.saveOwnedWorktree(unpublished));
    } finally {
      fs.rename = rename;
    }
    assert.deepEqual(await worktrees.ownedWorktreesAtPath(unpublished.path), []);
    const open = fs.open,
      readdir = fs.readdir;
    let reads = 0,
      scans = 0;
    fs.open = (...args) => {
      if (args[1] === (constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)) reads++;
      return open(...args);
    };
    fs.readdir = (...args) => {
      scans++;
      return readdir(...args);
    };
    try {
      assert.equal((await worktrees.ownedWorktrees()).length, 785);
      assert.equal(reads, 785);
      assert.equal(scans, 1);
      reads = scans = 0;
      for (let pass = 0; pass < 60; pass++) {
        assert.deepEqual(await worktrees.ownedWorktree("parent", target.taskId), target);
        assert.deepEqual(
          (await worktrees.ownedWorktreesAtPath(target.path)).sort((a, b) =>
            a.ownerSessionId.localeCompare(b.ownerSessionId),
          ),
          [foreign, target],
        );
      }
      t.diagnostic(`60 passes, 785 records. Task + path reads = ${reads}, path scans = ${scans}`);
      assert.equal(reads, 180);
      assert.equal(scans, 60);
      const changed = { ...record(root), released: false };
      await worktrees.saveOwnedWorktree(changed);
      assert.deepEqual(await worktrees.ownedWorktree("parent", changed.taskId), changed);
      assert.equal(await worktrees.ownedWorktree("missing-owner", changed.taskId), undefined);
      assert.equal(
        (await worktrees.ownedWorktreesAtPath(target.path)).some((r) => !r.released),
        true,
      );
      const rm = fs.rm;
      try {
        fs.rm = async () => {
          throw new Error("fixture removal interrupted");
        };
        await assert.rejects(worktrees.pruneOwnedWorktrees(async () => true, "foreign"));
      } finally {
        fs.rm = rm;
      }
      assert.deepEqual(await worktrees.ownedWorktreesAtPath(target.path), [changed]);
    } finally {
      fs.open = open;
      fs.readdir = readdir;
    }
  });
});
test("single-record lookups keep inventory validation and reject mismatched keys", async () => {
  await fixture(async (root) => {
    const row = record(root);
    await worktrees.saveOwnedWorktree(row);
    const directory = join(root, "state", "subagent-worktrees-v1");
    const file = join(
      directory,
      (await fs.readdir(directory)).find((name) => name.endsWith(".json")),
    );
    for (const patch of [
      { ownerSessionId: "another-owner" },
      { retain: "yes" },
      { physicalIdentity: { dev: "1" } },
      { borrowers: [{ released: false }] },
      { reap: { ...row.reap, phase: "invalid" } },
    ]) {
      await fs.writeFile(file, JSON.stringify({ ...row, ...patch }));
      await assert.rejects(worktrees.ownedWorktree(row.ownerSessionId, row.taskId));
      await assert.rejects(worktrees.ownedWorktrees());
    }
    await fs.writeFile(file, JSON.stringify(row));
    await fs.chmod(file, 0o644);
    await assert.rejects(worktrees.ownedWorktree(row.ownerSessionId, row.taskId));
    await fs.chmod(file, 0o600);
    await fs.rename(file, `${file}.original`);
    await fs.symlink(`${file}.original`, file);
    await assert.rejects(worktrees.ownedWorktree(row.ownerSessionId, row.taskId));
    await fs.unlink(file);
    assert.equal(await worktrees.ownedWorktree(row.ownerSessionId, row.taskId), undefined);
    const aborted = AbortSignal.abort();
    await assert.rejects(worktrees.ownedWorktree(row.ownerSessionId, row.taskId, aborted));
  });
});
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
test("pending branch cleanup survives until the user deletes its unmerged branch", async () => {
  await fixture(async (root) => {
    await worktrees.worktreeGit(["init", "-b", "main"], root);
    await worktrees.worktreeGit(["config", "user.name", "Fixture"], root);
    await worktrees.worktreeGit(["config", "user.email", "fixture@example.invalid"], root);
    await worktrees.worktreeGit(["commit", "--allow-empty", "-m", "base"], root);
    const row = record(root);
    await worktrees.worktreeGit(["checkout", "-b", row.branch], root);
    await worktrees.worktreeGit(["commit", "--allow-empty", "-m", "unmerged"], root);
    const tip = (await worktrees.worktreeGit(["rev-parse", "HEAD"], root)).trim();
    await worktrees.worktreeGit(["checkout", "main"], root);
    await assert.rejects(worktrees.worktreeGit(["merge-base", "--is-ancestor", tip, "main"], root));
    row.completion = {
      version: 1,
      ownerSessionId: row.ownerSessionId,
      taskId: row.taskId,
      decidedBySessionId: row.ownerSessionId,
      reason: "Merged earlier work",
      completedAt: new Date().toISOString(),
      branchOid: tip,
      phase: "worktree-removed",
    };
    await worktrees.saveOwnedWorktree(row);
    await worktrees.pruneOwnedWorktrees(async () => true);
    assert.equal((await worktrees.ownedWorktrees()).length, 1);
    await worktrees.worktreeGit(["branch", "-D", row.branch], root);
    await worktrees.pruneOwnedWorktrees(async () => true);
    assert.equal((await worktrees.ownedWorktrees()).length, 0);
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
