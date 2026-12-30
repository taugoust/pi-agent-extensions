import { harnessReadOnly } from "./harness-readonly.ts";
import { createHash } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
const {
  saveOwnedWorktree,
  ownedWorktrees,
  worktreesNeedingCleanup,
  worktreeGit: git,
  provisionWorktrees,
} = await import("./subagent-worktrees.ts");
const { reapOwnedWorktrees, WorktreeReapError, keptWorktreeReapReport } =
  await import("./worktree-reap.ts");
const { currentOwnerWorktreeSafety, ownedWorktreeReapHost, ownedWorktreeCompletionHost } =
  await import("./worktree-completion-host.ts");
const { markWorktreeComplete, cleanupCompletedWorktree } = await import("./worktree-completion.ts");
const realReaddir = fs.readdir.bind(fs),
  pids = new Set([String(process.pid)]);
fs.readdir = async (path, ...args) => (path === "/proc" ? [...pids] : realReaddir(path, ...args));
const actor = "reap-fixture-owner",
  childId = (x) => `subagent-child-${x.repeat(24)}`,
  taskId = (x) => `subagent-task-${x.repeat(24)}`;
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
async function fixture(action) {
  const root = await fs.mkdtemp(join(tmpdir(), "pi-reap-fixture-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  try {
    const records = [];
    for (const [n, ownerSessionId] of [
      ["a", "parent-owner"],
      ["b", "nested-owner"],
      ["c", "leaf-owner"],
      ["d", "foreign-owner"],
      ["e", "sibling-owner"],
    ]) {
      const repo = join(root, `repo-${n}`),
        path = join(root, `checkout-${n}`);
      await fs.mkdir(repo);
      await git(["init", "-b", "main"], repo);
      await git(["config", "user.email", "fixture@example.invalid"], repo);
      await git(["config", "user.name", "Fixture"], repo);
      await fs.writeFile(join(repo, "tracked"), "fixture\n");
      await git(["add", "."], repo);
      await git(["commit", "-m", "fixture"], repo);
      await git(["worktree", "add", "-b", `pi/reap-${n}`, path], repo);
      const commonDir = (
        await git(["rev-parse", "--path-format=absolute", "--git-common-dir"], repo)
      ).trim();
      const admin = (await git(["rev-parse", "--path-format=absolute", "--git-dir"], path)).trim(),
        realAdmin = await fs.realpath(admin),
        stat = await fs.stat(realAdmin),
        adminFs = await fs.statfs(realAdmin),
        checkoutStat = await fs.stat(path),
        checkoutFs = await fs.statfs(path);
      const record = {
        version: 1,
        ownerSessionId,
        taskId: taskId(n),
        childId: childId(n),
        title: n,
        repo,
        commonDir,
        path,
        cwd: path,
        branch: `pi/reap-${n}`,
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
      records.push(record);
      await saveOwnedWorktree(record);
      if (n <= "c") {
        await fs.writeFile(join(path, "worker-output"), `unmerged ${n}\n`);
        await git(["add", "worker-output"], path);
        await git(["commit", "-m", `unmerged ${n}`], path);
        record.unmergedOid = (await git(["rev-parse", "HEAD"], path)).trim();
      }
      if (n === "a") {
        record.released = false;
        await saveOwnedWorktree(record);
      }
    }
    await action(root, records);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await fs.rm(root, { recursive: true, force: true });
  }
}
const req = (records, extra = {}) => ({
  actorSessionId: actor,
  root: {
    ownerSessionId: records[0].ownerSessionId,
    taskId: records[0].taskId,
    childId: records[0].childId,
  },
  descendants: records.slice(1, 3).map((record, index) => ({
    ownerSessionId: record.ownerSessionId,
    taskId: record.taskId,
    childId: record.childId,
    reaped: true,
    attempt: index + 1,
  })),
  ownedSessionIds: ["nested-owner", "leaf-owner"],
  context: {
    cwd: process.cwd(),
    isIdle: () => true,
    hasPendingMessages: () => false,
    safety: async () => ({ active: false, retained: false }),
  },
  ...extra,
});
function interruptedReapHost(request, target) {
  const host = ownedWorktreeReapHost(
    { ...request.context, sessionManager: { getSessionId: () => actor } },
    request.context.safety,
    undefined,
    undefined,
    request.root,
    request.descendants,
    request.ownedSessionIds,
  );
  const remove = host.removeForReap;
  let interrupt = true;
  host.removeForReap = async (...args) => {
    if (args[0] === target.taskId && interrupt) {
      interrupt = false;
      throw new Error("fixture interruption after durable intent");
    }
    return remove(...args);
  };
  return host;
}
test("dirty orphan candidate preserves refusal facts without removal or markers", async () =>
  fixture(async (_root, records) => {
    const target = { ...records[1], ownerSessionId: actor, released: true };
    await saveOwnedWorktree(target);
    const changed = join(target.path, "orphan-dirty.txt");
    await fs.writeFile(changed, "preserve orphan work\n");
    const request = {
      actorSessionId: actor,
      descendants: [],
      ownedSessionIds: [actor],
      context: { ...req(records).context, managedWorktreeActivity: async () => false },
    };
    await assert.rejects(reapOwnedWorktrees(request), (error) => {
      assert.ok(error instanceof WorktreeReapError);
      const blocked = error.report.blocked.find((row) => row.taskId === target.taskId);
      assert.equal(blocked.remainingFiles, true);
      assert.ok(blocked.remainingPaths.includes("orphan-dirty.txt"));
      return true;
    });
    assert.equal(await fs.readFile(changed, "utf8"), "preserve orphan work\n");
    const saved = (await ownedWorktrees(actor)).find((row) => row.taskId === target.taskId);
    assert.equal(saved.reap, undefined);
  }));

test("explicit cleanup keeps dirty work and removes the other merged trees (#1233)", async (t) => {
  for (const index of [1, 0])
    await t.test(index === 1 ? "dirty descendant" : "dirty root", async () =>
      fixture(async (_root, records) => {
        const dirty = records[index],
          clean = records.slice(0, 3).filter((row) => row !== dirty),
          request = req(records, { mergedRootPolicy: true });
        for (const target of request.descendants) target.mergedRootPolicy = true;
        for (const record of records.slice(0, 3)) await remoteDefault(record, record.unmergedOid);
        const changed = join(dirty.path, "unfinished.txt");
        await fs.writeFile(changed, "keep work\n");
        await assert.rejects(reapOwnedWorktrees(request), (error) => {
          assert.ok(error instanceof WorktreeReapError);
          assert.equal(error.report.blocked.length, 1);
          const [blocked] = error.report.blocked;
          assert.equal(blocked.taskId, dirty.taskId);
          assert.equal(blocked.remainingFiles, true);
          assert.ok(blocked.remainingPaths.includes("unfinished.txt"));
          assert.deepEqual(new Set(error.report.removed), new Set(clean.map((row) => row.path)));
          assert.deepEqual(error.report.remaining, [dirty.path]);
          assert.deepEqual(
            error.report.remainingWorktrees.map((row) => row.path),
            [dirty.path],
          );
          const kept = keptWorktreeReapReport(error.report).retainedWorktrees;
          assert.deepEqual(
            kept.map((row) => [row.path, row.reason]),
            [[dirty.path, blocked.reason]],
          );
          return true;
        });
        const pending = await worktreesNeedingCleanup(await ownedWorktrees());
        assert.ok(pending.some((row) => row.path === dirty.path));
        for (const record of clean) {
          assert.ok(!pending.some((row) => row.path === record.path));
          await assert.rejects(fs.lstat(record.path), { code: "ENOENT" });
          await assert.rejects(
            git(["show-ref", "--verify", `refs/heads/${record.branch}`], record.repo),
          );
        }
        const report = await reapOwnedWorktrees({
          ...request,
          force: true,
          reason: "Preserve the dirty fixture",
        });
        assert.equal(report.audited, true);
        assert.deepEqual(report.removed, []);
        assert.deepEqual(report.remaining, [dirty.path]);
        assert.equal(await fs.readFile(changed, "utf8"), "keep work\n");
        const saved = (await ownedWorktrees(dirty.ownerSessionId)).find(
          (row) => row.taskId === dirty.taskId,
        );
        assert.ok(saved.reapAudits.length > 0);
      }),
    );
});

test("authenticated idle coordinator can reap its own current root checkout", async () =>
  fixture(async (_root, records) => {
    const originalCwd = process.cwd();
    try {
      process.chdir(records[0].path);
      const request = req(records);
      request.context.cwd = records[0].path;
      const report = await reapOwnedWorktrees(request);
      assert.equal(report.removed.length, 3);
      assert.ok(
        (await ownedWorktrees(records[0].ownerSessionId)).find(
          (row) => row.taskId === records[0].taskId,
        ).reap.phase === "cleaned",
      );
    } finally {
      process.chdir(originalCwd);
    }
  }));
test(
  "stale batch root reconciles only after real checkout and Git registration " + "absence",
  async () =>
    fixture(async (_root, records) => {
      const stale = records[0];
      const next = { ...stale, childId: childId("f"), released: true };
      await git(["worktree", "remove", stale.path], stale.repo);
      await saveOwnedWorktree(next);
      const request = {
        actorSessionId: stale.ownerSessionId,
        root: {
          ownerSessionId: stale.ownerSessionId,
          taskId: stale.taskId,
          childId: stale.childId,
        },
        descendants: records.slice(1, 3).map((record) => ({
          ownerSessionId: record.ownerSessionId,
          taskId: record.taskId,
          childId: record.childId,
          reaped: true,
        })),
        ownedSessionIds: [
          stale.ownerSessionId,
          records[1].ownerSessionId,
          records[2].ownerSessionId,
        ],
        context: {
          cwd: stale.repo,
          isIdle: () => true,
          hasPendingMessages: () => false,
          safety: async () => ({ active: false, retained: false }),
        },
      };
      const report = await reapOwnedWorktrees(request);
      assert.deepEqual(
        new Set(report.removed),
        new Set(records.slice(1, 3).map((row) => row.path)),
      );
      assert.equal(report.blocked.length, 0);
      assert.equal(
        report.removed.includes(stale.path),
        false,
        "stale manifest never removes newer root",
      );
      const current = (await ownedWorktrees(stale.ownerSessionId)).find(
        (record) => record.taskId === stale.taskId,
      );
      assert.equal(current.childId, next.childId);
      assert.equal(current.reap, undefined, "newer root record remains untouched");
      assert.equal(
        await fs.stat(stale.path).then(
          () => true,
          () => false,
        ),
        false,
      );
      const trees = await git(["worktree", "list", "--porcelain"], stale.repo);
      assert.equal(trees.includes(stale.path), false);
    }),
);

test("merged proof host denies owners outside authenticated reap scope", async () =>
  fixture(async (_root, records) => {
    const request = req(records);
    const host = ownedWorktreeReapHost(
      { ...request.context, sessionManager: { getSessionId: () => actor } },
      request.context.safety,
      undefined,
      undefined,
      request.root,
      request.descendants,
      request.ownedSessionIds,
    );
    const foreign = records[3];
    await assert.rejects(
      host.commitMergedForReap(
        foreign.ownerSessionId,
        foreign.taskId,
        foreign.unmergedOid ?? foreign.baseCommit,
      ),
    );
  }));

test("reap fetches a pushed review head after squash and later edits (#1202)", async () =>
  fixture(async (root, records) => {
    const target = records[0];
    const remote = join(root, "upstream.git");
    await git(["clone", "--bare", target.repo, remote], root);
    await git(["remote", "add", "origin", remote], target.repo);
    await git(["fetch", "origin"], target.repo);
    await git(["remote", "set-head", "origin", "main"], target.repo);
    const stale = (await git(["rev-parse", "origin/main"], target.repo)).trim();
    assert.equal(stale, target.baseCommit);
    await git(["merge", "--squash", target.branch], target.repo);
    await git(["commit", "-m", "Squash worker changes"], target.repo);
    await fs.writeFile(join(target.repo, "worker-output"), "later PR edits the same path\n");
    await git(["commit", "-am", "Later PR"], target.repo);
    const merged = (await git(["rev-parse", "HEAD"], target.repo)).trim();
    await git(["push", "origin", "main"], target.repo);
    // Make both remote refs stale so cleanup must fetch the pushed review head.
    await git(["update-ref", "refs/remotes/origin/main", stale], target.repo);
    await git(["update-ref", "-d", `refs/remotes/origin/${target.branch}`], target.repo);
    const request = req(records, { mergedRootPolicy: true });
    const host = ownedWorktreeReapHost(
      { ...request.context, sessionManager: { getSessionId: () => actor } },
      request.context.safety,
      undefined,
      undefined,
      request.root,
      request.descendants,
      request.ownedSessionIds,
    );
    assert.equal(
      await host.commitMergedForReap(target.ownerSessionId, target.taskId, target.unmergedOid),
      true,
    );
    await fs.rename(remote, `${remote}-offline`);
    assert.equal(
      await host.commitMergedForReap(target.ownerSessionId, target.taskId, target.unmergedOid),
      true,
    );
    await fs.rename(`${remote}-offline`, remote);
    await git(["update-ref", "refs/remotes/origin/main", stale], target.repo);
    const report = await reapOwnedWorktrees(request);
    assert.ok(report.removed.includes(target.path));
    assert.equal((await git(["rev-parse", "origin/main"], target.repo)).trim(), merged);
    await assert.rejects(fs.lstat(target.path), { code: "ENOENT" });
    await assert.rejects(git(["show-ref", "--verify", `refs/heads/${target.branch}`], target.repo));
  }));

test("reap refuses when its remote default cannot be refreshed (#1029)", async () =>
  fixture(async (root, records) => {
    const target = records[0];
    await git(["remote", "add", "origin", join(root, "missing.git")], target.repo);
    await git(["update-ref", "refs/remotes/origin/main", target.unmergedOid], target.repo);
    await git(
      ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"],
      target.repo,
    );
    await assert.rejects(reapOwnedWorktrees(req(records, { mergedRootPolicy: true })));
    assert.ok((await fs.stat(target.path)).isDirectory());
    assert.equal(
      (await git(["rev-parse", `refs/heads/${target.branch}`], target.repo)).trim(),
      target.unmergedOid,
    );
  }));

test("clean merged root reap removes its checkout and guarded local branch", async () =>
  fixture(async (_root, records) => {
    const target = records[0];
    await git(["update-ref", "refs/remotes/origin/main", target.unmergedOid], target.repo);
    await git(
      ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"],
      target.repo,
    );
    const request = req(records, { mergedRootPolicy: true });
    const report = await reapOwnedWorktrees(request);
    assert.equal(report.removed.length, 3);
    assert.ok(report.removed.includes(target.path));
    for (const descendant of records.slice(1, 3)) {
      await assert.rejects(fs.lstat(descendant.path), { code: "ENOENT" });
      assert.ok(
        (await git(["rev-parse", `refs/heads/${descendant.branch}`], descendant.repo)).trim(),
      );
    }
    await assert.rejects(fs.lstat(target.path), { code: "ENOENT" });
    await assert.rejects(git(["show-ref", "--verify", `refs/heads/${target.branch}`], target.repo));
  }));

const commitIn = async (path) => {
  await git(
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"].concat([
      "commit",
      "--allow-empty",
      "-m",
      "switched work",
    ]),
    path,
  );
  return (await git(["rev-parse", "HEAD"], path)).trim();
};
const remoteDefault = async (target, oid) => {
  await git(["update-ref", "refs/remotes/origin/main", oid], target.repo);
  await git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], target.repo);
};

