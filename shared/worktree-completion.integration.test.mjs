import { registerHooks } from "node:module";
import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
registerHooks({
  load(url, context, next) {
    if (url.endsWith(".json"))
      return {
        shortCircuit: true,
        format: "module",
        source: `export default ${readFileSync(new URL(url), "utf8")}`,
      };
    return next(url, context);
  },
  resolve(specifier, context, next) {
    if (specifier === "@earendil-works/pi-coding-agent")
      return {
        shortCircuit: true,
        url: `data:text/javascript,${encodeURIComponent(
          "export const getAgentDir=()" +
            "=>process.env.PI_WORKTREE_FIXTURE_AGENT_DIR; export const SessionManager={}",
        )}`,
      };
    if (specifier.endsWith(".js") && specifier.startsWith(".")) {
      try {
        return next(specifier.replace(/\.js$/, ".ts"), context);
      } catch {}
    }
    if (specifier.endsWith(".json"))
      return next(specifier, { ...context, importAttributes: { type: "json" } });
    return next(specifier, context);
  },
});
const {
  saveOwnedWorktree,
  ownedWorktrees,
  worktreeGit: git,
  serialized,
  provisionWorktrees,
  releaseWorktree,
} = await import("./subagent-worktrees.ts");
const { ownedWorktreeCompletionHost, worktreeHasActiveUsers, currentOwnerWorktreeSafety } =
  await import("./worktree-completion-host.ts");
const {
  markWorktreeComplete: mark,
  cleanupCompletedWorktree: cleanup,
  requestMergedPrCleanup,
} = await import("./worktree-completion.ts");
const { registerWorktreeCommand, removeFlow } = await import("../workflows/worktree/command.ts");
const { listWorktrees, removeWorktree, worktreeInventory } =
  await import("../workflows/worktree/git.ts");
// Restrict process inventory to processes created by these fixtures. No live session is
// inspected/deleted.
const fixturePids = new Set([String(process.pid)]),
  realReaddir = fs.readdir.bind(fs);
fs.readdir = async (path, ...args) =>
  path === "/proc" ? [...fixturePids] : realReaddir(path, ...args);
const task = "subagent-task-" + "a".repeat(24),
  owner = "fixture-owner";
async function withRefFsType(refPath, type, action) {
  const statfs = fs.statfs;
  fs.statfs = async (path, ...args) => {
    const result = await statfs(path, ...args);
    return String(path) === refPath ? { ...result, type } : result;
  };
  try {
    return await action();
  } finally {
    fs.statfs = statfs;
  }
}
async function withBranchRefDev(refPath, dev, action) {
  const lstat = fs.lstat;
  fs.lstat = async (path, ...args) => {
    const stat = await lstat(path, ...args);
    return String(path) === refPath ? Object.assign(Object.create(stat), { dev }) : stat;
  };
  try {
    return await action();
  } finally {
    fs.lstat = lstat;
  }
}
async function withNfsStatfs(root, action) {
  const statfs = fs.statfs;
  fs.statfs = async (path, ...args) => {
    const result = await statfs(path, ...args);
    return String(path).startsWith(`${root}/`) ? { ...result, type: 0x6969 } : result;
  };
  try {
    return await action();
  } finally {
    fs.statfs = statfs;
  }
}
async function withFakeProcReads(reads, action) {
  const processes = reads.processes ?? [{ pid: String(process.pid), ...reads }],
    processAt = (path) =>
      processes.find(
        (entry) => path === `/proc/${entry.pid}` || path.startsWith(`/proc/${entry.pid}/`),
      ),
    descriptors = (entry) =>
      entry.descriptors ?? [
        { fd: "0", target: entry.fd ?? "/outside/fd", error: entry.fdReadlinkError },
      ],
    stat = fs.stat,
    readdir = fs.readdir,
    readlink = fs.readlink;
  fs.stat = async (path, ...args) => {
    const entry = processAt(path);
    if (entry && path === `/proc/${entry.pid}`) return { uid: process.getuid() };
    return stat(path, ...args);
  };
  fs.readdir = async (path, ...args) => {
    if (path === "/proc") return processes.map((entry) => String(entry.pid));
    const entry = processAt(path);
    if (entry && path === `/proc/${entry.pid}/fd`) {
      if (entry.fdListingError) throw entry.fdListingError;
      return descriptors(entry).map((descriptor) => descriptor.fd);
    }
    return readdir(path, ...args);
  };
  fs.readlink = async (path, ...args) => {
    const entry = processAt(path);
    if (entry && path === `/proc/${entry.pid}/cwd`) {
      if (entry.cwdError) throw entry.cwdError;
      return entry.cwd ?? "/outside/cwd";
    }
    const match = path.match(/^\/proc\/(\d+)\/fd\/(.+)$/);
    const descriptorEntry = match ? processAt(`/proc/${match[1]}`) : undefined;
    const descriptor = descriptorEntry
      ? descriptors(descriptorEntry).find((item) => item.fd === match[2])
      : undefined;
    if (descriptor) {
      if (descriptor.error) throw descriptor.error;
      return descriptor.target ?? "/outside/fd";
    }
    return readlink(path, ...args);
  };
  try {
    return await action();
  } finally {
    fs.stat = stat;
    fs.readdir = readdir;
    fs.readlink = readlink;
  }
}
async function addUninitializedSubmodule(path, directory = "submodule") {
  await fs.writeFile(
    join(path, ".gitmodules"),
    `[submodule "fixture"]\n\tpath = ${directory}\n\turl = ../submodule.git\n`,
  );
  await git(["add", ".gitmodules"], path);
  const oid = (await git(["rev-parse", "HEAD"], path)).trim();
  await git(["update-index", "--add", "--cacheinfo", `160000,${oid},${directory}`], path);
  await git(["commit", "-m", "Add uninitialized submodule"], path);
  await fs.mkdir(join(path, directory));
}
async function fixture(action, branch = "pi/fixture") {
  const root = await fs.mkdtemp(join(tmpdir(), "pi-completion-fixture-"));
  process.env.PI_WORKTREE_FIXTURE_AGENT_DIR = join(root, "agent");
  try {
    const repo = join(root, "repo"),
      path = join(root, "worker");
    await fs.mkdir(repo);
    await git(["init", "-b", "main"], repo);
    await git(["config", "user.email", "fixture@example.invalid"], repo);
    await git(["config", "user.name", "Fixture"], repo);
    await fs.writeFile(join(repo, "tracked"), "fixture\n");
    await fs.writeFile(join(repo, ".gitignore"), "ignored\nissues/plans/\n");
    await git(["add", "."], repo);
    await git(["commit", "-m", "fixture"], repo);
    await git(["worktree", "add", "-b", branch, path], repo);
    const commonDir = (
      await git(["rev-parse", "--path-format=absolute", "--git-common-dir"], repo)
    ).trim();
    const admin = (await git(["rev-parse", "--path-format=absolute", "--git-dir"], path)).trim(),
      realAdmin = await fs.realpath(admin),
      stat = await fs.stat(realAdmin),
      adminFs = await fs.statfs(realAdmin),
      checkoutStat = await fs.stat(path),
      checkoutFs = await fs.statfs(path);
    const row = {
      version: 1,
      ownerSessionId: owner,
      taskId: task,
      childId: "subagent-child-" + "b".repeat(24),
      title: "fixture",
      repo,
      commonDir,
      path,
      cwd: path,
      branch,
      baseCommit: (await git(["rev-parse", "HEAD"], path)).trim(),
      includedChanges: false,
      createdAt: new Date().toISOString(),
      released: true,
      state: "ready",
      physicalIdentity: {
        dev: String(stat.dev),
        ino: String(stat.ino),
        birthtimeMs: String(stat.birthtimeMs),
        fsType: String(adminFs.type),
        gitDir: realAdmin,
      },
      checkoutIdentity: {
        dev: String(checkoutStat.dev),
        ino: String(checkoutStat.ino),
        birthtimeMs: String(checkoutStat.birthtimeMs),
        fsType: String(checkoutFs.type),
      },
    };
    await saveOwnedWorktree(row);
    const ctx = {
      cwd: repo,
      sessionManager: { getSessionId: () => owner },
      isIdle: () => true,
      hasPendingMessages: () => false,
    };
    const host = ownedWorktreeCompletionHost(ctx, async () => ({ active: false, retained: false }));
    await action({ root, repo, path, commonDir, row, ctx, host });
  } finally {
    delete process.env.PI_WORKTREE_FIXTURE_AGENT_DIR;
    await fs.rm(root, { recursive: true, force: true });
  }
}
test(
  "real Git lifecycle removes legacy pi fixture checkout and completed branch; durable marker " +
    "survives",
  () =>
    fixture(async (f) => {
      await mark(f.host, task, "Owner reviewed fixture output");
      assert.equal((await cleanup(f.host, task)).phase, "cleaned");
      await assert.rejects(fs.stat(f.path), { code: "ENOENT" });
      assert.equal((await git(["branch", "--list", f.row.branch], f.repo)).trim(), "");
      assert.equal((await cleanup(f.host, task)).phase, "cleaned");
      assert.equal((await ownedWorktrees(owner))[0].completion.decidedBySessionId, owner);
      assert.ok(await fs.stat(f.repo));
    }),
);
test("guarded cleanup ignores a direct empty ignored directory", () =>
  fixture(async (f) => {
    await fs.mkdir(join(f.path, "ignored"));
    await mark(f.host, task, "Reviewed fixture with an empty ignored directory");
    assert.equal((await cleanup(f.host, task)).phase, "cleaned");
    await assert.rejects(fs.stat(f.path), { code: "ENOENT" });
  }));
