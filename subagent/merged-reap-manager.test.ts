import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  stat,
  statfs,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { TuiNativeManager } from "./tui-native.ts";
import { ownedWorktree, saveOwnedWorktree } from "../shared/subagent-worktrees.ts";
import { HARNESS_READONLY_KEY } from "../shared/harness-readonly.ts";

const owner = "merged-reap-manager-owner";
const childId = `subagent-child-${"a".repeat(24)}`;
const taskId = `subagent-task-${"b".repeat(24)}`;
const changedName = "manager-dirty-change.txt";

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

async function dirtyRootFixture() {
  const root = await mkdtemp(join(tmpdir(), "merged-reap-manager-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = join(root, "agent");
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const previousRegistry = (globalThis as any)[HARNESS_READONLY_KEY];
  const repo = join(root, "repo");
  const checkout = join(root, "checkout");
  await mkdir(repo);
  git(["init", "-b", "main"], repo);
  git(["config", "user.email", "fixture@example.invalid"], repo);
  git(["config", "user.name", "Fixture"], repo);
  await writeFile(join(repo, "tracked.txt"), "base\n");
  git(["add", "tracked.txt"], repo);
  git(["commit", "-m", "base"], repo);
  git(["worktree", "add", "-b", "pi/manager-dirty", checkout], repo);
  const commonDir = git(["rev-parse", "--path-format=absolute", "--git-common-dir"], repo);
  const adminDir = await realpath(
    git(["rev-parse", "--path-format=absolute", "--git-dir"], checkout),
  );
  const admin = await stat(adminDir);
  const adminFs = await statfs(adminDir);
  const worktree = await stat(checkout);
  const checkoutFs = await statfs(checkout);
  const baseCommit = git(["rev-parse", "HEAD"], checkout);
  await writeFile(join(checkout, changedName), "keep this dirty file\n");
  const record = {
    version: 1 as const,
    ownerSessionId: owner,
    taskId,
    childId,
    title: "dirty manager fixture",
    repo,
    commonDir,
    path: checkout,
    cwd: checkout,
    branch: "pi/manager-dirty",
    baseCommit,
    includedChanges: false,
    createdAt: new Date().toISOString(),
    released: false,
    state: "ready" as const,
    physicalIdentity: {
      dev: String(admin.dev),
      ino: String(admin.ino),
      birthtimeMs: String(admin.birthtimeMs),
      fsType: String(adminFs.type),
      gitDir: adminDir,
    },
    checkoutIdentity: {
      dev: String(worktree.dev),
      ino: String(worktree.ino),
      birthtimeMs: String(worktree.birthtimeMs),
      fsType: String(checkoutFs.type),
    },
  };
  await saveOwnedWorktree(record);
  (globalThis as any)[HARNESS_READONLY_KEY] = {
    protocol: 1,
    subagents: {
      protocol: 1,
      sessionId: owner,
      list: async () => ({
        protocol: 1,
        state: "available",
        sessionId: owner,
        items: [
          {
            taskId,
            childId,
            groupId: `subagent-job-${"c".repeat(24)}`,
            runtimeId: "fixture",
            attempt: 1,
            status: "completed",
            reaped: false,
            title: "dirty manager fixture",
            lastUpdated: new Date().toISOString(),
            stale: false,
          },
        ],
        lastUpdated: new Date().toISOString(),
        stale: false,
      }),
      sessionSource: async () => ({
        taskId,
        childId,
        groupId: `subagent-job-${"c".repeat(24)}`,
        attempt: 1,
        runtimeId: "fixture",
        sessionFile: join(root, "session.jsonl"),
        status: "completed",
        reaped: false,
        cwd: checkout,
      }),
    },
  };
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => false,
    16,
  );
  manager.owner = owner;
  manager.notify = () => true;
  // The actual worktree host and dirty/ownership checks remain in use. Only native
  // process activity is injected because this fixture has no running worker process.
  manager.worktreeReapActivity = async () => false;
  manager.observe = async () => {};
  manager.observeDescendants = async () => [];
  manager.exitFinishedWorker = async () => {};
  const child: any = {
    childId,
    taskId,
    attempt: 1,
    operatorCapability: "e".repeat(64),
    directory: join(root, "workers", "d".repeat(24)),
    spec: {
      task: "manager dirty root fixture",
      cwd: checkout,
      worktreeInfo: {
        path: checkout,
        branch: "pi/manager-dirty",
        baseCommit,
        includedChanges: false,
      },
    },
    state: "completed",
    exited: true,
    started: false,
    reaped: false,
  };
  const group: any = {
    version: 1,
    id: `subagent-job-${"c".repeat(24)}`,
    owner,
    mode: "single",
    createdAt: new Date().toISOString(),
    background: true,
    children: [child],
  };
  manager.groups.set(group.id, group);
  manager.save(group);
  manager.completionDelivered = () => true;
  const cleanup = async () => {
    await manager.shutdown(false);
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousRegistry === undefined) delete (globalThis as any)[HARNESS_READONLY_KEY];
    else (globalThis as any)[HARNESS_READONLY_KEY] = previousRegistry;
    await rm(root, { recursive: true, force: true });
  };
  return { root, checkout, manager, group, child, cleanup };
}