test("automatic cleanup keeps an unmerged descendant and removes merged trees (#932)", async () =>
  fixture(async (_root, records) => {
    for (const record of [records[0], records[2]]) await remoteDefault(record, record.unmergedOid);
    const unmerged = records[1];
    await remoteDefault(unmerged, unmerged.baseCommit);
    await assert.rejects(
      reapOwnedWorktrees(req(records, { mergedRootPolicy: true, automatic: true })),
      (error) => {
        assert.ok(error instanceof WorktreeReapError);
        assert.deepEqual(
          error.report.blocked.map((row) => row.path),
          [unmerged.path],
        );
        assert.deepEqual(
          new Set(error.report.removed),
          new Set([records[0].path, records[2].path]),
        );
        return true;
      },
    );
    assert.ok((await fs.stat(unmerged.path)).isDirectory());
  }));

test("reap only deletes clean work with no unpushed commits (#1202)", async (t) => {
  for (const scenario of ["pushed", "unpushed", "staged", "unstaged", "untracked"])
    await t.test(scenario, async () =>
      fixture(async (_root, records) => {
        const target = records[0],
          removed = scenario === "pushed",
          dirty = scenario !== "pushed" && scenario !== "unpushed";
        await git(
          ["update-ref", `refs/remotes/origin/${target.branch}`, target.unmergedOid],
          target.repo,
        );
        if (scenario === "unpushed") await commitIn(target.path);
        const head = (await git(["rev-parse", "HEAD"], target.path)).trim();
        if (dirty) {
          const file = scenario === "untracked" ? "unfinished" : "tracked";
          await fs.writeFile(join(target.path, file), "preserve unfinished work\n");
          if (scenario === "staged") await git(["add", file], target.path);
        }
        const request = req(records, {
          mergedRootPolicy: true,
          automatic: true,
          descendants: [],
          ownedSessionIds: [],
        });
        if (dirty) await assert.rejects(reapOwnedWorktrees(request));
        else {
          const report = await reapOwnedWorktrees(request);
          assert.equal(report.removed.includes(target.path), removed);
          assert.equal(
            report.retainedWorktrees?.some((row) => row.path === target.path) ?? false,
            !removed,
          );
        }
        assert.equal(await exists(target.path), !removed);
        if (removed)
          await assert.rejects(
            git(["show-ref", "--verify", `refs/heads/${target.branch}`], target.repo),
          );
        else assert.equal((await git(["rev-parse", target.branch], target.repo)).trim(), head);
      }),
    );
});

test("a clean merged root that switched to a pushed branch is removed", async () =>
  fixture(async (_root, records) => {
    const target = records[0];
    await remoteDefault(target, target.unmergedOid);
    await git(["switch", "-c", "fixture-other"], target.path);
    const head = await commitIn(target.path);
    await git(["update-ref", "refs/remotes/origin/fixture-other", head], target.repo);
    const report = await reapOwnedWorktrees(req(records, { mergedRootPolicy: true }));
    assert.ok(report.removed.includes(target.path));
    await assert.rejects(fs.lstat(target.path), { code: "ENOENT" });
    assert.equal((await git(["rev-parse", "refs/heads/fixture-other"], target.repo)).trim(), head);
  }));

test("a root that switched to an unpushed branch is kept", async () =>
  fixture(async (_root, records) => {
    const target = records[0];
    await remoteDefault(target, target.unmergedOid);
    await git(["switch", "-c", "fixture-local"], target.path);
    await commitIn(target.path);
    await assert.rejects(reapOwnedWorktrees(req(records, { mergedRootPolicy: true })));
    assert.ok((await fs.lstat(target.path)).isDirectory());
  }));

test("a clean pushed but unmerged root and its local branch are removed", async () =>
  fixture(async (_root, records) => {
    const target = records[0];
    await remoteDefault(target, target.baseCommit);
    await git(
      ["update-ref", `refs/remotes/origin/${target.branch}`, target.unmergedOid],
      target.repo,
    );
    const report = await reapOwnedWorktrees(req(records, { mergedRootPolicy: true }));
    assert.ok(report.removed.includes(target.path));
    await assert.rejects(fs.lstat(target.path), { code: "ENOENT" });
    await assert.rejects(git(["show-ref", "--verify", `refs/heads/${target.branch}`], target.repo));
  }));

test("recorded exact PR head ancestry permits a squash-style merged branch reap", async () =>
  fixture(async (_root, records) => {
    const target = records[0];
    await git(["update-ref", "refs/remotes/origin/main", target.baseCommit], target.repo);
    await git(
      ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"],
      target.repo,
    );
    await saveOwnedWorktree({
      ...target,
      completion: {
        version: 1,
        taskId: target.taskId,
        ownerSessionId: target.ownerSessionId,
        decidedBySessionId: actor,
        reason: "PR merged",
        completedAt: new Date().toISOString(),
        branchOid: target.unmergedOid,
        branchName: target.branch,
        phase: "marked",
        mergedPr: {
          goalId: "fixture-goal",
          ref: "example.invalid/org/repo#1",
          repository: "example.invalid/org/repo",
          branch: target.branch,
          head: target.unmergedOid,
        },
      },
    });
    const report = await reapOwnedWorktrees(req(records, { mergedRootPolicy: true }));
    assert.ok(report.removed.includes(target.path));
    await assert.rejects(fs.lstat(target.path), { code: "ENOENT" });
    await assert.rejects(git(["show-ref", "--verify", `refs/heads/${target.branch}`], target.repo));
  }));