test("guarded cleanup ignores nested empty ignored directories", () =>
  fixture(async (f) => {
    await fs.mkdir(join(f.path, "ignored", "nested"), { recursive: true });
    await fs.mkdir(join(f.path, "issues", "plans", "nested"), { recursive: true });
    await mark(f.host, task, "Reviewed fixture with empty ignored directories");
    assert.equal((await cleanup(f.host, task)).phase, "cleaned");
    await assert.rejects(fs.stat(f.path), { code: "ENOENT" });
  }));
test("#699 active worktree refusal skips expensive ignored subtree inspection", () =>
  fixture(async (f) => {
    await fs.mkdir(join(f.path, "ignored"));
    await fs.writeFile(join(f.path, ".gitignore"), "ignored/*\n");
    await git(["add", ".gitignore"], f.path);
    await git(["commit", "-m", "Ignore large output"], f.path);
    await Promise.all(
      Array.from({ length: 20_000 }, (_, index) =>
        fs.writeFile(join(f.path, "ignored", `payload-${index}`), "preserve\n"),
      ),
    );
    const ignoredStatus = await git(
      ["status", "--porcelain=v1", "--ignored=matching", "-z"],
      f.path,
    );
    assert.ok(ignoredStatus.includes("!! ignored/payload-0\0"));
    f.ctx.managedWorktreeActivity = async () => true;
    const readdir = fs.readdir;
    let inspectedIgnoredDirectory = false;
    fs.readdir = async (path, ...args) => {
      if (String(path) === join(f.path, "ignored")) inspectedIgnoredDirectory = true;
      return readdir(path, ...args);
    };
    try {
      const inspection = await f.host.inspectForReap(task);
      assert.equal(inspection.active, true);
      assert.equal(inspectedIgnoredDirectory, false);
    } finally {
      fs.readdir = readdir;
    }
  }));
test("guarded cleanup retains ignored files and symlinks", () =>
  fixture(async (f) => {
    await fs.mkdir(join(f.path, "issues", "plans"), { recursive: true });
    await fs.writeFile(join(f.path, "issues", "plans", "keep"), "preserve\n");
    await mark(f.host, task, "Reviewed fixture with ignored data");
    const result = await cleanup(f.host, task);
    assert.ok(result.blockedReason);
    assert.equal(await fs.readFile(join(f.path, "issues", "plans", "keep"), "utf8"), "preserve\n");
  }));
test("guarded cleanup retains a symlink inside an ignored directory", () =>
  fixture(async (f) => {
    await fs.mkdir(join(f.path, "issues", "plans"), { recursive: true });
    await fs.symlink("missing-target", join(f.path, "issues", "plans", "link"));
    await mark(f.host, task, "Reviewed fixture with ignored symlink");
    const result = await cleanup(f.host, task);
    assert.ok(result.blockedReason);
    assert.equal(await fs.readlink(join(f.path, "issues", "plans", "link")), "missing-target");
  }));
test("completion works with harness and worker in separate linked checkouts", () =>
  fixture(async (f) => {
    const harness = join(f.root, "harness");
    await git(["worktree", "add", "-b", "fixture-harness", harness], f.repo);
    f.ctx.cwd = harness;
    await mark(f.host, task, "Reviewed worker output from linked harness");
    const result = await cleanup(f.host, task);
    assert.equal(result.phase, "cleaned");
    await assert.rejects(fs.stat(f.path), { code: "ENOENT" });
    assert.ok(await fs.stat(harness));
    assert.equal((await git(["branch", "--show-current"], harness)).trim(), "fixture-harness");
    assert.equal((await git(["branch", "--list", f.row.branch], harness)).trim(), "");
  }));
test("busy owner outside the target does not block merged cleanup", () =>
  fixture(async (f) => {
    f.ctx.isIdle = () => false;
    f.ctx.hasPendingMessages = () => true;
    await mark(f.host, task, "PR merged");
    const result = await cleanup(f.host, task);
    assert.equal(result.phase, "cleaned");
  }));
test("busy owner working inside the target remains protected", () =>
  fixture(async (f) => {
    f.ctx.cwd = f.path;
    f.ctx.isIdle = () => false;
    f.ctx.hasPendingMessages = () => true;
    await mark(f.host, task, "PR merged");
    const result = await cleanup(f.host, task);
    assert.match(result.blockedReason, /using/);
    assert.ok(await fs.stat(f.path));
  }));
test("descriptive registered branch retains completion and cleanup identity checks", () =>
  fixture(async (f) => {
    await mark(f.host, task, "Owner reviewed descriptive fixture output");
    assert.equal((await cleanup(f.host, task)).phase, "cleaned");
    assert.equal((await git(["branch", "--list", f.row.branch], f.repo)).trim(), "");
  }, "feat/fixture-work"));