async function assertDirtyRootRetained(f: Awaited<ReturnType<typeof dirtyRootFixture>>) {
  assert.equal(f.child.reaped, true);
  assert.equal(
    (f.manager.publicGroup(f.group).children as any[]).some(
      (listed) => listed.child_id === childId && listed.reaped === true,
    ),
    true,
    "the retained record records successful worker retirement",
  );
  assert.equal(await readFile(join(f.checkout, changedName), "utf8"), "keep this dirty file\n");
  assert.ok((await stat(f.checkout)).isDirectory());
}

test("automatic manager reap keeps a dirty owned root and reports it (#932)", async () => {
  const f = await dirtyRootFixture();
  const notices: any[] = [];
  f.manager.notify = (notice: any) => {
    notices.push(notice);
    return true;
  };
  try {
    await f.manager.refresh(owner);
    await Promise.allSettled([...f.manager.reapFlights]);
    assert.equal(f.child.reaped, true);
    assert.equal(await readFile(join(f.checkout, changedName), "utf8"), "keep this dirty file\n");
    assert.ok((await stat(f.checkout)).isDirectory());
    assert.equal(f.child.worktreeCleanup.retainedWorktrees[0].path, f.checkout);
    assert.ok(notices.some((notice) => notice.message?.includes(f.checkout)));
  } finally {
    await f.cleanup();
  }
});

test("automatic reap keeps unfinished checkout and Goal evidence (#932)", async () => {
  for (const state of ["partial", "blocked", "checkpointed"]) {
    const f = await dirtyRootFixture();
    f.child.lastOutcome = { version: 1, state, summary: "Continue from saved work" };
    f.child.spec.assignedGoal = { entryId: "saved-goal" };
    f.child.assignedGoalStatus = "paused";
    f.child.workerSessionId = "saved-coordinator-session";
    const evidence = JSON.stringify([f.child.spec.assignedGoal, f.child.lastOutcome]);
    const notices: any[] = [];
    f.manager.notify = (notice: any) => {
      notices.push(notice);
      return true;
    };
    try {
      await rm(join(f.checkout, changedName));
      await f.manager.refresh(owner);
      await Promise.allSettled([...f.manager.reapFlights]);
      assert.equal(f.child.reaped, true);
      assert.ok((await stat(f.checkout)).isDirectory());
      assert.equal(f.child.worktreeCleanup.retainedWorktrees[0].path, f.checkout);
      assert.ok(f.child.worktreeCleanup.retainedWorktrees[0].reason.includes(state));
      assert.equal(JSON.stringify([f.child.spec.assignedGoal, f.child.lastOutcome]), evidence);
      assert.ok(notices.some((notice) => notice.message?.includes(f.checkout)));
    } finally {
      await f.cleanup();
    }
  }
});