test("marked Goal completion reconciles an already removed registered checkout and ref", async () =>
  fixture(async (_root, records) => {
    const target = records[0];
    const completed = {
      ...target,
      released: true,
      completion: {
        version: 1,
        taskId: target.taskId,
        ownerSessionId: target.ownerSessionId,
        decidedBySessionId: actor,
        reason: "PR merged",
        completedAt: new Date().toISOString(),
        branchOid: target.unmergedOid,
        branchName: target.branch,
        phase: "marked",
        mergedPr: {
          goalId: "fixture-goal",
          ref: "example.invalid/org/repo#2",
          repository: "example.invalid/org/repo",
          branch: target.branch,
          head: target.unmergedOid,
        },
      },
    };
    await git(["worktree", "remove", target.path], target.repo);
    await git(["update-ref", "-d", `refs/heads/${target.branch}`, target.unmergedOid], target.repo);
    await saveOwnedWorktree(completed);
    const report = await reapOwnedWorktrees(req(records, { mergedRootPolicy: true }));
    assert.equal(report.blocked.length, 0);
    assert.ok(report.removed.includes(target.path));
    const saved = (await ownedWorktrees(target.ownerSessionId)).find(
      (row) => row.taskId === target.taskId,
    );
    assert.equal(saved.reap?.phase, "cleaned");
  }));

test("authenticated absent root reconciles without removing an unmerged branch", async () => {
  for (const merged of [true, false]) {
    await fixture(async (_root, records) => {
      const target = records[0];
      await saveOwnedWorktree({ ...target, released: true });
      await git(
        ["update-ref", "refs/remotes/origin/main", merged ? target.unmergedOid : target.baseCommit],
        target.repo,
      );
      await git(
        ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"],
        target.repo,
      );
      await git(["worktree", "remove", target.path], target.repo);
      const request = req(records, { mergedRootPolicy: true });
      const host = ownedWorktreeReapHost(
        { ...request.context, sessionManager: { getSessionId: () => actor } },
        request.context.safety,
        undefined,
        undefined,
        request.root,
        request.descendants,
        request.ownedSessionIds,
      );
      const removeForReap = host.removeForReap;
      host.removeForReap = async (...args) => {
        if (args[0] === target.taskId) throw new Error("must not remove an absent checkout");
        return removeForReap(...args);
      };
      const report = await reapOwnedWorktrees(host, request);
      assert.equal(report.blocked.length, 0);
      assert.equal(await exists(target.path), false);
      const saved = (await ownedWorktrees(target.ownerSessionId)).find(
        (row) => row.taskId === target.taskId,
      );
      assert.equal(saved.reap?.phase, "cleaned");
      if (merged)
        await assert.rejects(
          git(["show-ref", "--verify", `refs/heads/${target.branch}`], target.repo),
        );
      else {
        assert.equal(
          (await git(["rev-parse", `refs/heads/${target.branch}`], target.repo)).trim(),
          target.unmergedOid,
        );
        assert.ok(report.retainedWorktrees?.some((row) => row.path === target.path));
      }
    });
  }
});

test("fully absent owned root reconciles twice without filesystem removal", async () =>
  fixture(async (_root, records) => {
    const target = records[0];
    await git(["worktree", "remove", target.path], target.repo);
    await git(["update-ref", "-d", `refs/heads/${target.branch}`, target.unmergedOid], target.repo);
    await saveOwnedWorktree({ ...target, released: true });
    const request = req(records, { mergedRootPolicy: true });
    const host = ownedWorktreeReapHost(
      { ...request.context, sessionManager: { getSessionId: () => actor } },
      request.context.safety,
      undefined,
      undefined,
      request.root,
      request.descendants,
      request.ownedSessionIds,
    );
    const removeForReap = host.removeForReap;
    host.removeForReap = async (...args) => {
      if (args[0] === target.taskId) throw new Error("must not remove an absent checkout");
      return removeForReap(...args);
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const report = await reapOwnedWorktrees(host, request);
      assert.equal(report.blocked.length, 0);
      assert.equal(await exists(target.path), false);
      await assert.rejects(
        git(["show-ref", "--verify", `refs/heads/${target.branch}`], target.repo),
      );
      const saved = (await ownedWorktrees(target.ownerSessionId)).find(
        (row) => row.taskId === target.taskId,
      );
      assert.equal(saved.reap?.phase, "cleaned");
    }
  }));

test("reconcile-only root refuses same-identity checkout reappearance", async () =>
  fixture(async (_root, records) => {
    const target = records[0];
    await saveOwnedWorktree({ ...target, released: true });
    await git(["update-ref", "refs/remotes/origin/main", target.unmergedOid], target.repo);
    await git(
      ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"],
      target.repo,
    );
    await git(["worktree", "remove", target.path], target.repo);
    const request = req(records, { mergedRootPolicy: true });
    const host = ownedWorktreeReapHost(
      { ...request.context, sessionManager: { getSessionId: () => actor } },
      request.context.safety,
      undefined,
      undefined,
      request.root,
      request.descendants,
      request.ownedSessionIds,
    );
    const inspect = host.inspectForReap;
    let rootInspections = 0;
    host.inspectForReap = async (task, reserved, subjectOwner) => {
      if (task === target.taskId && rootInspections++ === 1)
        await git(["worktree", "add", target.path, target.branch], target.repo);
      return inspect(task, reserved, subjectOwner);
    };
    await assert.rejects(reapOwnedWorktrees(host, request));
    assert.equal((await fs.lstat(target.path)).isDirectory(), true);
    assert.equal(
      (await git(["rev-parse", `refs/heads/${target.branch}`], target.repo)).trim(),
      target.unmergedOid,
    );
  }));

test("clean unmerged root reap retains and reports its checkout", async () =>
  fixture(async (_root, records) => {
    const target = records[0];
    await git(["update-ref", "refs/remotes/origin/main", target.baseCommit], target.repo);
    await git(
      ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"],
      target.repo,
    );
    const request = req(records, { mergedRootPolicy: true });
    const report = await reapOwnedWorktrees(request);
    assert.equal(report.retainedWorktrees?.[0]?.path, target.path);
    assert.equal((await fs.lstat(target.path)).isDirectory(), true);
    assert.equal(
      (await git(["show-ref", "--verify", `refs/heads/${target.branch}`], target.repo)).trim()
        .length > 0,
      true,
    );
  }));

test("active or retained descendant does not block clean merged root cleanup", async () => {
  for (const blocker of ["active", "retained"]) {
    await fixture(async (_root, records) => {
      const target = records[0];
      const descendant = records[1];
      await git(["update-ref", "refs/remotes/origin/main", target.unmergedOid], target.repo);
      await git(
        ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"],
        target.repo,
      );
      const request = req(records, {
        mergedRootPolicy: true,
        context: {
          ...req(records).context,
          safety: async (record) => ({
            active: blocker === "active" && record.taskId === descendant.taskId,
            retained: blocker === "retained" && record.taskId === descendant.taskId,
          }),
        },
      });
      await assert.rejects(reapOwnedWorktrees(request), (error) => {
        assert.ok(error.report.blocked.some((row) => row.taskId === descendant.taskId));
        return true;
      });
      await assert.rejects(fs.lstat(target.path), { code: "ENOENT" });
      assert.equal((await fs.lstat(descendant.path)).isDirectory(), true);
      assert.equal(
        (await git(["rev-parse", descendant.branch], descendant.repo)).trim(),
        descendant.unmergedOid,
      );
    });
  }
});

test("dirty default reap refuses without removing changed files", async () =>
  fixture(async (_root, records) => {
    const target = records[0];
    const changed = join(target.path, "partial-change.txt");
    await fs.writeFile(changed, "keep me\n");
    const request = req(records, { mergedRootPolicy: true });
    await assert.rejects(reapOwnedWorktrees(request));
    assert.equal(await fs.readFile(changed, "utf8"), "keep me\n");
    assert.equal((await fs.lstat(target.path)).isDirectory(), true);
  }));

test("explicit reap refuses dirty worktree even without cleanup_worktree", async () =>
  fixture(async (_root, records) => {
    const target = records[0];
    const changed = join(target.path, "partial-change.txt");
    await fs.writeFile(changed, "keep me\n");
    const request = req(records);
    await assert.rejects(reapOwnedWorktrees(request));
    assert.equal(await fs.readFile(changed, "utf8"), "keep me\n");
    assert.equal((await fs.lstat(target.path)).isDirectory(), true);
  }));

test("force reap audits dirty worktree and preserves its changed files", async () =>
  fixture(async (_root, records) => {
    const target = records[0];
    const changed = join(target.path, "partial-change.txt");
    await fs.writeFile(changed, "keep me\n");
    const request = req(records, {
      mergedRootPolicy: true,
      force: true,
      reason: "Preserve the worker's partial work",
    });
    const report = await reapOwnedWorktrees(request);
    assert.equal(report.audited, true);
    const audited = (await ownedWorktrees(target.ownerSessionId)).find(
      (row) => row.taskId === target.taskId,
    );
    assert.equal(audited.reapAudits?.length, 1);
    assert.equal(audited.reapAudits[0].path, target.path);
    assert.equal(await fs.readFile(changed, "utf8"), "keep me\n");
    assert.equal((await fs.lstat(target.path)).isDirectory(), true);
  }));