test("completion accepts NFS device changes for current and legacy identities", async () => {
  await fixture(async (f) =>
    withNfsStatfs(f.root, async () => {
      const [row] = await ownedWorktrees(owner);
      await saveOwnedWorktree({
        ...row,
        physicalIdentity: { ...row.physicalIdentity, dev: "999", fsType: "26985" },
        checkoutIdentity: { ...row.checkoutIdentity, dev: "998", fsType: "26985" },
      });
      await mark(f.host, task, "Reviewed NFS fixture");
      assert.equal((await cleanup(f.host, task)).phase, "cleaned");
    }),
  );
  await fixture(async (f) =>
    withNfsStatfs(f.root, async () => {
      const [row] = await ownedWorktrees(owner),
        { fsType: _fsType, gitDir: _gitDir, ...legacyIdentity } = row.physicalIdentity,
        { checkoutIdentity: _checkoutIdentity, ...legacyRow } = row;
      await saveOwnedWorktree({
        ...legacyRow,
        physicalIdentity: { ...legacyIdentity, dev: "999" },
      });
      await mark(f.host, task, "Reviewed legacy NFS fixture");
      assert.equal((await cleanup(f.host, task)).phase, "cleaned");
    }),
  );
});
test("new NFS completion markers survive ref device changes between hosts", () =>
  fixture(async (f) => {
    const refPath = join(f.commonDir, "refs", "heads", f.row.branch),
      [row] = await ownedWorktrees(owner);
    await saveOwnedWorktree({
      ...row,
      physicalIdentity: { ...row.physicalIdentity, dev: "999", fsType: "26985" },
      checkoutIdentity: { ...row.checkoutIdentity, dev: "998", fsType: "26985" },
    });
    let marker;
    await withNfsStatfs(f.root, () =>
      withBranchRefDev(refPath, 73, async () => {
        marker = await mark(f.host, task, "Reviewed on host A");
      }),
    );
    assert.equal(marker.branchFsType, "26985");
    assert.equal(marker.branchName, f.row.branch);
    await withNfsStatfs(f.root, () =>
      withBranchRefDev(refPath, 65, async () => {
        assert.equal((await cleanup(f.host, task)).phase, "cleaned");
      }),
    );
  }));
test("branch fingerprint uses loose ref filesystem type, not common-dir type", () =>
  fixture(async (f) => {
    const refPath = join(f.commonDir, "refs", "heads", f.row.branch),
      refFsType = (await fs.statfs(refPath)).type,
      [row] = await ownedWorktrees(owner);
    await saveOwnedWorktree({
      ...row,
      physicalIdentity: { ...row.physicalIdentity, dev: "999", fsType: "26985" },
      checkoutIdentity: { ...row.checkoutIdentity, dev: "998", fsType: "26985" },
    });
    let marker;
    await withNfsStatfs(f.root, () =>
      withRefFsType(refPath, refFsType, () =>
        withBranchRefDev(refPath, 73, async () => {
          marker = await mark(f.host, task, "Ref mounted separately");
        }),
      ),
    );
    assert.equal(marker.branchFsType, String(refFsType));
    assert.notEqual(marker.branchFsType, "26985");
    const result = await withNfsStatfs(f.root, () =>
      withRefFsType(refPath, refFsType, () =>
        withBranchRefDev(refPath, 65, () => cleanup(f.host, task)),
      ),
    );
    assert.equal(result.phase, "marked");
    assert.ok(result.blockedReason);
  }));
test("legacy NFS completion refuses a ref change it can't tell from history", async () => {
  await fixture(async (f) => {
    const refPath = join(f.commonDir, "refs", "heads", f.row.branch),
      [row] = await ownedWorktrees(owner),
      refStat = await fs.lstat(refPath);
    const marker = await mark(f.host, task, "Legacy completion");
    const { branchFsType: _fsType, branchName: _branchName, ...legacyMarker } = marker,
      { fsType: _identityFsType, gitDir: _gitDir, ...legacyIdentity } = row.physicalIdentity,
      { checkoutIdentity: _checkoutIdentity, ...legacyRow } = row;
    await saveOwnedWorktree({
      ...legacyRow,
      completion: legacyMarker,
      physicalIdentity: { ...legacyIdentity },
    });
    await withNfsStatfs(f.root, () =>
      withBranchRefDev(refPath, refStat.dev + 1, async () => {
        const result = await cleanup(f.host, task);
        assert.equal(result.phase, "marked");
        assert.ok(result.blockedReason);
        assert.ok(await fs.stat(f.path), "the worktree is kept");
      }),
    );
  });
  await fixture(async (f) => {
    const refPath = join(f.commonDir, "refs", "heads", f.row.branch),
      marker = await mark(f.host, task, "Legacy local completion"),
      { branchFsType: _fsType, branchName: _branchName, ...legacyMarker } = marker;
    const result = await withBranchRefDev(refPath, (await fs.lstat(refPath)).dev + 1, () =>
      cleanup(f.host, task),
    );
    assert.equal(result.phase, "marked");
    assert.ok(result.blockedReason);
    assert.equal(legacyMarker.branchFsType, undefined);
  });
});
test("legacy NFS completion refuses a changed OID or registered branch", async () => {
  await fixture(async (f) => {
    const [row] = await ownedWorktrees(owner),
      marker = await mark(f.host, task, "Legacy completion OID check"),
      { branchFsType: _fsType, branchName: _branchName, ...legacyMarker } = marker,
      { fsType: _identityFsType, gitDir: _gitDir, ...legacyIdentity } = row.physicalIdentity,
      { checkoutIdentity: _checkoutIdentity, ...legacyRow } = row;
    await saveOwnedWorktree({
      ...legacyRow,
      completion: legacyMarker,
      physicalIdentity: legacyIdentity,
    });
    await fs.writeFile(join(f.path, "tracked"), "advanced\n");
    await git(["add", "."], f.path);
    await git(["commit", "-m", "advanced"], f.path);
    const result = await withNfsStatfs(f.root, () =>
      withBranchRefDev(join(f.commonDir, "refs", "heads", f.row.branch), 65, () =>
        cleanup(f.host, task),
      ),
    );
    assert.equal(result.phase, "marked");
    assert.ok(result.blockedReason);
  });
  await fixture(async (f) => {
    const [row] = await ownedWorktrees(owner),
      marker = await mark(f.host, task, "Legacy completion branch check"),
      { branchFsType: _fsType, branchName: _branchName, ...legacyMarker } = marker,
      { fsType: _identityFsType, gitDir: _gitDir, ...legacyIdentity } = row.physicalIdentity,
      { checkoutIdentity: _checkoutIdentity, ...legacyRow } = row;
    await saveOwnedWorktree({
      ...legacyRow,
      branch: "other-branch",
      completion: legacyMarker,
      physicalIdentity: legacyIdentity,
    });
    const result = await withNfsStatfs(f.root, () =>
      withBranchRefDev(join(f.commonDir, "refs", "heads", f.row.branch), 65, () =>
        cleanup(f.host, task),
      ),
    );
    assert.equal(result.phase, "marked");
    assert.ok(result.blockedReason);
  });
});
test("NFS completion still refuses advance then reset of its branch", () =>
  fixture(async (f) => {
    const refPath = join(f.commonDir, "refs", "heads", f.row.branch),
      [row] = await ownedWorktrees(owner);
    await saveOwnedWorktree({
      ...row,
      physicalIdentity: { ...row.physicalIdentity, dev: "999", fsType: "26985" },
      checkoutIdentity: { ...row.checkoutIdentity, dev: "998", fsType: "26985" },
    });
    let marker;
    await withNfsStatfs(f.root, () =>
      withBranchRefDev(refPath, 73, async () => {
        marker = await mark(f.host, task, "Reviewed NFS history");
      }),
    );
    await fs.writeFile(join(f.path, "tracked"), "advanced\n");
    await git(["add", "."], f.path);
    await git(["commit", "-m", "advanced"], f.path);
    await git(["reset", "--hard", marker.branchOid], f.path);
    const result = await withNfsStatfs(f.root, () =>
      withBranchRefDev(refPath, 65, () => cleanup(f.host, task)),
    );
    assert.equal(result.phase, "marked");
    assert.ok(result.blockedReason);
  }));