test("automatic reap quietly reconciles worktrees removed out of band (#959)", async () => {
  for (const variant of [
    "unfinished",
    "missing-record",
    "stale-root",
    "stale-retained",
    "pruned",
    "branch-only",
  ]) {
    const f = await dirtyRootFixture();
    const notices: any[] = [];
    const lstat = fs.lstat;
    f.manager.notify = (notice: any) => {
      notices.push(notice);
      return true;
    };
    if (variant !== "branch-only")
      f.child.lastOutcome = { version: 1, state: "checkpointed", summary: "Saved work" };
    const record = (await ownedWorktree(owner, taskId))!;
    const file = join(
      f.root,
      "agent",
      "state",
      "subagent-worktrees-v1",
      `${createHash("sha256").update(`${owner}\0${taskId}`).digest("hex")}.json`,
    );
    try {
      await rm(join(f.checkout, changedName));
      git(["worktree", "remove", f.checkout], record.repo);
      if (variant === "missing-record") await rm(file);
      if (variant.startsWith("stale"))
        await saveOwnedWorktree({
          ...record,
          childId: `subagent-child-${"f".repeat(24)}`,
          released: variant === "stale-retained",
          ...(variant === "stale-retained" ? { retain: true } : {}),
        });
      if (variant === "pruned")
        fs.lstat = (async (...args: Parameters<typeof fs.lstat>) => {
          if (args[0] === file) {
            fs.lstat = lstat;
            await rm(file);
          }
          return lstat(...args);
        }) as typeof fs.lstat;
      await f.manager.refresh(owner);
      await Promise.allSettled([...f.manager.reapFlights]);
      assert.equal(f.child.reaped, true, variant);
      assert.deepEqual(f.child.worktreeCleanup.blocked, [], variant);
      assert.deepEqual(f.child.worktreeCleanup.remaining, [], variant);
      if (variant === "branch-only") {
        assert.equal(f.child.worktreeCleanup.retainedWorktrees.length, 1);
        assert.equal(f.child.worktreeCleanup.retainedWorktrees[0].path, f.checkout);
        const listed = f.manager.publicGroup(f.group).children[0];
        assert.deepEqual(listed.worktree_cleanup, f.child.worktreeCleanup);
      } else assert.deepEqual(f.child.worktreeCleanup.retainedWorktrees ?? [], [], variant);
      assert.deepEqual(f.child.worktreeCleanup.retainedParentWorktrees, [], variant);
      assert.deepEqual(f.child.worktreeCleanup.removed, [f.checkout], variant);
      assert.equal(
        notices.some((notice) => notice.wake_parent === true),
        false,
        variant,
      );
      await assert.rejects(stat(f.checkout), { code: "ENOENT" });
      assert.equal(git(["rev-parse", record.branch], record.repo), record.baseCommit);
    } finally {
      fs.lstat = lstat;
      await f.cleanup();
    }
  }
});

test("plain manager reap keeps a dirty owned root and retires the worker", async () => {
  const f = await dirtyRootFixture();
  f.manager.completionDelivered = () => false;
  try {
    const result = await f.manager.operation({ operation: "reap", job_id: f.group.id }, owner);
    await assertDirtyRootRetained(f);
    const kept = result.details.worktree_cleanup[0].retainedWorktrees;
    assert.equal(kept[0].path, f.checkout);
    assert.ok(kept[0].reason.includes(changedName));
    assert.ok(result.content[0].text.includes(changedName));
  } finally {
    await f.cleanup();
  }
});