test("base moving during checkout-removal authorization preserves the owned worktree", async () =>
  fixture(async (_root, records) => {
    const target = records[0];
    await git(["update-ref", "refs/remotes/origin/main", target.unmergedOid], target.repo);
    await git(
      ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"],
      target.repo,
    );
    const request = req(records, { mergedRootPolicy: true });
    let moveBase = true;
    const permissionGuard = async () => {
      if (!moveBase) return;
      moveBase = false;
      await git(["update-ref", "refs/remotes/origin/main", target.baseCommit], target.repo);
    };
    const host = ownedWorktreeCompletionHost(
      { ...request.context, sessionManager: { getSessionId: () => actor } },
      request.context.safety,
      undefined,
      undefined,
      request.root,
      request.descendants,
      request.ownedSessionIds,
      undefined,
      permissionGuard,
    );
    await assert.rejects(reapOwnedWorktrees(host, request));
    assert.equal((await fs.lstat(target.path)).isDirectory(), true);
    assert.equal(
      (await git(["rev-parse", `refs/heads/${target.branch}`], target.repo)).trim(),
      target.unmergedOid,
    );
    await git(["update-ref", "refs/remotes/origin/main", target.unmergedOid], target.repo);
    const report = await reapOwnedWorktrees(host, request);
    assert.equal(report.blocked.length, 0);
    await assert.rejects(fs.lstat(target.path), { code: "ENOENT" });
  }));

test("base moving during branch-delete authorization preserves branch for retry", async () =>
  fixture(async (_root, records) => {
    const target = records[0];
    await git(["update-ref", "refs/remotes/origin/main", target.unmergedOid], target.repo);
    await git(
      ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"],
      target.repo,
    );
    const request = req(records, { mergedRootPolicy: true });
    let moveBase = true;
    const permissionGuard = async () => {
      if (!moveBase) return;
      moveBase = false;
      await git(["update-ref", "refs/remotes/origin/main", target.baseCommit], target.repo);
    };
    const host = ownedWorktreeCompletionHost(
      { ...request.context, sessionManager: { getSessionId: () => actor } },
      request.context.safety,
      undefined,
      undefined,
      request.root,
      request.descendants,
      request.ownedSessionIds,
      undefined,
      async () => {
        if (!(await exists(target.path))) await permissionGuard();
      },
    );
    await assert.rejects(reapOwnedWorktrees(host, request));
    assert.equal(await exists(target.path), false);
    assert.equal(
      (await git(["rev-parse", `refs/heads/${target.branch}`], target.repo)).trim(),
      target.unmergedOid,
    );
    await git(["update-ref", "refs/remotes/origin/main", target.unmergedOid], target.repo);
    const report = await reapOwnedWorktrees(host, request);
    assert.equal(report.blocked.length, 0);
    await assert.rejects(git(["show-ref", "--verify", `refs/heads/${target.branch}`], target.repo));
  }));

test("post-removal branch failure retries safely after branch identity changes", async () =>
  fixture(async (_root, records) => {
    const target = records[0];
    await git(["update-ref", "refs/remotes/origin/main", target.unmergedOid], target.repo);
    await git(
      ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"],
      target.repo,
    );
    const request = req(records, { mergedRootPolicy: true });
    const host = ownedWorktreeReapHost(
      { ...request.context, sessionManager: { getSessionId: () => actor } },
      request.context.safety,
      undefined,
      undefined,
      request.root,
      request.descendants,
      request.ownedSessionIds,
    );
    const deleteBranch = host.deleteBranchForReap;
    host.deleteBranchForReap = async () => {
      throw new Error("fixture branch deletion failure");
    };
    await assert.rejects(reapOwnedWorktrees(host, request));
    assert.equal(await exists(target.path), false);
    assert.equal(
      (await git(["rev-parse", `refs/heads/${target.branch}`], target.repo)).trim(),
      target.unmergedOid,
    );
    await git(["update-ref", `refs/heads/${target.branch}`, target.baseCommit], target.repo);
    host.deleteBranchForReap = deleteBranch;
    await assert.rejects(reapOwnedWorktrees(host, request));
    assert.equal(
      (await git(["rev-parse", `refs/heads/${target.branch}`], target.repo)).trim(),
      target.baseCommit,
    );
  }));

async function exists(path) {
  try {
    await fs.lstat(path);
    return true;
  } catch (error) {
    return error.code !== "ENOENT";
  }
}

test("reap preserves a separate linked harness checkout", async () =>
  fixture(async (root, records) => {
    const harness = join(root, "harness");
    await git(["worktree", "add", "-b", "harness", harness], records[0].repo);
    const originalCwd = process.cwd();
    try {
      process.chdir(harness);
      const request = req(records);
      request.context.cwd = harness;
      const report = await reapOwnedWorktrees(request);
      assert.equal(report.removed.length, 3);
      assert.equal(await fs.readFile(join(harness, "tracked"), "utf8"), "fixture\n");
      assert.equal((await git(["rev-parse", "--show-toplevel"], harness)).trim(), harness);
    } finally {
      process.chdir(originalCwd);
    }
  }));
test("reap accepts NFS device changes for current and legacy identities", async () => {
  await fixture(async (root, records) =>
    withNfsStatfs(root, async () => {
      for (const target of records.slice(0, 3))
        await saveOwnedWorktree({
          ...target,
          physicalIdentity: { ...target.physicalIdentity, dev: "999", fsType: "26985" },
          checkoutIdentity: { ...target.checkoutIdentity, dev: "998", fsType: "26985" },
        });
      assert.equal((await reapOwnedWorktrees(req(records))).removed.length, 3);
    }),
  );
  await fixture(async (root, records) =>
    withNfsStatfs(root, async () => {
      for (const target of records.slice(0, 3)) {
        const { fsType: _fsType, gitDir: _gitDir, ...legacyIdentity } = target.physicalIdentity,
          { checkoutIdentity: _checkoutIdentity, ...legacyRecord } = target;
        await saveOwnedWorktree({
          ...legacyRecord,
          physicalIdentity: { ...legacyIdentity, dev: "999" },
        });
      }
      assert.equal((await reapOwnedWorktrees(req(records))).removed.length, 3);
    }),
  );
});
test("NFS reap intent survives a ref device change on retry", async () =>
  fixture(async (root, records) => {
    for (const target of records.slice(0, 3))
      await saveOwnedWorktree({
        ...target,
        physicalIdentity: { ...target.physicalIdentity, dev: "999", fsType: "26985" },
        checkoutIdentity: { ...target.checkoutIdentity, dev: "998", fsType: "26985" },
      });
    const request = req(records),
      target = records[1],
      refPath = join(target.commonDir, "refs", "heads", target.branch),
      host = ownedWorktreeReapHost(
        {
          ...request.context,
          sessionManager: { getSessionId: () => actor },
        },
        request.context.safety,
        undefined,
        undefined,
        request.root,
        request.descendants,
        request.ownedSessionIds,
      ),
      remove = host.removeForReap;
    let interrupt = true;
    host.removeForReap = async (...args) => {
      if (args[0] === target.taskId && interrupt) {
        interrupt = false;
        throw new Error("fixture interruption after durable intent");
      }
      return remove(...args);
    };
    await assert.rejects(
      withNfsStatfs(root, () =>
        withBranchRefDev(refPath, 73, () => reapOwnedWorktrees(host, request)),
      ),
    );
    assert.equal(
      (await ownedWorktrees(target.ownerSessionId)).find((row) => row.taskId === target.taskId).reap
        .branchFsType,
      "26985",
    );
    const report = await withNfsStatfs(root, () =>
      withBranchRefDev(refPath, 65, () => reapOwnedWorktrees(host, request)),
    );
    assert.equal(report.removed.length, 3);
  }));
test("legacy NFS reap retry refuses a ref change it can't tell from history", async () => {
  await fixture(async (root, records) => {
    const request = req(records),
      target = records[1],
      refPath = join(target.commonDir, "refs", "heads", target.branch),
      host = ownedWorktreeReapHost(
        { ...request.context, sessionManager: { getSessionId: () => actor } },
        request.context.safety,
        undefined,
        undefined,
        request.root,
        request.descendants,
        request.ownedSessionIds,
      ),
      remove = host.removeForReap;
    let interrupt = true;
    host.removeForReap = async (...args) => {
      if (args[0] === target.taskId && interrupt) {
        interrupt = false;
        throw new Error("fixture interruption after durable intent");
      }
      return remove(...args);
    };
    await assert.rejects(withBranchRefDev(refPath, 73, () => reapOwnedWorktrees(host, request)));
    const [record] = await ownedWorktrees(target.ownerSessionId),
      stat = await withBranchRefDev(refPath, 73, () => fs.lstat(refPath)),
      reflog = await fs.readFile(join(target.commonDir, "logs", "refs", "heads", target.branch)),
      { branchFsType: _fsType, branchName: _branchName, ...legacyReap } = record.reap;
    const digest = createHash("sha256")
      .update(`${stat.dev}:${stat.ino}:${stat.birthtimeMs}:${stat.mtimeMs}:${stat.ctimeMs}`)
      .update(reflog)
      .digest("hex");
    await saveOwnedWorktree({
      ...record,
      reap: { ...legacyReap, branchIdentity: digest },
    });
    for (const original of records.slice(0, 3)) {
      const current = (await ownedWorktrees()).find((row) => row.taskId === original.taskId);
      assert.ok(current);
      const {
        fsType: _identityFsType,
        gitDir: _gitDir,
        ...legacyIdentity
      } = current.physicalIdentity;
      await saveOwnedWorktree({
        ...current,
        physicalIdentity: legacyIdentity,
        checkoutIdentity: undefined,
      });
    }
    await withNfsStatfs(root, () =>
      withBranchRefDev(refPath, 65, async () => {
        await assert.rejects(reapOwnedWorktrees(host, request));
        assert.ok(await fs.stat(target.path), "the worktree is kept");
      }),
    );
  });
  await fixture(async (_root, records) => {
    const request = req(records),
      target = records[1],
      refPath = join(target.commonDir, "refs", "heads", target.branch),
      host = ownedWorktreeReapHost(
        { ...request.context, sessionManager: { getSessionId: () => actor } },
        request.context.safety,
        undefined,
        undefined,
        request.root,
        request.descendants,
        request.ownedSessionIds,
      ),
      remove = host.removeForReap;
    let interrupt = true;
    host.removeForReap = async (...args) => {
      if (args[0] === target.taskId && interrupt) {
        interrupt = false;
        throw new Error("fixture interruption after durable intent");
      }
      return remove(...args);
    };
    await assert.rejects(withBranchRefDev(refPath, 73, () => reapOwnedWorktrees(host, request)));
    const [record] = await ownedWorktrees(target.ownerSessionId),
      { branchFsType: _fsType, branchName: _branchName, ...legacyReap } = record.reap;
    await saveOwnedWorktree({ ...record, reap: legacyReap });
    await withBranchRefDev(refPath, 65, async () => {
      await assert.rejects(reapOwnedWorktrees(host, request));
      assert.ok(await fs.stat(target.path));
    });
  });
});
test("local reap refuses a legacy intent without branch history fingerprint", async () =>
  fixture(async (_root, records) => {
    const request = req(records),
      target = records[1],
      refPath = join(target.commonDir, "refs", "heads", target.branch),
      host = interruptedReapHost(request, target);
    await assert.rejects(withBranchRefDev(refPath, 73, () => reapOwnedWorktrees(host, request)));
    const current = (await ownedWorktrees(target.ownerSessionId)).find(
      (row) => row.taskId === target.taskId,
    );
    assert.ok(current?.reap);
    const {
      branchIdentity: _identity,
      branchName: _name,
      branchFsType: _fsType,
      ...legacyReap
    } = current.reap;
    await saveOwnedWorktree({ ...current, reap: legacyReap });
    await withBranchRefDev(refPath, 73, async () => {
      await assert.rejects(reapOwnedWorktrees(host, request));
      assert.ok(await fs.stat(target.path));
    });
  }));