test("worktree identity metadata rejects malformed optional fields", () =>
  fixture(async () => {
    const [row] = await ownedWorktrees(owner),
      completion = {
        version: 1,
        taskId: row.taskId,
        ownerSessionId: row.ownerSessionId,
        decidedBySessionId: owner,
        reason: "fixture review",
        completedAt: new Date().toISOString(),
        branchOid: "a".repeat(40),
        branchName: row.branch,
        branchFsType: "26985",
        phase: "marked",
      },
      reap = {
        version: 1,
        phase: "intent",
        requestedAt: new Date().toISOString(),
        branchOid: "a".repeat(40),
        branchName: row.branch,
        branchFsType: "26985",
      };
    await assert.rejects(
      saveOwnedWorktree({
        ...row,
        physicalIdentity: { ...row.physicalIdentity, gitDir: "relative" },
      }),
    );
    await assert.rejects(
      saveOwnedWorktree({
        ...row,
        checkoutIdentity: { ...row.checkoutIdentity, fsType: 26985 },
      }),
    );
    await assert.rejects(
      saveOwnedWorktree({ ...row, completion: { ...completion, branchName: 26985 } }),
    );
    await assert.rejects(saveOwnedWorktree({ ...row, reap: { ...reap, branchFsType: 26985 } }));
    const registry = join(
        process.env.PI_WORKTREE_FIXTURE_AGENT_DIR,
        "state",
        "subagent-worktrees-v1",
      ),
      [file] = (await fs.readdir(registry)).filter((name) => name.endsWith(".json")),
      filePath = join(registry, file);
    await fs.writeFile(
      filePath,
      JSON.stringify({
        ...row,
        checkoutIdentity: { ...row.checkoutIdentity, fsType: null },
      }),
    );
    await assert.rejects(ownedWorktrees(owner));
    await fs.writeFile(
      filePath,
      JSON.stringify({ ...row, completion: { ...completion, branchFsType: 26985 } }),
    );
    await assert.rejects(ownedWorktrees(owner));
    await fs.writeFile(filePath, JSON.stringify({ ...row, reap: { ...reap, branchName: 26985 } }));
    await assert.rejects(ownedWorktrees(owner));
  }));
test("completion refuses local device changes and replaced physical identities", () =>
  fixture(async (f) => {
    await mark(f.host, task, "Reviewed");
    const [row] = await ownedWorktrees(owner);
    for (const [field, value] of [
      ["dev", "999"],
      ["ino", "999"],
      ["birthtimeMs", "999"],
      ["gitDir", `${f.root}/different-admin`],
    ]) {
      await saveOwnedWorktree({
        ...row,
        physicalIdentity: { ...row.physicalIdentity, [field]: value },
      });
      const result = await cleanup(f.host, task);
      assert.equal(result.phase, "marked");
      assert.ok(result.blockedReason);
    }
    for (const field of ["ino", "birthtimeMs"]) {
      await saveOwnedWorktree({
        ...row,
        checkoutIdentity: { ...row.checkoutIdentity, [field]: "999" },
      });
      const result = await cleanup(f.host, task);
      assert.equal(result.phase, "marked");
      assert.ok(result.blockedReason);
    }
    const { fsType: _fsType, gitDir: _gitDir, ...legacyIdentity } = row.physicalIdentity,
      { checkoutIdentity: _checkoutIdentity, ...legacyRow } = row;
    await saveOwnedWorktree({
      ...legacyRow,
      physicalIdentity: { ...legacyIdentity, dev: "999" },
    });
    let result = await cleanup(f.host, task);
    assert.equal(result.phase, "marked");
    assert.ok(result.blockedReason);
    for (const field of ["ino", "birthtimeMs"]) {
      await saveOwnedWorktree({
        ...legacyRow,
        physicalIdentity: { ...legacyIdentity, [field]: "999" },
      });
      result = await cleanup(f.host, task);
      assert.equal(result.phase, "marked");
      assert.ok(result.blockedReason);
    }
  }));
test("completion refuses a replaced checkout that retains its old Git admin pointer", () =>
  fixture(async (f) => {
    await mark(f.host, task, "Reviewed");
    const old = `${f.path}-old`,
      gitFile = await fs.readFile(join(f.path, ".git"), "utf8"),
      tracked = await fs.readFile(join(f.path, "tracked"));
    await fs.rename(f.path, old);
    await fs.mkdir(f.path);
    await fs.writeFile(join(f.path, ".git"), gitFile);
    await fs.writeFile(join(f.path, "tracked"), tracked);
    assert.equal((await git(["rev-parse", "--git-common-dir"], f.path)).trim(), f.commonDir);
    const result = await cleanup(f.host, task);
    assert.equal(result.phase, "marked");
    assert.ok(result.blockedReason);
    assert.ok(await fs.stat(f.path));
  }));
test("untracked fixture artifact names and durably reports its blocking path", () =>
  fixture(async (f) => {
    await mark(f.host, task, "Reviewed");
    await fs.writeFile(join(f.path, "untracked"), "valuable");
    const result = await cleanup(f.host, task);
    assert.ok(result.blockedReason.includes("untracked"));
    const marker = (await ownedWorktrees(owner))[0].completion;
    await assert.rejects(
      f.host.removeForReap(task, marker.branchOid, false, owner, marker.branchIdentity),
      (error) => error.message.includes("untracked"),
    );
    assert.equal(marker.blockedReason, result.blockedReason);
    assert.equal((await ownedWorktrees(owner))[0].completion.blockedReason, result.blockedReason);
    assert.equal(await fs.readFile(join(f.path, "untracked"), "utf8"), "valuable");
  }));
test("marked completion cleans an externally removed path while preserving its branch", () =>
  fixture(async (f) => {
    await mark(f.host, task, "Reviewed");
    await git(["worktree", "remove", f.path], f.repo);
    assert.equal(await fs.readFile(join(f.repo, "tracked"), "utf8"), "fixture\n");
    assert.ok((await git(["branch", "--list", f.row.branch], f.repo)).trim());
    const result = await cleanup(f.host, task);
    assert.equal(result.phase, "cleaned");
    assert.equal((await git(["branch", "--list", f.row.branch], f.repo)).trim(), "");
  }));
test("marked completion reconciles an externally removed path and branch", () =>
  fixture(async (f) => {
    await mark(f.host, task, "Reviewed");
    await git(["worktree", "remove", f.path], f.repo);
    await git(["branch", "-d", f.row.branch], f.repo);
    assert.equal((await cleanup(f.host, task)).phase, "cleaned");
    assert.equal((await git(["branch", "--list", f.row.branch], f.repo)).trim(), "");
    assert.equal(await fs.readFile(join(f.repo, "tracked"), "utf8"), "fixture\n");
  }));
test("protected index state names its tracked blocking path", () =>
  fixture(async (f) => {
    await mark(f.host, task, "Reviewed");
    await git(["update-index", "--assume-unchanged", "tracked"], f.path);
    const result = await cleanup(f.host, task);
    assert.match(result.blockedReason, /tracked/);
    assert.equal((await ownedWorktrees(owner))[0].completion.blockedReason, result.blockedReason);
    assert.ok(await fs.stat(f.path));
  }));
test("blocking path diagnostics preserve full paths that fit the budget", () =>
  fixture(async (f) => {
    await mark(f.host, task, "Reviewed");
    const path = `${"longsegment".repeat(4)}/actual-blocker`;
    await fs.mkdir(join(f.path, path.slice(0, path.lastIndexOf("/"))));
    await fs.writeFile(join(f.path, path), "valuable");
    const reason = (await cleanup(f.host, task)).blockedReason;
    assert.ok(reason.includes(JSON.stringify(path)));
  }));