test("finished dead workers can reap after one checkout was removed by hand", async () => {
  const f = await dirtyRootFixture();
  try {
    await rm(join(f.checkout, changedName));
    const record = (await ownedWorktree(owner, taskId))!;
    const checkout = join(f.root, "peer-checkout");
    const branch = "pi/missing-peer";
    git(["worktree", "add", "-b", branch, checkout], record.repo);
    const adminDir = await realpath(
      git(["rev-parse", "--path-format=absolute", "--git-dir"], checkout),
    );
    const admin = await stat(adminDir);
    const adminFs = await statfs(adminDir);
    const tree = await stat(checkout);
    const treeFs = await statfs(checkout);
    const peer = {
      ...f.child,
      taskId: `subagent-task-${"f".repeat(24)}`,
      childId: `subagent-child-${"f".repeat(24)}`,
      directory: join(f.root, "workers", "f".repeat(24)),
      spec: { task: "missing peer", cwd: checkout, cleanupWorktreesOnReap: true },
      activityCwd: checkout,
      started: true,
    };
    await saveOwnedWorktree({
      ...record,
      taskId: peer.taskId,
      childId: peer.childId,
      path: checkout,
      cwd: checkout,
      branch,
      physicalIdentity: {
        dev: String(admin.dev),
        ino: String(admin.ino),
        birthtimeMs: String(admin.birthtimeMs),
        fsType: String(adminFs.type),
        gitDir: adminDir,
      },
      checkoutIdentity: {
        dev: String(tree.dev),
        ino: String(tree.ino),
        birthtimeMs: String(tree.birthtimeMs),
        fsType: String(treeFs.type),
      },
    });
    f.child.activityCwd = f.checkout;
    f.child.started = true;
    f.child.spec = { task: "root", cwd: f.checkout, cleanupWorktreesOnReap: true };
    f.group.children.push(peer);
    f.manager.save(f.group);
    delete f.manager.worktreeReapActivity;
    f.manager.descendantGroups = () => [];
    f.manager.manifest = (c: any) => ({
      ownerSessionId: owner,
      groupId: f.group.id,
      taskId: c.taskId,
      childId: c.childId,
      attempt: c.attempt,
      activityCwd: c.activityCwd,
      cleanupWorktreesOnReap: true,
    });
    let peerProcess: "dead" | "alive" | "unknown" = "dead";
    f.manager.tmux.inspect = async (m: any) => {
      if (m.childId === peer.childId && peerProcess === "unknown")
        throw new Error("Runtime evidence unavailable");
      return { dead: m.childId !== peer.childId || peerProcess === "dead" };
    };
    f.manager.tmux.reap = async (_m: any, _timeout: any, options: any) => {
      await options.beforeRemove?.();
    };
    git(["worktree", "remove", checkout], record.repo);
    const reapPeer = () => f.manager.reapChild(f.group, peer);
    // The peer works in its own checkout. Its state doesn't hold the root's reap (#896).
    peer.state = "running";
    peerProcess = "alive";
    await f.manager.reapChild(f.group, f.child);
    assert.equal(f.child.reaped, true);
    assert.equal(peer.reaped, false);
    assert.deepEqual(f.child.worktreeCleanup.removed, [f.checkout]);
    // The peer's own reap still refuses while it runs.
    await assert.rejects(reapPeer(), Error);
    assert.equal(peer.reaped, false, "running worker with missing checkout blocks its reap");
    peer.state = "completed";
    peerProcess = "dead";
    await reapPeer();
    assert.equal(peer.reaped, true);
    assert.deepEqual(peer.worktreeCleanup.removed, [checkout]);
    assert.deepEqual(peer.worktreeCleanup.remaining, []);
    assert.equal((await ownedWorktree(owner, peer.taskId))!.reap!.phase, "cleaned");
    await assert.rejects(stat(checkout), { code: "ENOENT" });
  } finally {
    await f.cleanup();
  }
});

test("reap keeps clean or dirty checkouts reused by launching workers (#867)", async () => {
  for (const dirty of [false, true]) {
    const f = await dirtyRootFixture();
    const launching = {
      ...f.child,
      taskId: `subagent-task-${"f".repeat(24)}`,
      childId: `subagent-child-${"f".repeat(24)}`,
      directory: join(f.root, "workers", "f".repeat(24)),
      spec: { task: "new worker reusing the checkout", cwd: f.checkout },
      state: "launching",
      exited: false,
      started: false,
      launch: { rec: "launching", epoch: "launch-fixture", deadline: Date.now() + 60_000 },
    };
    const reused = {
      ...f.group,
      id: `subagent-job-${"f".repeat(24)}`,
      children: [launching],
    };
    const notices: any[] = [];
    f.manager.notify = (notice: any) => {
      notices.push(notice);
      return true;
    };
    f.manager.groups.set(reused.id, reused);
    f.manager.save(reused);
    delete f.manager.worktreeReapActivity;
    f.manager.refresh = async () => {};
    f.manager.descendantGroups = () => [];
    f.manager.reapWaitMs = 2000;
    f.manager.manifest = () => undefined;
    f.manager.observe = async (_group: any, c: any) => {
      assert.notEqual(c.childId, launching.childId, "reap waited for the new launch");
    };
    try {
      if (!dirty) await rm(join(f.checkout, changedName));
      const started = Date.now();
      const result = await f.manager.operation(
        { operation: "reap", job_id: f.group.id },
        owner,
        AbortSignal.timeout(3000),
      );
      assert.ok(Date.now() - started < 2500);
      assert.equal(result.details.reap_running, undefined);
      assert.equal(f.child.reaped, true);
      assert.equal(launching.reaped, false);
      assert.ok((await stat(f.checkout)).isDirectory());
      const kept = result.details.worktree_cleanup[0].retainedWorktrees;
      assert.equal(kept[0].path, f.checkout);
      assert.ok(kept[0].reason.includes(launching.childId));
      if (dirty)
        assert.equal(
          await readFile(join(f.checkout, changedName), "utf8"),
          "keep this dirty file\n",
        );
      assert.deepEqual(notices, []);
    } finally {
      await f.cleanup();
    }
  }
});