test("legacy NFS reap intent without fingerprint is refused", async () =>
  fixture(async (root, records) => {
    const request = req(records),
      target = records[1],
      refPath = join(target.commonDir, "refs", "heads", target.branch),
      host = interruptedReapHost(request, target);
    await assert.rejects(withBranchRefDev(refPath, 73, () => reapOwnedWorktrees(host, request)));
    const current = (await ownedWorktrees(target.ownerSessionId)).find(
      (row) => row.taskId === target.taskId,
    );
    assert.ok(current?.reap);
    const {
      branchIdentity: _identity,
      branchName: _name,
      branchFsType: _fsType,
      ...legacyReap
    } = current.reap;
    await saveOwnedWorktree({ ...current, reap: legacyReap });
    for (const original of records.slice(0, 3)) {
      const row = (await ownedWorktrees()).find((item) => item.taskId === original.taskId);
      assert.ok(row);
      const { fsType: _fsType, gitDir: _gitDir, ...legacyIdentity } = row.physicalIdentity;
      await saveOwnedWorktree({
        ...row,
        physicalIdentity: legacyIdentity,
        checkoutIdentity: undefined,
      });
    }
    await withNfsStatfs(root, () =>
      withBranchRefDev(refPath, 65, async () => {
        await assert.rejects(reapOwnedWorktrees(host, request));
        assert.ok(await fs.stat(target.path), "the worktree is kept");
      }),
    );
  }));
test("NFS reap intent refuses advance then reset of its branch", async () =>
  fixture(async (root, records) => {
    const request = req(records),
      target = records[1],
      refPath = join(target.commonDir, "refs", "heads", target.branch),
      host = interruptedReapHost(request, target);
    for (const original of records.slice(0, 3))
      await saveOwnedWorktree({
        ...original,
        physicalIdentity: {
          ...original.physicalIdentity,
          dev: "999",
          fsType: "26985",
        },
        checkoutIdentity: {
          ...original.checkoutIdentity,
          dev: "998",
          fsType: "26985",
        },
      });
    const initialOid = target.unmergedOid;
    await assert.rejects(
      withNfsStatfs(root, () =>
        withBranchRefDev(refPath, 73, () => reapOwnedWorktrees(host, request)),
      ),
    );
    assert.equal(
      (await ownedWorktrees(target.ownerSessionId)).find((row) => row.taskId === target.taskId).reap
        .branchOid,
      initialOid,
    );
    await fs.writeFile(join(target.path, "advance-reset"), "temporary commit\n");
    await git(["add", "advance-reset"], target.path);
    await git(["commit", "-m", "advance branch"], target.path);
    await git(["reset", "--hard", initialOid], target.path);
    await withNfsStatfs(root, () =>
      withBranchRefDev(refPath, 65, async () => {
        await assert.rejects(reapOwnedWorktrees(host, request));
        assert.ok(await fs.stat(target.path));
      }),
    );
  }));
test("reap refuses local device changes and replaced physical identities", async () =>
  fixture(async (_root, records) => {
    const target = records[1];
    for (const [field, value] of [
      ["dev", "999"],
      ["ino", "999"],
      ["birthtimeMs", "999"],
      ["gitDir", `${target.path}-different-admin`],
    ]) {
      await saveOwnedWorktree({
        ...target,
        physicalIdentity: { ...target.physicalIdentity, [field]: value },
      });
      await assert.rejects(reapOwnedWorktrees(req(records)));
      await saveOwnedWorktree(target);
    }
    for (const field of ["ino", "birthtimeMs"]) {
      await saveOwnedWorktree({
        ...target,
        checkoutIdentity: { ...target.checkoutIdentity, [field]: "999" },
      });
      await assert.rejects(reapOwnedWorktrees(req(records)));
      await saveOwnedWorktree(target);
    }
    const { fsType: _fsType, gitDir: _gitDir, ...legacyIdentity } = target.physicalIdentity,
      { checkoutIdentity: _checkoutIdentity, ...legacyRecord } = target;
    await saveOwnedWorktree({
      ...legacyRecord,
      physicalIdentity: { ...legacyIdentity, dev: "999" },
    });
    await assert.rejects(reapOwnedWorktrees(req(records)));
    for (const field of ["ino", "birthtimeMs"]) {
      await saveOwnedWorktree({
        ...legacyRecord,
        physicalIdentity: { ...legacyIdentity, [field]: "999" },
      });
      await assert.rejects(reapOwnedWorktrees(req(records)));
    }
  }));
test("reap refuses a replaced checkout that retains its old Git admin pointer", async () =>
  fixture(async (_root, records) => {
    const target = records[1],
      old = `${target.path}-old`,
      gitFile = await fs.readFile(join(target.path, ".git"), "utf8"),
      tracked = await fs.readFile(join(target.path, "tracked"));
    await fs.rename(target.path, old);
    await fs.mkdir(target.path);
    await fs.writeFile(join(target.path, ".git"), gitFile);
    await fs.writeFile(join(target.path, "tracked"), tracked);
    await assert.rejects(reapOwnedWorktrees(req(records)));
    assert.ok(await fs.stat(target.path));
  }));
test("busy coordinator remains an activity blocker for its root checkout", async () =>
  fixture(async (_root, records) => {
    const originalCwd = process.cwd();
    try {
      process.chdir(records[0].path);
      const request = req(records);
      request.context.cwd = records[0].path;
      request.context.isIdle = () => false;
      await assert.rejects(reapOwnedWorktrees(request));
      assert.ok(await fs.stat(records[0].path));
    } finally {
      process.chdir(originalCwd);
    }
  }));
test("reap allows nested empty ignored issue-plan directories", async () =>
  fixture(async (root, records) => {
    const target = records[1],
      ignoreRules = join(root, "fixture-ignore-rules");
    await fs.writeFile(ignoreRules, "issues/plans/\n");
    await git(["config", "core.excludesFile", ignoreRules], target.path);
    await fs.mkdir(join(target.path, "issues", "plans", "nested"), { recursive: true });
    const report = await reapOwnedWorktrees(req(records));
    assert.equal(report.removed.length, 3);
    assert.ok(report.removed.includes(target.path));
    await assert.rejects(fs.stat(target.path), { code: "ENOENT" });
  }));
test("reap removes ignored files and symlinks", async () =>
  fixture(async (root, records) => {
    const target = records[1],
      ignoreRules = join(root, "fixture-ignore-rules"),
      retained = join(target.path, "issues", "plans", "keep");
    await fs.writeFile(ignoreRules, "issues/plans/\n");
    await git(["config", "core.excludesFile", ignoreRules], target.path);
    await fs.mkdir(join(target.path, "issues", "plans"), { recursive: true });
    await fs.writeFile(retained, "ignored\n");
    await fs.symlink("missing-target", join(target.path, "issues", "plans", "link"));
    const report = await reapOwnedWorktrees(req(records));
    assert.equal(report.removed.length, 3);
    await assert.rejects(fs.stat(target.path), { code: "ENOENT" });
  }));
test("empty uninitialized submodule does not block reap", async () =>
  fixture(async (_root, records) => {
    const target = records[1];
    await addUninitializedSubmodule(target.path);
    target.unmergedOid = (await git(["rev-parse", "HEAD"], target.path)).trim();
    const report = await reapOwnedWorktrees(req(records));
    assert.equal(report.removed.length, 3);
    await assert.rejects(fs.stat(target.path), { code: "ENOENT" });
    assert.equal((await git(["rev-parse", target.branch], target.repo)).trim(), target.unmergedOid);
  }));
test("files inside an uninitialized submodule still block reap", async () =>
  fixture(async (_root, records) => {
    const target = records[1];
    await addUninitializedSubmodule(target.path);
    target.unmergedOid = (await git(["rev-parse", "HEAD"], target.path)).trim();
    await fs.writeFile(join(target.path, "submodule", "leftover"), "preserve");
    await assert.rejects(reapOwnedWorktrees(req(records)));
    assert.equal(await fs.readFile(join(target.path, "submodule", "leftover"), "utf8"), "preserve");
  }));
test("reaps authenticated root and nested owner records without deleting branches", async () =>
  fixture(async (_root, records) => {
    const report = await reapOwnedWorktrees(req(records));
    assert.equal(report.removed.length, 3);
    assert.equal(report.scope, "registered-harness-worktrees-only");
    for (const row of records.slice(0, 3)) {
      await assert.rejects(fs.stat(row.path), { code: "ENOENT" });
      assert.equal(
        (await git(["rev-parse", row.branch], row.repo)).trim(),
        row.unmergedOid,
        "worker commit remains on its branch without merge",
      );
      assert.equal(
        (await git(["rev-parse", "main"], row.repo)).trim(),
        row.baseCommit,
        "source branch remains unchanged",
      );
    }
    for (const row of records.slice(3)) {
      assert.ok(await fs.stat(row.path));
      assert.equal(
        (await ownedWorktrees(row.ownerSessionId)).find((item) => item.taskId === row.taskId).reap,
        undefined,
      );
    }
    assert.equal(
      (await ownedWorktrees())
        .filter((row) => records.slice(0, 3).some((target) => row.taskId === target.taskId))
        .every((row) => row.reap.phase === "cleaned"),
      true,
    );
  }));