test("blocking path diagnostics are bounded and deterministic", () =>
  fixture(async (f) => {
    await mark(f.host, task, "Reviewed");
    for (let index = 0; index < 15; index++)
      await fs.writeFile(join(f.path, `artifact-${String(index).padStart(2, "0")}`), "valuable");
    const first = (await cleanup(f.host, task)).blockedReason;
    assert.match(first, /artifact-00/);
    assert.match(first, /artifact-09/);
    assert.doesNotMatch(first, /artifact-10/);
    assert.match(first, /Additional paths omitted/);
    const second = (await cleanup(f.host, task)).blockedReason;
    assert.equal(second, first);
    assert.ok(first.length < 2000);
  }));
for (const [kind, relative] of [
  ["direct file", "ignored/file"],
  ["nested file", "ignored/nested/file"],
])
  test(`ignored directory with a ${kind} blocks cleanup`, () =>
    fixture(async (f) => {
      await mark(f.host, task, "Reviewed");
      await fs.mkdir(join(f.path, relative.slice(0, relative.lastIndexOf("/"))), {
        recursive: true,
      });
      await fs.writeFile(join(f.path, relative), "user data");
      const result = await cleanup(f.host, task);
      assert.ok(result.blockedReason);
      assert.equal(await fs.readFile(join(f.path, relative), "utf8"), "user data");
      assert.ok(await fs.stat(f.path));
    }));
test("ignored file blocks cleanup and is preserved", () =>
  fixture(async (f) => {
    await mark(f.host, task, "Reviewed");
    await fs.writeFile(join(f.path, "ignored"), "user data");
    const result = await cleanup(f.host, task);
    assert.match(result.blockedReason, /ignored/);
    assert.equal(await fs.readFile(join(f.path, "ignored"), "utf8"), "user data");
    assert.ok(await fs.stat(f.path));
  }));
test("empty ignored directory can be removed", () =>
  fixture(async (f) => {
    await mark(f.host, task, "Reviewed");
    await fs.mkdir(join(f.path, "ignored"));
    assert.equal((await cleanup(f.host, task)).phase, "cleaned");
    await assert.rejects(fs.stat(f.path), { code: "ENOENT" });
  }));
test("ignored symlink blocks cleanup and is preserved", () =>
  fixture(async (f) => {
    await mark(f.host, task, "Reviewed");
    const target = join(f.root, "target");
    await fs.writeFile(target, "user data");
    await fs.symlink(target, join(f.path, "ignored"));
    const result = await cleanup(f.host, task);
    assert.match(result.blockedReason, /ignored/);
    assert.equal(await fs.readlink(join(f.path, "ignored")), target);
    assert.equal(await fs.readFile(target, "utf8"), "user data");
    assert.ok(await fs.stat(f.path));
  }));
for (const [kind, path] of [
  ["quote", 'quoted " name'],
  ["newline", "line\nbreak"],
  ["tab", "tab\tseparated"],
])
  test(`status diagnostics preserve a literal ${kind} path`, () =>
    fixture(async (f) => {
      await mark(f.host, task, "Reviewed");
      await fs.writeFile(join(f.path, path), "valuable");
      const inventory = await worktreeInventory(
        {
          exec: async (_command, args, options) => ({
            stdout: await git(args, options.cwd),
            stderr: "",
            code: 0,
          }),
        },
        f.path,
      );
      assert.ok(inventory.includes(`?? ${path}`));
      const reason = (await cleanup(f.host, task)).blockedReason;
      assert.ok(reason.includes(JSON.stringify(path)));
      assert.ok(await fs.stat(f.path));
    }));
test("status diagnostics preserve arrow and Unicode paths", () =>
  fixture(async (f) => {
    await mark(f.host, task, "Reviewed");
    const path = "café -> folder/actual blocker";
    await fs.mkdir(join(f.path, "café -> folder"));
    await fs.writeFile(join(f.path, path), "valuable");
    const reason = (await cleanup(f.host, task)).blockedReason;
    assert.ok(reason.includes(JSON.stringify(path)));
    assert.ok(await fs.stat(f.path));
  }));
test("status diagnostics preserve both paths in a rename", () =>
  fixture(async (f) => {
    await mark(f.host, task, "Reviewed");
    const destination = "renamed -> café";
    await git(["mv", "tracked", destination], f.path);
    const reason = (await cleanup(f.host, task)).blockedReason;
    assert.ok(reason.includes(JSON.stringify("tracked")));
    assert.ok(reason.includes(JSON.stringify(destination)));
    assert.ok(await fs.stat(f.path));
  }));
test("status diagnostics preserve both paths in a copy", () =>
  fixture(async (f) => {
    await mark(f.host, task, "Reviewed");
    const destination = "copied -> café";
    await fs.writeFile(join(f.path, "tracked"), "changed fixture\n");
    await git(["add", "tracked"], f.path);
    await fs.copyFile(join(f.path, "tracked"), join(f.path, destination));
    await git(["add", destination], f.path);
    await git(["config", "status.renames", "copies"], f.path);
    const reason = (await cleanup(f.host, task)).blockedReason;
    assert.ok(reason.includes(JSON.stringify("tracked")));
    assert.ok(reason.includes(JSON.stringify(destination)));
    assert.ok(await fs.stat(f.path));
  }));
test("quoted Unicode bytecode is recognized and removed", () =>
  fixture(async (f) => {
    await mark(f.host, task, "Reviewed");
    const directory = "café -> data/__pycache__";
    await fs.mkdir(join(f.path, directory), { recursive: true });
    await fs.writeFile(join(f.path, directory, "module.pyc"), "bytecode");
    assert.equal((await cleanup(f.host, task)).phase, "cleaned");
    await assert.rejects(fs.stat(f.path), { code: "ENOENT" });
  }));
test("advance then reset to same OID remains blocked by ref history", () =>
  fixture(async (f) => {
    const initial = await mark(f.host, task, "Reviewed");
    await fs.writeFile(join(f.path, "tracked"), "advanced");
    await git(["add", "."], f.path);
    await git(["commit", "-m", "advanced"], f.path);
    await git(["reset", "--hard", initial.branchOid], f.path);
    assert.match((await cleanup(f.host, task)).blockedReason, /history changed/);
  }));
test("deleted and recreated branch at the same OID is not the completed ref", () =>
  fixture(async (f) => {
    const marker = await mark(f.host, task, "Reviewed");
    await git(["update-ref", "-d", `refs/heads/${f.row.branch}`, marker.branchOid], f.repo);
    await git(
      ["update-ref", "--create-reflog", `refs/heads/${f.row.branch}`, marker.branchOid],
      f.repo,
    );
    assert.match((await cleanup(f.host, task)).blockedReason, /history changed/);
    assert.ok(await fs.stat(f.path));
  }));
test("active user shell cwd is protected", () =>
  fixture(async (f) => {
    await mark(f.host, task, "Reviewed");
    const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
      cwd: f.path,
      stdio: ["ignore", "pipe", "pipe"],
    });
    await new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    fixturePids.add(String(child.pid));
    try {
      assert.equal(await worktreeHasActiveUsers(f.path), true);
      assert.match((await cleanup(f.host, task)).blockedReason, /using/);
    } finally {
      fixturePids.delete(String(child.pid));
      child.kill();
      await new Promise((resolve) => child.once("close", resolve));
    }
  }));