test("finished co-tenants retain their tree until guarded cleanup", async () => {
  const f = await dirtyRootFixture();
  const peer = {
    ...f.child,
    taskId: `subagent-task-${"f".repeat(24)}`,
    childId: `subagent-child-${"f".repeat(24)}`,
    directory: join(f.root, "workers", "f".repeat(24)),
    spec: { task: "co-tenant", cwd: f.checkout },
    activityCwd: f.checkout,
    started: true,
  };
  f.child.activityCwd = f.checkout;
  f.child.started = true;
  f.child.spec = { task: "root", cwd: f.checkout, cleanupWorktreesOnReap: true };
  f.group.children.push(peer);
  f.manager.save(f.group);
  delete f.manager.worktreeReapActivity;
  // These two independent attempts have no descendant owner sessions.
  f.manager.descendantGroups = () => [];
  f.manager.manifest = (c: any) => ({
    ownerSessionId: owner,
    groupId: f.group.id,
    taskId: c.taskId,
    childId: c.childId,
    attempt: c.attempt,
    activityCwd: f.checkout,
    workerEpoch: c.childId,
  });
  let peerAlive = false;
  f.manager.tmux.inspect = async (m: any) => ({ dead: !(peerAlive && m.childId === peer.childId) });
  f.manager.tmux.reap = async (_m: any, _timeout: any, options: any) => {
    await options.beforeRemove?.();
  };
  const reapRoot = () => f.manager.reapChild(f.group, f.child);
  try {
    await reapRoot();
    assert.equal(f.child.reaped, true);
    assert.equal(f.child.worktreeCleanup.retainedWorktrees[0].path, f.checkout);
    await rm(join(f.checkout, changedName));
    peer.state = "running";
    await reapRoot();
    assert.equal(f.child.reaped, true);
    assert.equal(f.child.worktreeCleanup.retainedWorktrees[0].path, f.checkout);
    assert.ok(f.child.worktreeCleanup.retainedWorktrees[0].reason.includes(peer.childId));
    peer.state = "completed";
    peerAlive = true;
    await reapRoot();
    assert.equal(f.child.reaped, true);
    assert.ok((await stat(f.checkout)).isDirectory());
    peerAlive = false;
    const user = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      cwd: f.checkout,
      stdio: "ignore",
    });
    await new Promise<void>((resolve, reject) => {
      user.once("spawn", resolve);
      user.once("error", reject);
    });
    try {
      await reapRoot();
      assert.ok((await stat(f.checkout)).isDirectory(), "an independent live process keeps it");
    } finally {
      const closed = new Promise((resolve) => user.once("close", resolve));
      user.kill();
      await closed;
    }
    const record = (await ownedWorktree(owner, taskId))!;
    await saveOwnedWorktree({
      ...record,
      borrowers: [
        { ownerSessionId: owner, taskId: peer.taskId, childId: peer.childId, released: false },
      ],
    });
    await reapRoot();
    assert.ok((await stat(f.checkout)).isDirectory(), "an unreleased borrower keeps it");
    await saveOwnedWorktree(record);
    await reapRoot();
    assert.equal(f.child.reaped, true);
    assert.equal(peer.reaped, false);
    assert.ok((await stat(f.checkout)).isDirectory());
    assert.equal(f.child.worktreeCleanup.removed.length, 0);
    assert.equal(f.child.worktreeCleanup.retainedWorktrees[0].path, f.checkout);
    await f.manager.reapChild(f.group, peer);
    assert.equal(peer.reaped, true);
    // The last co-tenant leaves the retained root to its exact owner. Its ordinary guarded
    // retry now removes the tree without a force audit or any special deletion bypass.
    await reapRoot();
    await assert.rejects(stat(f.checkout), { code: "ENOENT" });
    assert.deepEqual(f.child.worktreeCleanup.removed, [f.checkout]);
  } finally {
    await f.cleanup();
  }
});