for (const state of ["removed", "source-directory", "registered", "present"])
  test(`missing source checkout respects target lifecycle guards (${state})`, async () =>
    fixture(async (root, records) => {
      const target = records[1],
        repository = target.repo,
        source = join(root, "source-coordinator");
      await git(["worktree", "add", "-b", "pi/source-coordinator", source], repository);
      await saveOwnedWorktree({ ...target, repo: source });
      // A linked worktree's admin metadata may still resolve the deleted source checkout.
      // Preserve the actual target worktree and its own Git directory for safety inspection.
      const missingTarget = state === "removed" || state === "source-directory";
      if (missingTarget) await git(["worktree", "remove", target.path], repository);
      if (state === "registered") await fs.rm(target.path, { recursive: true });
      await git(["worktree", "remove", source], repository);
      if (state === "source-directory") await fs.mkdir(source);
      const request = req(records);
      if (missingTarget || state === "present") {
        const report = await reapOwnedWorktrees(request);
        assert.equal(report.blocked.length, 0);
        assert.ok(report.removed.includes(target.path));
        const row = (await ownedWorktrees(target.ownerSessionId)).find(
          (record) => record.taskId === target.taskId,
        );
        assert.equal(row.reap.phase, "cleaned");
      } else {
        await assert.rejects(reapOwnedWorktrees(request), (error) => {
          assert.ok(error instanceof WorktreeReapError);
          assert.ok(error.report.blocked.some((record) => record.path === target.path));
          assert.equal(error.report.removed.includes(target.path), false);
          return true;
        });
      }
      assert.equal(
        (await git(["rev-parse", target.branch], repository)).trim(),
        target.unmergedOid,
      );
    }));
test("nested cleanup reconciles after its source coordinator checkout has been removed", async () =>
  fixture(async (root, records) => {
    const parent = records[0],
      path = join(root, "actual-nested-checkout"),
      branch = "pi/actual-nested";
    await git(["worktree", "add", "-b", branch, path], parent.path);
    const admin = (await git(["rev-parse", "--path-format=absolute", "--git-dir"], path)).trim(),
      realAdmin = await fs.realpath(admin),
      stat = await fs.stat(realAdmin),
      adminFs = await fs.statfs(realAdmin),
      checkoutStat = await fs.stat(path),
      checkoutFs = await fs.statfs(path);
    const nested = {
      ...parent,
      ownerSessionId: "actual-nested-owner",
      taskId: taskId("f"),
      childId: childId("f"),
      repo: parent.path,
      path,
      cwd: path,
      branch,
      released: true,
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
    await saveOwnedWorktree(nested);
    const request = req(records, {
      descendants: [
        {
          ownerSessionId: nested.ownerSessionId,
          taskId: nested.taskId,
          childId: nested.childId,
          reaped: true,
          attempt: 1,
        },
      ],
      ownedSessionIds: [nested.ownerSessionId],
    });
    assert.equal((await reapOwnedWorktrees(request)).removed.length, 2);
    await assert.rejects(fs.stat(parent.path), { code: "ENOENT" });
    await assert.rejects(fs.stat(path), { code: "ENOENT" });
    assert.equal(
      (await reapOwnedWorktrees(request)).removed.length,
      2,
      "parent-side replay reconciles the child-side cleanup without the deleted source checkout",
    );
    assert.equal(
      (await git(["rev-parse", branch], parent.repo)).trim(),
      parent.unmergedOid,
      "nested branch preserved",
    );
  }));
test(
  "newer root registry child is refused and force only audits requested/current " + "identity",
  async () =>
    fixture(async (_root, records) => {
      const request = req(records),
        oldRoot = request.root,
        newer = { ...records[0], childId: childId("f"), released: true };
      await saveOwnedWorktree(newer);
      await assert.rejects(reapOwnedWorktrees(request), (error) => {
        assert.ok(
          error instanceof WorktreeReapError,
          `${error?.constructor?.name}: ${error?.message}`,
        );
        const blocked = error.report.blocked.find((item) => item.taskId === records[0].taskId);
        assert.equal(blocked.childId, newer.childId);
        assert.deepEqual(blocked.requestedRoot, oldRoot);
        assert.ok(error.report.remaining.includes(records[0].path));
        return true;
      });
      assert.ok(await fs.stat(records[0].path));
      const forced = await reapOwnedWorktrees({
        ...request,
        force: true,
        reason: "inspect changed root",
      });
      assert.equal(forced.audited, true);
      assert.ok(await fs.stat(records[0].path));
      const audit = (await ownedWorktrees(records[0].ownerSessionId))
        .find((row) => row.taskId === records[0].taskId)
        .reapAudits.at(-1);
      assert.equal(audit.recordedIdentity.childId, newer.childId);
      assert.equal(audit.requestedRoot.childId, oldRoot.childId);
      assert.equal(audit.provenance, "uncertain");
    }),
);
test("dirty, active/unreleased, and absent-attribution records block safely", async () =>
  fixture(async (_root, records) => {
    await fs.writeFile(join(records[1].path, "untracked"), "keep");
    const broken = req(records);
    broken.descendants[0].reaped = false;
    await assert.rejects(reapOwnedWorktrees(broken), (error) => {
      assert.ok(error instanceof WorktreeReapError);
      const { reason: _reason, ...blocked } = error.report.blocked[0];
      assert.deepEqual(blocked, {
        ownerSessionId: records[1].ownerSessionId,
        taskId: records[1].taskId,
        childId: records[1].childId,
        path: records[1].path,
        physicalIdentity: records[1].physicalIdentity,
      });
      assert.equal(error.report.remainingWorktrees.length, 3);
      return true;
    });
    assert.ok(await fs.stat(records[1].path));
    const missing = req(records);
    missing.descendants = [];
    await assert.rejects(reapOwnedWorktrees(missing));
    assert.ok(await fs.stat(records[0].path));
  }));
test("force mode durably audits actual leftover paths and never removes", async () =>
  fixture(async (_root, records) => {
    await fs.writeFile(join(records[1].path, "untracked"), "keep");
    const report = await reapOwnedWorktrees(
      req(records, { force: true, reason: "operator requested evidence" }),
    );
    assert.equal(report.audited, true);
    assert.ok(report.remaining.includes(records[0].path));
    assert.ok(await fs.stat(records[0].path));
    assert.ok(await fs.stat(records[1].path));
    const audit = (await ownedWorktrees())
      .find((row) => row.taskId === records[1].taskId)
      .reapAudits.at(-1);
    assert.equal(audit.reason, "operator requested evidence");
    assert.equal(audit.path, records[1].path);
    assert.equal(audit.actorSessionId, actor);
    assert.deepEqual(audit.root, req(records).root);
  }));
test("audit record size cap fails closed with an actionable error", async () =>
  fixture(async (_root, records) => {
    const audit = {
      at: new Date().toISOString(),
      actorSessionId: actor,
      recordedIdentity: {
        ownerSessionId: records[1].ownerSessionId,
        taskId: records[1].taskId,
        childId: records[1].childId,
      },
      reason: "x".repeat(1000),
      path: records[1].path,
      recordedPhysicalIdentity: records[1].physicalIdentity,
      provenance: "verified",
    };
    await assert.rejects(saveOwnedWorktree({ ...records[1], reapAudits: Array(20).fill(audit) }));
  }));
test("unreasoned force mode is rejected", async () =>
  fixture(async (_root, records) => {
    await assert.rejects(reapOwnedWorktrees(req(records, { force: true })));
    await assert.rejects(
      reapOwnedWorktrees(req(records, { force: true, reason: "x".repeat(1001) })),
    );
  }));
test("force audit appends coordinator identity and records uncertain provenance", async () =>
  fixture(async (_root, records) => {
    const request = req(records, { force: true, reason: "auditable" });
    await reapOwnedWorktrees(request);
    const auditCount = (await ownedWorktrees()).find((item) => item.taskId === records[1].taskId)
      .reapAudits.length;
    await reapOwnedWorktrees(request);
    assert.equal(
      (await ownedWorktrees()).find((item) => item.taskId === records[1].taskId).reapAudits.length,
      auditCount,
      "same durable audit identity is idempotent across retries",
    );
    const second = { ...request, actorSessionId: "second-coordinator" };
    await reapOwnedWorktrees(second);
    let row = (await ownedWorktrees()).find((item) => item.taskId === records[1].taskId);
    assert.deepEqual(
      row.reapAudits.map((audit) => audit.actorSessionId),
      [actor, "second-coordinator"],
    );
    const { physicalIdentity: _missing, ...withoutIdentity } = records[2];
    await saveOwnedWorktree(withoutIdentity);
    await reapOwnedWorktrees(request);
    row = (await ownedWorktrees()).find((item) => item.taskId === records[2].taskId);
    assert.equal(row.reapAudits.at(-1).provenance, "uncertain");
    assert.ok(await fs.stat(records[2].path));
  }));
test(
  "unreadable unrelated process does not block when managed controllers verify no " + "user",
  async () =>
    fixture(async (_root, records) => {
      const stat = fs.stat.bind(fs),
        readlink = fs.readlink.bind(fs),
        pid = "424242";
      let unreadableReads = 0;
      pids.add(pid);
      fs.stat = async (path, ...args) =>
        path === `/proc/${pid}` ? { uid: process.getuid() } : stat(path, ...args);
      fs.readlink = async (path, ...args) => {
        if (path === `/proc/${pid}/cwd`) {
          unreadableReads++;
          throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
        }
        return readlink(path, ...args);
      };
      try {
        const request = req(records);
        request.context.managedWorktreeActivity = async () => false;
        const result = await reapOwnedWorktrees(request);
        assert.equal(result.removed.length, 3);
        assert.equal(
          unreadableReads,
          0,
          "coordinator cleanup must not inspect unrelated host processes",
        );
      } finally {
        fs.stat = stat;
        fs.readlink = readlink;
        pids.delete(pid);
      }
    }),
);
test(
  "tracked active and unavailable managed activity continue to block coordinator " + "reap",
  async () =>
    fixture(async (_root, records) => {
      const active = req(records);
      active.context.managedWorktreeActivity = async (path) => path === records[1].path;
      await assert.rejects(reapOwnedWorktrees(active));
      assert.ok(await fs.stat(records[1].path));
      const unknown = req(records);
      unknown.context.managedWorktreeActivity = async () => {
        throw new Error("Managed worker activity inventory unavailable");
      };
      await assert.rejects(reapOwnedWorktrees(unknown));
      assert.ok(await fs.stat(records[1].path));
    }),
);
test("retention, active OS users, and unowned foreign/sibling owners remain untouched", async () =>
  fixture(async (_root, records) => {
    await saveOwnedWorktree({ ...records[1], retain: true });
    await assert.rejects(reapOwnedWorktrees(req(records)));
    for (const foreign of records.slice(3)) {
      assert.ok(await fs.stat(foreign.path));
      assert.equal(
        (await ownedWorktrees(foreign.ownerSessionId)).find((row) => row.taskId === foreign.taskId)
          .reap,
        undefined,
      );
    }
    await saveOwnedWorktree({ ...records[1], retain: false });
    const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
      cwd: records[1].path,
      stdio: "ignore",
    });
    await new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    pids.add(String(child.pid));
    try {
      await assert.rejects(reapOwnedWorktrees(req(records)));
      assert.ok(await fs.stat(records[1].path));
    } finally {
      pids.delete(String(child.pid));
      child.kill();
      await new Promise((resolve) => child.once("close", resolve));
    }
  }));