test("foreign owner and explicit retention are rejected", () =>
  fixture(async (f) => {
    const foreign = ownedWorktreeCompletionHost(
      { ...f.ctx, sessionManager: { getSessionId: () => "other" } },
      async () => ({ active: false, retained: false }),
    );
    await assert.rejects(mark(foreign, task, "Forged"), /not owned/);
    await mark(f.host, task, "Reviewed");
    await saveOwnedWorktree({ ...(await ownedWorktrees(owner))[0], retain: true });
    assert.match((await cleanup(f.host, task)).blockedReason, /retention/);
  }));
test("replaced checkout administrative identity blocks cleanup", () =>
  fixture(async (f) => {
    await mark(f.host, task, "Reviewed");
    await git(["worktree", "remove", f.path], f.repo);
    await git(["worktree", "add", f.path, f.row.branch], f.repo);
    assert.match((await cleanup(f.host, task)).blockedReason, /identity changed/);
    assert.ok(await fs.stat(f.path));
  }));
test("failure after actual fixture worktree removal is recoverable", () =>
  fixture(async (f) => {
    await mark(f.host, task, "Reviewed");
    const save = f.host.save;
    let fail = true;
    f.host.save = async (marker) => {
      if (marker.phase === "worktree-removed" && fail) {
        fail = false;
        throw new Error("fixture write interruption");
      }
      return save(marker);
    };
    assert.match((await cleanup(f.host, task)).blockedReason, /interruption/);
    assert.equal((await cleanup(f.host, task)).phase, "cleaned");
  }));
test("registry lock prevents concurrent mutation and preserves interrupted lock", () =>
  fixture(async (f) => {
    const files = await fs.readdir(
      join(process.env.PI_WORKTREE_FIXTURE_AGENT_DIR, "state", "subagent-worktrees-v1"),
    );
    const file = files.find((n) => n.endsWith(".json"));
    const lock = join(
      process.env.PI_WORKTREE_FIXTURE_AGENT_DIR,
      "state",
      "subagent-worktrees-v1",
      file + ".lock",
    );
    await fs.mkdir(lock);
    await assert.rejects(serialized(owner, task, async () => {}));
    assert.ok(await fs.stat(lock));
  }));
test(
  "production completion flow confirms and uses verified owner session source, no Goal " +
    "required",
  () =>
    fixture(async (f) => {
      let approved = false;
      const notices = [];
      const ctx = {
        ...f.ctx,
        hasUI: true,
        waitForIdle: async () => {},
        ui: { confirm: async () => approved, notify: (text) => notices.push(text) },
      };
      let command;
      registerWorktreeCommand(
        {
          registerCommand: (name, spec) => {
            assert.equal(name, "worktree");
            command = spec;
          },
        },
        {},
        () => ({ signal: new AbortController().signal, isCurrent: () => true }),
      );
      globalThis.__paeHarnessReadOnlyV1 = {
        protocol: 1,
        subagents: {
          protocol: 1,
          sessionId: owner,
          list: async () => ({
            state: "available",
            sessionId: owner,
            stale: true,
            items: [
              {
                taskId: task,
                childId: f.row.childId,
                attempt: 1,
                runtimeId: "fixture-runtime",
                stale: true,
              },
            ],
          }),
          sessionSource: async (input) => {
            assert.equal(input.sessionId, owner);
            return {
              taskId: task,
              childId: f.row.childId,
              attempt: 1,
              runtimeId: "fixture-runtime",
              cwd: f.path,
              status: "completed",
              reaped: true,
            };
          },
        },
      };
      try {
        await command.handler(`complete ${task} Reviewed fixture`, ctx);
        assert.equal((await ownedWorktrees(owner))[0].completion, undefined);
        approved = true;
        await command.handler(`complete ${task} Reviewed fixture`, ctx);
        assert.equal((await ownedWorktrees(owner))[0].completion.phase, "marked");
        await command.handler(`cleanup ${task}`, ctx);
        assert.match(notices.at(-1), /cleaned/);
      } finally {
        delete globalThis.__paeHarnessReadOnlyV1;
      }
    }),
);
test("EACCES proc reads allow cleanup and do not report an active user", () =>
  fixture(async (f) => {
    await mark(f.host, task, "Reviewed");
    const error = Object.assign(new Error("fixture access denied"), { code: "EACCES" });
    await withFakeProcReads({ cwdError: error }, async () => {
      assert.equal(await worktreeHasActiveUsers(f.path), false);
      assert.equal((await cleanup(f.host, task)).phase, "cleaned");
    });
    for (const key of ["fdListingError", "fdReadlinkError"])
      assert.equal(
        await withFakeProcReads({ [key]: error }, () => worktreeHasActiveUsers(f.path)),
        false,
      );
  }));
test("readable proc cwd or fd inside the worktree still identifies an active user", () =>
  fixture(async (f) => {
    for (const reads of [{ cwd: f.path }, { fd: join(f.path, "tracked") }])
      assert.equal(await withFakeProcReads(reads, () => worktreeHasActiveUsers(f.path)), true);
  }));
test("EACCES on an earlier proc process does not hide later active users", () =>
  fixture(async (f) => {
    const error = Object.assign(new Error("fixture access denied"), { code: "EACCES" });
    for (const inaccessible of [
      { cwdError: error },
      { fdListingError: error },
      { descriptors: [{ fd: "0", error }] },
    ]) {
      const processes = [
        { pid: "9101", ...inaccessible },
        { pid: "9102", cwd: f.path },
      ];
      assert.equal(
        await withFakeProcReads({ processes }, () => worktreeHasActiveUsers(f.path)),
        true,
      );
    }
  }));
test("EACCES on one fd does not hide another active fd from the same process", () =>
  fixture(async (f) => {
    const error = Object.assign(new Error("fixture access denied"), { code: "EACCES" });
    const processes = [
      {
        pid: "9201",
        descriptors: [
          { fd: "0", error },
          { fd: "1", target: join(f.path, "tracked") },
        ],
      },
    ];
    assert.equal(
      await withFakeProcReads({ processes }, () => worktreeHasActiveUsers(f.path)),
      true,
    );
  }));
test("unexpected proc read errors still reject inspection", () =>
  fixture(async (f) => {
    for (const key of ["cwdError", "fdListingError", "fdReadlinkError"]) {
      const error = Object.assign(new Error("fixture I/O failure"), { code: "EIO" });
      await assert.rejects(
        withFakeProcReads({ [key]: error }, () => worktreeHasActiveUsers(f.path)),
        (result) => result instanceof Error,
      );
    }
  }));
test("empty uninitialized submodule does not block cleanup", () =>
  fixture(async (f) => {
    await addUninitializedSubmodule(f.path);
    await mark(f.host, task, "Reviewed fixture with uninitialized submodule");
    assert.equal((await cleanup(f.host, task)).phase, "cleaned");
    await assert.rejects(fs.stat(f.path), { code: "ENOENT" });
  }));
test("files inside an uninitialized submodule still block cleanup", () =>
  fixture(async (f) => {
    await addUninitializedSubmodule(f.path);
    await fs.writeFile(join(f.path, "submodule", "leftover"), "preserve");
    await mark(f.host, task, "Reviewed fixture with submodule output");
    assert.match((await cleanup(f.host, task)).blockedReason, /submodule/);
    assert.equal(await fs.readFile(join(f.path, "submodule", "leftover"), "utf8"), "preserve");
  }));
test("initialized submodule remains protected during cleanup", () =>
  fixture(async (f) => {
    const nested = join(f.root, "nested-repo");
    await fs.mkdir(nested);
    await git(["init", "-b", "main"], nested);
    await git(["config", "user.email", "fixture@example.invalid"], nested);
    await git(["config", "user.name", "Fixture"], nested);
    await fs.writeFile(join(nested, "nested-file"), "nested\n");
    await git(["add", "."], nested);
    await git(["commit", "-m", "nested fixture"], nested);
    await git(
      ["-c", "protocol.file.allow=always", "submodule", "add", nested, "submodule"],
      f.path,
    );
    await git(["commit", "-m", "Add initialized submodule"], f.path);
    await mark(f.host, task, "Reviewed fixture with initialized submodule");
    assert.match((await cleanup(f.host, task)).blockedReason, /submodule/);
    assert.ok(await fs.stat(join(f.path, "submodule", "nested-file")));
  }));
test("empty untracked directory blocks and late ignored output is preserved", () =>
  fixture(async (f) => {
    await mark(f.host, task, "Reviewed");
    await fs.mkdir(join(f.path, "empty"));
    assert.match((await cleanup(f.host, task)).blockedReason, /empty/);
    await fs.rmdir(join(f.path, "empty"));
    const remove = f.host.removeWorktree;
    f.host.removeWorktree = async (...args) => {
      await fs.writeFile(join(f.path, "ignored"), "late artifact");
      return remove(...args);
    };
    const result = await cleanup(f.host, task);
    assert.equal(result.phase, "removal-pending");
    assert.equal(await fs.readFile(join(f.path, "ignored"), "utf8"), "late artifact");
    assert.ok(await fs.stat(f.path));
  }));
test("reaped failed and cancelled attempts do not retain a ready checkout", () =>
  fixture(async (f) => {
    let status = "failed";
    let reaped = true;
    globalThis.__paeHarnessReadOnlyV1 = {
      protocol: 1,
      subagents: {
        protocol: 1,
        sessionId: owner,
        list: async () => ({
          state: "available",
          sessionId: owner,
          items: [{ taskId: task, childId: f.row.childId, attempt: 1, runtimeId: "runtime" }],
        }),
        sessionSource: async () => ({
          taskId: task,
          childId: f.row.childId,
          attempt: 1,
          runtimeId: "runtime",
          cwd: f.path,
          status,
          reaped,
        }),
      },
    };
    try {
      for (status of ["failed", "cancelled"])
        assert.deepEqual(await currentOwnerWorktreeSafety(f.ctx, f.row), {
          active: false,
          retained: false,
        });
      reaped = false;
      status = "failed";
      const safety = await currentOwnerWorktreeSafety(f.ctx, f.row);
      assert.equal(safety.active, true);
      assert.equal(safety.retained, false);
    } finally {
      delete globalThis.__paeHarnessReadOnlyV1;
    }
  }));
test("failed worker/crash evidence and unavailable verified source remain retained", () =>
  fixture(async (f) => {
    await mark(f.host, task, "Reviewed");
    await saveOwnedWorktree({
      ...(await ownedWorktrees(owner))[0],
      state: "failed",
      error: "Retained crash evidence",
    });
    assert.match((await cleanup(f.host, task)).blockedReason, /retained evidence/);
    const guarded = ownedWorktreeCompletionHost(f.ctx, (r) => currentOwnerWorktreeSafety(f.ctx, r));
    const result = await cleanup(guarded, task);
    assert.ok(result.blockedReason);
    assert.ok(await fs.stat(f.path));
  }));
test("branch checked out at another linked path blocks cleanup", () =>
  fixture(async (f) => {
    await mark(f.host, task, "Reviewed");
    await git(["checkout", "--detach"], f.path);
    await git(["worktree", "add", join(f.root, "linked"), f.row.branch], f.repo);
    assert.match((await cleanup(f.host, task)).blockedReason, /identity changed/);
    assert.ok(await fs.stat(f.path));
  }));
test(
  "actual harness provisioning/release interoperates with completion and refuses completed " +
    "resume",
  () =>
    fixture(async (f) => {
      await fs.writeFile(
        join(process.env.PI_WORKTREE_FIXTURE_AGENT_DIR, "pi-worktree.json"),
        JSON.stringify({ worktreeRoot: join(f.root, "managed") }),
      );
      const managedTask = "subagent-task-" + "c".repeat(24),
        childId = "subagent-child-" + "d".repeat(24);
      const child = {
        taskId: managedTask,
        childId,
        spec: { task: "Disposable fixture", cwd: f.repo, worktree: { changes: "exclude" } },
      };
      await provisionWorktrees([child], owner, undefined, () => true);
      assert.ok(child.spec.cwd.startsWith(f.root + "/"));
      await mark(f.host, managedTask, "Reviewed provisioned fixture");
      assert.match((await cleanup(f.host, managedTask)).blockedReason, /using/);
      await assert.rejects(
        provisionWorktrees([child], owner, undefined, () => true, true),
        /Completed worktree cannot be resumed/,
      );
      await releaseWorktree(owner, managedTask, childId);
      assert.equal((await cleanup(f.host, managedTask)).phase, "cleaned");
    }),
);
const mergedPr = (branch) => ({
  goalId: "goal-fixture",
  ref: "github.com/o/r#7",
  repository: "github.com/o/r",
  branch,
});
async function commitFile(path, name) {
  await fs.writeFile(join(path, name), `${name}\n`);
  await git(["add", name], path);
  await git(["commit", "-m", name], path);
  return (await git(["rev-parse", "HEAD"], path)).trim();
}
const branchTip = async (f) =>
  (
    await git(["for-each-ref", "--format=%(objectname)", `refs/heads/${f.row.branch}`], f.repo)
  ).trim();
test("confirmed user removal keeps authority over clean unmerged unreaped work", () =>
  fixture(async (f) => {
    const tip = await commitFile(f.path, "unmerged");
    await assert.rejects(git(["merge-base", "--is-ancestor", tip, "main"], f.repo));
    await saveOwnedWorktree({ ...f.row, released: false });
    const pi = {
      exec: async (_command, args, options) => ({
        code: 0,
        killed: false,
        stderr: "",
        stdout: await git(args, options.cwd),
      }),
    };
    let confirmations = 0;
    const ctx = {
      ...f.ctx,
      hasUI: true,
      signal: new AbortController().signal,
      ui: {
        confirm: async () => {
          confirmations++;
          return true;
        },
        notify() {},
      },
    };
    const trees = await listWorktrees(pi, f.repo);
    await removeFlow(pi, ctx, trees, f.repo, ctx.signal, undefined, f.path);
    assert.equal(confirmations, 1);
    await assert.rejects(fs.stat(f.path), { code: "ENOENT" });
    assert.equal(await branchTip(f), tip);
  }));
test("confirmed user removal previews dirty and untracked files before deleting", () =>
  fixture(async (f) => {
    await fs.writeFile(join(f.path, "local-note"), "not committed\n");
    const pi = {
      exec: async (_command, args, options) => ({
        code: 0,
        killed: false,
        stderr: "",
        stdout: await git(args, options.cwd),
      }),
    };
    let confirmations = 0;
    const ctx = {
      ...f.ctx,
      hasUI: true,
      signal: new AbortController().signal,
      ui: {
        confirm: async (_title, message) => {
          confirmations++;
          assert.ok(message.includes("local-note"));
          return true;
        },
        notify() {},
      },
    };
    await removeFlow(
      pi,
      ctx,
      await listWorktrees(pi, f.repo),
      f.repo,
      ctx.signal,
      undefined,
      f.path,
    );
    assert.equal(confirmations, 1);
    await assert.rejects(fs.stat(f.path), { code: "ENOENT" });
  }));