test(
  "existing guarded completion removal is recognized without branch or marker " + "mutation",
  async () =>
    fixture(async (_root, records) => {
      const row = { ...records[0], released: true };
      await saveOwnedWorktree(row);
      const ctx = {
        cwd: process.cwd(),
        sessionManager: { getSessionId: () => row.ownerSessionId },
        isIdle: () => true,
        hasPendingMessages: () => false,
      };
      const completionHost = ownedWorktreeCompletionHost(ctx, async () => ({
        active: false,
        retained: false,
      }));
      await markWorktreeComplete(completionHost, row.taskId, "fixture completion reviewed");
      await cleanupCompletedWorktree(completionHost, row.taskId);
      assert.equal(
        (await ownedWorktrees(row.ownerSessionId)).find((item) => item.taskId === row.taskId)
          .completion.phase,
        "cleaned",
      );
      assert.equal((await git(["branch", "--list", row.branch], row.repo)).trim(), "");
      const report = await reapOwnedWorktrees(req(records));
      assert.equal(report.removed.length, 3);
      const after = (await ownedWorktrees(row.ownerSessionId)).find(
        (item) => item.taskId === row.taskId,
      );
      assert.equal(after.completion.phase, "cleaned");
      assert.equal(after.reap.phase, "cleaned");
    }),
);
test("reap reconciles a marked completion with a missing path and retains its branch", async () =>
  fixture(async (_root, records) => {
    const row = { ...records[0], released: true };
    await saveOwnedWorktree(row);
    const ctx = {
      cwd: process.cwd(),
      sessionManager: { getSessionId: () => row.ownerSessionId },
      isIdle: () => true,
      hasPendingMessages: () => false,
    };
    const completionHost = ownedWorktreeCompletionHost(ctx, async () => ({
      active: false,
      retained: false,
    }));
    await markWorktreeComplete(completionHost, row.taskId, "fixture completion reviewed");
    await git(["worktree", "remove", row.path], row.repo);
    const report = await reapOwnedWorktrees(req(records));
    assert.equal(report.removed.length, 3);
    const after = (await ownedWorktrees(row.ownerSessionId)).find(
      (item) => item.taskId === row.taskId,
    );
    assert.equal(after.completion.phase, "marked");
    assert.equal(after.reap.phase, "cleaned");
    assert.equal((await git(["rev-parse", row.branch], row.repo)).trim(), row.unmergedOid);
  }));
test("merged-PR completion adopts a durable guarded reap after the worktree is removed", async () =>
  fixture(async (_root, records) => {
    const target = records[1];
    await reapOwnedWorktrees(req(records));
    const reaped = (await ownedWorktrees(target.ownerSessionId)).find(
      (row) => row.taskId === target.taskId,
    );
    assert.equal(reaped.reap.phase, "cleaned");
    assert.equal(await fs.stat(target.path).catch((error) => error.code), "ENOENT");

    const context = {
      cwd: process.cwd(),
      sessionManager: { getSessionId: () => target.ownerSessionId },
      isIdle: () => true,
      hasPendingMessages: () => false,
    };
    const previousSubagents = harnessReadOnly.subagents;
    Object.assign(harnessReadOnly, {
      protocol: 1,
      subagents: {
        protocol: 1,
        sessionId: target.ownerSessionId,
        list: async () => ({
          protocol: 1,
          state: "available",
          sessionId: target.ownerSessionId,
          items: [
            {
              taskId: target.taskId,
              childId: target.childId,
              attempt: 1,
              runtimeId: "fixture-runtime",
            },
          ],
          lastUpdated: null,
          stale: true,
        }),
        sessionSource: async () => ({
          taskId: target.taskId,
          childId: target.childId,
          groupId: "fixture-group",
          attempt: 1,
          runtimeId: "fixture-runtime",
          sessionFile: "/fixture/session.jsonl",
          cwd: target.path,
          status: "completed",
          reaped: true,
        }),
      },
    });
    try {
      const completionHost = ownedWorktreeCompletionHost(context, (record) =>
        currentOwnerWorktreeSafety(context, record),
      );
      const marker = await markWorktreeComplete(
        completionHost,
        target.taskId,
        "PR merged: https://example.invalid/repo/pull/1",
      );
      assert.equal(marker.branchOid, reaped.reap.branchOid);
      assert.equal(marker.branchIdentity, reaped.reap.branchIdentity);
      assert.equal(marker.branchName, reaped.reap.branchName);
      assert.equal(marker.branchFsType, reaped.reap.branchFsType);
      assert.equal(
        (await cleanupCompletedWorktree(completionHost, target.taskId)).phase,
        "cleaned",
      );
      assert.equal((await git(["branch", "--list", target.branch], target.repo)).trim(), "");
    } finally {
      harnessReadOnly.subagents = previousSubagents;
    }
  }));
test("marked completion reconciles an externally removed path and branch", async () =>
  fixture(async (_root, records) => {
    const row = { ...records[0], released: true };
    await saveOwnedWorktree(row);
    const context = {
      cwd: process.cwd(),
      sessionManager: { getSessionId: () => row.ownerSessionId },
      isIdle: () => true,
      hasPendingMessages: () => false,
    };
    const completionHost = ownedWorktreeCompletionHost(context, async () => ({
      active: false,
      retained: false,
    }));
    await markWorktreeComplete(completionHost, row.taskId, "fixture completion reviewed");
    await git(["worktree", "remove", row.path], row.repo);
    await git(["update-ref", "-d", `refs/heads/${row.branch}`, row.unmergedOid], row.repo);
    const report = await reapOwnedWorktrees(req(records));
    assert.equal(report.removed.length, 3);
    assert.equal(
      (await ownedWorktrees(row.ownerSessionId)).find((item) => item.taskId === row.taskId).reap
        .phase,
      "cleaned",
    );
    assert.equal((await git(["branch", "--list", row.branch], row.repo)).trim(), "");
  }));
test("cleaned phase refuses a reused worktree path", async () =>
  fixture(async (_root, records) => {
    const request = req(records);
    await reapOwnedWorktrees(request);
    await assert.rejects(
      provisionWorktrees(
        [
          {
            taskId: records[1].taskId,
            childId: records[1].childId,
            spec: { task: "resume", cwd: records[1].cwd, worktree: {} },
          },
        ],
        records[1].ownerSessionId,
        undefined,
        () => true,
        true,
      ),
    );
    await fs.mkdir(records[1].path);
    await assert.rejects(reapOwnedWorktrees(request));
    assert.ok(await fs.stat(records[1].path));
  }));
test("normal cleanup preserves the durable force audit", async () =>
  fixture(async (_root, records) => {
    const request = req(records);
    await reapOwnedWorktrees({ ...request, force: true, reason: "review leftovers" });
    await reapOwnedWorktrees(request);
    const row = (await ownedWorktrees()).find((item) => item.taskId === records[1].taskId);
    assert.equal(row.reap.phase, "cleaned");
    assert.equal(row.reapAudits.at(-1).reason, "review leftovers");
  }));
test(
  "new attributable inventory during cleanup is retained and requires " + "reconciliation",
  async () =>
    fixture(async (root, records) => {
      const request = req(records);
      const ctx = { ...request.context, sessionManager: { getSessionId: () => actor } };
      const host = ownedWorktreeReapHost(
        ctx,
        request.context.safety,
        undefined,
        undefined,
        request.root,
        request.descendants,
        request.ownedSessionIds,
      );
      const remove = host.removeForReap,
        path = join(root, "late-tree");
      host.removeForReap = async (...args) => {
        await remove(...args);
        if (args[0] !== request.root.taskId) return;
        await git(["worktree", "add", "-b", "pi/late-tree", path], records[1].repo);
        const stat = await fs.stat(
          (await git(["rev-parse", "--path-format=absolute", "--git-dir"], path)).trim(),
        );
        await saveOwnedWorktree({
          ...records[1],
          taskId: taskId("f"),
          childId: childId("f"),
          path,
          cwd: path,
          branch: "pi/late-tree",
          physicalIdentity: {
            dev: String(stat.dev),
            ino: String(stat.ino),
            birthtimeMs: String(stat.birthtimeMs),
          },
        });
      };
      await assert.rejects(reapOwnedWorktrees(host, request));
      assert.ok(await fs.stat(path));
      assert.equal(
        (await ownedWorktrees()).find((row) => row.taskId === taskId("f")).reap,
        undefined,
      );
    }),
);

test("partial cleanup retries a cleaned branch after a ref lock and dirty path", async () =>
  fixture(async (_root, records) => {
    const target = records[1],
      request = req(records);
    request.descendants[0].mergedRootPolicy = true;
    await remoteDefault(target, target.unmergedOid);
    const lock = join(target.commonDir, "refs", "heads", `${target.branch}.lock`);
    await fs.writeFile(lock, "");
    await fs.writeFile(join(records[2].path, "dirty"), "keep");
    await assert.rejects(reapOwnedWorktrees(request), (error) => {
      assert.ok(error instanceof WorktreeReapError);
      return true;
    });
    assert.equal(
      (await ownedWorktrees()).find((row) => row.taskId === records[1].taskId).reap.phase,
      "cleaned",
    );
    assert.equal(await exists(target.path), false);
    assert.ok(await fs.stat(records[2].path));
    await assert.rejects(fs.stat(records[0].path), { code: "ENOENT" });
    await fs.unlink(lock);
    await fs.rm(join(records[2].path, "dirty"));
    const report = await reapOwnedWorktrees(request);
    assert.equal(report.removed.length, 3);
    await assert.rejects(git(["show-ref", "--verify", `refs/heads/${target.branch}`], target.repo));
    assert.ok(
      (await ownedWorktrees()).find((row) => row.taskId === records[0].taskId).reap.phase ===
        "cleaned",
    );
  }));