test("user removal accepts the fingerprint shown in the preview", () =>
  fixture(async (f) => {
    await fs.writeFile(join(f.path, "local-note"), "not committed\n");
    const pi = {
      exec: async (_command, args, options) => ({
        code: 0,
        killed: false,
        stderr: "",
        stdout: await git(args, options.cwd),
      }),
    };
    let preview;
    const ctx = {
      ...f.ctx,
      hasUI: true,
      signal: new AbortController().signal,
      ui: { confirm: async () => true, notify() {} },
    };
    await removeFlow(
      pi,
      ctx,
      await listWorktrees(pi, f.repo),
      f.repo,
      ctx.signal,
      undefined,
      f.path,
      {
        onPreview: (value) => {
          preview = value;
        },
        confirmedLoss: () => preview.lossFingerprint,
      },
    );
    assert.ok(preview.untrackedFiles.includes("local-note"));
    await assert.rejects(fs.stat(f.path), { code: "ENOENT" });
  }));
test("removal preview does not read ignored trees", () =>
  fixture(async (f) => {
    await commitFile(f.path, ".gitignore");
    await fs.writeFile(join(f.path, ".gitignore"), "ignored/\n");
    await git(["add", ".gitignore"], f.path);
    await git(["commit", "-m", "ignore generated files"], f.path);
    await commitFile(f.path, "clean-file");
    const ignored = join(f.path, "ignored");
    await fs.mkdir(ignored);
    await fs.writeFile(join(ignored, "large-output"), Buffer.alloc(1024 * 1024));
    await fs.chmod(ignored, 0);
    const pi = {
      exec: async (_command, args, options) => ({
        code: 0,
        killed: false,
        stderr: "",
        stdout: await git(args, options.cwd),
      }),
    };
    try {
      const { removalPreview } = await import("../workflows/worktree/removal-preview.ts");
      const preview = await removalPreview(pi, f.path);
      assert.ok(preview.changedFiles.includes("!! ignored/"));
      await fs.chmod(ignored, 0o700);
      await fs.writeFile(join(ignored, "large-output"), "new ignored content");
      await fs.chmod(ignored, 0);
      assert.equal((await removalPreview(pi, f.path)).lossFingerprint, preview.lossFingerprint);
    } finally {
      await fs.chmod(ignored, 0o700);
    }
  }));
for (const mutation of [
  "file contents",
  "commit history",
  "untracked file",
  "confirmed fingerprint",
]) {
  test(`user removal refreshes its preview when ${mutation} changes`, () =>
    fixture(async (f) => {
      await saveOwnedWorktree({ ...f.row, released: false });
      await commitFile(f.path, "tracked");
      await fs.writeFile(join(f.path, "tracked"), "first edit\n");
      await fs.writeFile(join(f.path, "untracked"), "local data\n");
      const pi = {
        exec: async (_command, args, options) => ({
          code: 0,
          killed: false,
          stderr: "",
          stdout: await git(args, options.cwd),
        }),
      };
      // Callers without explicit user consent still use Git's dirty data guard.
      await assert.rejects(removeWorktree(pi, f.repo, f.path));
      const previews = [];
      let confirmedLoss;
      let confirmations = 0;
      const ctx = {
        ...f.ctx,
        hasUI: true,
        signal: new AbortController().signal,
        ui: {
          confirm: async () => {
            confirmations++;
            if (confirmations === 2) {
              assert.ok(await fs.stat(f.path));
              return false;
            }
            confirmedLoss =
              mutation === "confirmed fingerprint" ? "stale" : previews.at(-1).lossFingerprint;
            if (mutation === "file contents")
              await fs.writeFile(join(f.path, "tracked"), "later edit\n");
            if (mutation === "commit history") await commitFile(f.path, "later-commit");
            if (mutation === "untracked file")
              await fs.writeFile(join(f.path, "later-untracked"), "new local data\n");
            return true;
          },
          notify() {},
        },
      };
      await removeFlow(
        pi,
        ctx,
        await listWorktrees(pi, f.repo),
        f.repo,
        ctx.signal,
        undefined,
        f.path,
        {
          onPreview: (preview) => previews.push(preview),
          confirmedLoss: () => confirmedLoss,
        },
      );
      assert.equal(confirmations, 2);
      assert.ok(previews[0].changedFiles.some((file) => file.includes("tracked")));
      assert.ok(previews[0].untrackedFiles.includes("untracked"));
      assert.ok(previews[0].unpushedCommits.some((commit) => commit.subject === "tracked"));
      assert.ok(previews[0].activeWorkers.length > 0);
      if (mutation !== "confirmed fingerprint")
        assert.notEqual(previews[0].lossFingerprint, previews[1].lossFingerprint);
      assert.ok(await fs.stat(f.path));
    }));
}
test("merged cleanup retries after an advanced current tip reaches the default branch", () =>
  fixture(async (f) => {
    const head = await commitFile(f.path, "first");
    await mark(f.host, task, "PR merged");
    await requestMergedPrCleanup(f.host, task, { ...mergedPr(f.row.branch), head });
    const tip = await commitFile(f.path, "later");
    assert.ok((await cleanup(f.host, task)).blockedReason);
    assert.ok(await fs.stat(f.path));
    await git(["update-ref", "refs/remotes/origin/main", tip], f.repo);
    await git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], f.repo);
    const result = await cleanup(f.host, task);
    assert.equal(result.phase, "cleaned");
    assert.equal(result.branchOid, tip);
    await assert.rejects(fs.stat(f.path), { code: "ENOENT" });
    assert.equal(await branchTip(f), "");
  }));
test("merged PR cleanup keeps a branch with commits past the merged head", () =>
  fixture(async (f) => {
    const head = await commitFile(f.path, "pushed");
    const tip = await commitFile(f.path, "local-only");
    await mark(f.host, task, "PR merged");
    await requestMergedPrCleanup(f.host, task, { ...mergedPr(f.row.branch), head });
    const result = await cleanup(f.host, task);
    assert.notEqual(result.phase, "cleaned");
    assert.ok(result.blockedReason);
    assert.equal(await branchTip(f), tip);
    const [record] = await ownedWorktrees(owner);
    assert.equal(record.completion.branchOid, tip);
    assert.equal((await cleanup(f.host, task)).phase, result.phase);
    assert.equal(await branchTip(f), tip);
  }));
test("merged PR cleanup deletes a branch at or behind the merged head", () =>
  fixture(async (f) => {
    await commitFile(f.path, "pushed");
    const head = await commitFile(f.path, "merged");
    await git(["reset", "--hard", "HEAD~1"], f.path);
    await mark(f.host, task, "PR merged");
    await requestMergedPrCleanup(f.host, task, { ...mergedPr(f.row.branch), head });
    assert.equal((await cleanup(f.host, task)).phase, "cleaned");
    assert.equal(await branchTip(f), "");
  }));
test("an old merged PR record without a head deletes only a branch in the default branch", () =>
  fixture(async (f) => {
    const tip = await commitFile(f.path, "unpushed");
    await mark(f.host, task, "PR merged");
    await requestMergedPrCleanup(f.host, task, mergedPr(f.row.branch));
    const kept = await cleanup(f.host, task);
    assert.notEqual(kept.phase, "cleaned");
    assert.ok(kept.blockedReason);
    assert.equal(await branchTip(f), tip);
    await git(["update-ref", "refs/remotes/origin/main", tip], f.repo);
    await git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], f.repo);
    assert.equal((await cleanup(f.host, task)).phase, "cleaned");
    assert.equal(await branchTip(f), "");
  }));