test("arbitrary ignored output is removable and untracked work remains protected", async () =>
  fixture(async (_root, records) => {
    const target = records[1];
    await fs.appendFile(join(target.commonDir, "info", "exclude"), "\ncustom-output/\n");
    await fs.mkdir(join(target.path, "custom-output", "debug"), { recursive: true });
    await fs.writeFile(join(target.path, "custom-output", "debug", "artifact"), "ignored\n");
    const status = await git(
      ["status", "--porcelain=v1", "--untracked-files=all", "--ignored=matching"],
      target.path,
    );
    assert.ok(status.includes("!! custom-output/"));
    const protectedTarget = records[2];
    await fs.writeFile(join(protectedTarget.path, "untracked"), "keep\n");
    await assert.rejects(reapOwnedWorktrees(req(records)));
    assert.equal(await fs.readFile(join(protectedTarget.path, "untracked"), "utf8"), "keep\n");
    await fs.rm(join(protectedTarget.path, "untracked"));
    const report = await reapOwnedWorktrees(req(records));
    assert.equal(report.removed.length, 3);
    await assert.rejects(fs.stat(target.path), { code: "ENOENT" });
    await assert.rejects(fs.stat(protectedTarget.path), { code: "ENOENT" });
  }));
test("untracked Python bytecode remains protected like other untracked files", async () =>
  fixture(async (_root, records) => {
    const target = records[1];
    const bytecode = join(target.path, "pkg", "__pycache__", "module.pyc");
    await fs.mkdir(join(target.path, "pkg", "__pycache__"), { recursive: true });
    await fs.writeFile(bytecode, "bytecode");
    await assert.rejects(reapOwnedWorktrees(req(records)));
    assert.equal(await fs.readFile(bytecode, "utf8"), "bytecode");
    await fs.rm(bytecode);
    const report = await reapOwnedWorktrees(req(records));
    assert.equal(report.removed.length, 3);
  }));
test(
  "reap reconciles a missing unstarted path and retains its branch " + "after Git deregisters it",
  async () =>
    fixture(async (_root, records) => {
      const root = records[0];
      await git(["worktree", "remove", root.path], root.repo);
      const worktrees = await git(["worktree", "list", "--porcelain"], root.repo);
      assert.equal(worktrees.includes(root.path), false);
      assert.equal((await reapOwnedWorktrees(req(records))).removed.length, 3);
      assert.equal(
        (await ownedWorktrees(root.ownerSessionId)).find((row) => row.taskId === root.taskId).reap
          .phase,
        "cleaned",
      );
      assert.equal((await git(["rev-parse", root.branch], root.repo)).trim(), root.unmergedOid);
      await git(["cat-file", "-e", `${root.unmergedOid}^{commit}`], root.repo);
    }),
);
test("missing paths still listed by Git remain protected", async () =>
  fixture(async (_root, records) => {
    const row = records[0];
    await fs.rm(row.path, { recursive: true });
    const listed = await git(["worktree", "list", "--porcelain"], row.repo);
    assert.equal(listed.includes(row.path), true);
    await assert.rejects(reapOwnedWorktrees(req(records)));
    assert.equal((await git(["rev-parse", row.branch], row.repo)).trim(), row.unmergedOid);
    assert.equal(
      (await ownedWorktrees(row.ownerSessionId)).find((item) => item.taskId === row.taskId).reap,
      undefined,
    );
  }));
test("orphan registry row with an existing checkout blocks without marker or removal", async () =>
  fixture(async (_root, records) => {
    const row = records[1];
    const dirty = join(row.path, "keep-me");
    await fs.writeFile(dirty, "preserve\n");
    const request = {
      actorSessionId: row.ownerSessionId,
      root: undefined,
      descendants: [],
      ownedSessionIds: [row.ownerSessionId],
      context: {
        cwd: process.cwd(),
        isIdle: () => true,
        hasPendingMessages: () => false,
        safety: async () => ({ active: false, retained: false }),
        managedWorktreeActivity: async () => false,
      },
    };
    await assert.rejects(reapOwnedWorktrees(request));
    assert.equal(await fs.readFile(dirty, "utf8"), "preserve\n");
    assert.equal(
      (await ownedWorktrees(row.ownerSessionId)).find((item) => item.taskId === row.taskId).reap,
      undefined,
    );
    assert.equal(
      (await git(["worktree", "list", "--porcelain"], row.repo)).includes(row.path),
      true,
    );
  }));
test("orphan registry row with missing path but Git registration blocks", async () =>
  fixture(async (_root, records) => {
    const row = records[1];
    await fs.rm(row.path, { recursive: true });
    const request = {
      actorSessionId: row.ownerSessionId,
      root: undefined,
      descendants: [],
      ownedSessionIds: [row.ownerSessionId],
      context: {
        cwd: process.cwd(),
        isIdle: () => true,
        hasPendingMessages: () => false,
        safety: async () => ({ active: false, retained: false }),
        managedWorktreeActivity: async () => false,
      },
    };
    await assert.rejects(reapOwnedWorktrees(request));
    assert.equal(
      (await git(["worktree", "list", "--porcelain"], row.repo)).includes(row.path),
      true,
    );
    assert.equal(
      (await ownedWorktrees(row.ownerSessionId)).find((item) => item.taskId === row.taskId).reap,
      undefined,
    );
  }));
test("foreign actor cannot reconcile a missing owner registry row", async () =>
  fixture(async (_root, records) => {
    const row = records[1];
    await git(["worktree", "remove", row.path], row.repo);
    const request = {
      actorSessionId: "foreign-actor",
      root: undefined,
      descendants: [],
      ownedSessionIds: [row.ownerSessionId],
      context: {
        cwd: process.cwd(),
        isIdle: () => true,
        hasPendingMessages: () => false,
        safety: async () => ({ active: false, retained: false }),
        managedWorktreeActivity: async () => false,
      },
    };
    await assert.rejects(reapOwnedWorktrees(request));
    assert.equal(
      (await ownedWorktrees(row.ownerSessionId)).find((item) => item.taskId === row.taskId).reap,
      undefined,
    );
    assert.equal((await git(["rev-parse", row.branch], row.repo)).trim(), row.unmergedOid);
  }));
test(
  "owner reconciles an already-removed registry row " + "only after path and Git deregistration",
  async () =>
    fixture(async (_root, records) => {
      const row = records[1];
      await git(["worktree", "remove", row.path], row.repo);
      const listed = await git(["worktree", "list", "--porcelain"], row.repo);
      assert.equal(listed.includes(row.path), false);
      const request = {
        actorSessionId: row.ownerSessionId,
        root: undefined,
        descendants: [],
        ownedSessionIds: [row.ownerSessionId],
        context: {
          cwd: process.cwd(),
          isIdle: () => true,
          hasPendingMessages: () => false,
          safety: async () => ({ active: false, retained: false }),
          managedWorktreeActivity: async () => false,
        },
      };
      const report = await reapOwnedWorktrees(request);
      assert.deepEqual(report.removed, [row.path]);
      assert.equal(
        (await ownedWorktrees(row.ownerSessionId)).find((item) => item.taskId === row.taskId).reap
          .phase,
        "cleaned",
      );
      await assert.rejects(fs.stat(row.path), { code: "ENOENT" });
    }),
);
test("reap reconciles a missing path after Git deregisters it and preserves its branch", async () =>
  fixture(async (_root, records) => {
    const request = req(records);
    const safety = request.context.safety;
    const context = {
      cwd: request.context.cwd,
      isIdle: request.context.isIdle,
      hasPendingMessages: request.context.hasPendingMessages,
      sessionManager: { getSessionId: () => actor },
    };
    const host = ownedWorktreeReapHost(
      context,
      safety,
      undefined,
      undefined,
      request.root,
      request.descendants,
      request.ownedSessionIds,
    );
    const remove = host.removeForReap;
    let interrupt = true;
    host.removeForReap = async (...args) => {
      await remove(...args);
      if (interrupt) {
        interrupt = false;
        throw new Error("simulated interruption after Git removal");
      }
    };
    await assert.rejects(reapOwnedWorktrees(host, request));
    const root = records[1];
    const listed = await git(["worktree", "list", "--porcelain"], root.repo);
    assert.equal(listed.includes(root.path), false);
    assert.equal((await reapOwnedWorktrees(request)).removed.length, 3);
    assert.equal((await git(["rev-parse", root.branch], root.repo)).trim(), root.unmergedOid);
    assert.equal(
      (await ownedWorktrees(root.ownerSessionId)).find((row) => row.taskId === root.taskId).reap
        .phase,
      "cleaned",
    );
  }));
test("recovery handles physical removal before the durable phase save", async () =>
  fixture(async (_root, records) => {
    const request = req(records),
      safety = request.context.safety;
    const ctx = {
      cwd: request.context.cwd,
      isIdle: request.context.isIdle,
      hasPendingMessages: request.context.hasPendingMessages,
      sessionManager: { getSessionId: () => actor },
    };
    const host = ownedWorktreeReapHost(
      ctx,
      safety,
      undefined,
      undefined,
      request.root,
      request.descendants,
      request.ownedSessionIds,
    );
    const remove = host.removeForReap;
    let interrupt = true;
    host.removeForReap = async (...args) => {
      await remove(...args);
      if (interrupt) {
        interrupt = false;
        throw new Error("simulated post-remove interruption");
      }
    };
    await assert.rejects(reapOwnedWorktrees(host, request));
    assert.equal(
      (await ownedWorktrees()).find((row) => row.taskId === records[1].taskId).reap.phase,
      "intent",
    );
    const report = await reapOwnedWorktrees(request);
    assert.equal(report.removed.length, 3);
    assert.ok((await git(["branch", "--list", records[1].branch], records[1].repo)).trim());
  }));
