import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { TuiWorkerStore } from "./tui-worker-store.ts";
import { TuiNativeManager } from "./tui-native.ts";
import { goalStoreFixture, savedGoalStore } from "../tests/taskwarrior-store-fixture.ts";
import {
  ownedWorktree,
  ownedWorktrees,
  verifyOwnedIntegrationWorktree,
} from "../shared/subagent-worktrees.ts";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Sets environment variables for one test and returns a function that restores them. */
function withEnvironment(values: Record<string, string>): () => void {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  return () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function gitRepository(path: string) {
  const git = (...args: string[]) => execFileSync("git", ["-C", path, ...args], { stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git(
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@localhost",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "i",
  );
}

async function waitUntil(what: string, predicate: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 10_000;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await pause(20);
  }
}

/** Records the parent's saved Goal with the given status, linked to this coordinator attempt. */
async function saveGoal(owner: string, entryId: string, status: string, group: any) {
  const child = group.children[0];
  const entry = {
    id: entryId,
    revision: 1,
    text: "goal",
    status,
    tasks: [],
    child: { taskId: child.taskId, childId: child.childId, jobId: group.id, attempt: 1 },
    tokenBudget: null,
    tokensUsed: 0,
    automaticTurns: 0,
    noProgressTurns: 0,
    summary: null,
    waiting: null,
  };
  const registry = { version: 1, revision: 1, entries: [entry] };
  await (await savedGoalStore(owner)).save(registry as any);
}

for (const mode of ["active-manual", "paused-auto"] as const)
  test(`Goal coordinator ${mode} retirement keeps its dirty root and evidence (#932)`, async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-goal-attempt-dirty-"));
    const restoreGoals = goalStoreFixture(root);
    const restore = withEnvironment({
      HOME: join(root, "home"),
      PI_CODING_AGENT_DIR: join(root, "agent"),
      PI_TUI_WORKER_LAUNCHER: process.env.PI_TUI_TEST_PI ?? "/nix/store/fixture/bin/pi",
      PI_TUI_WORKER_LAUNCH_MODE: "none",
    });
    for (const name of ["home", "agent", "repo"]) await mkdir(join(root, name));
    await mkdir(join(root, "goals"), { mode: 0o700 });
    const repo = join(root, "repo");
    gitRepository(repo);
    const owner = "parent";
    const entryId = "66666666-6666-4666-8666-666666666666";
    const assignment = {
      entryId,
      policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
      goalTools: ["goal_complete", "goal_blocked", "goal_wait", "update_progress"],
    };
    const placement = {
      socketPath: join(root, "tmux.sock"),
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%1",
      ownershipNonce: "a".repeat(64),
    };
    const manager: any = new TuiNativeManager(
      root,
      () => "native",
      () => true,
      16,
    );
    let dead = false;
    const reaped: string[] = [];
    const notices: any[] = [];
    manager.activate(owner, (notice: any) => {
      notices.push(notice);
      return true;
    });
    manager.tmux.resolveCaller = async () => placement;
    manager.tmux.waitReady = async () => {};
    manager.tmux.inspect = async () => ({ dead, panePid: 1, placement });
    // Like the real reap: the worktree cleanup runs once the worker is gone.
    manager.tmux.reap = async (m: any, _signal: unknown, options: any) => {
      await options?.beforeRemove?.();
      reaped.push(m.childId);
    };
    manager.tmux.launch = async (input: any) => {
      const store = new TuiWorkerStore(input.directory, true);
      const manifest: any = {
        protocol: 1,
        ownerSessionId: input.ownerSessionId,
        taskId: input.taskId,
        runtimeId: "runtime",
        groupId: input.groupId,
        childId: input.childId,
        attempt: input.attempt,
        workerEpoch: "1".repeat(32),
        controlToken: "1".repeat(64),
        controlSocket: join(input.directory, "control.sock"),
        sessionFile: join(input.directory, "session.jsonl"),
        launchMode: "none",
        placement,
        activityCwd: input.activityCwd,
        cleanupWorktreesOnReap: input.cleanupWorktreesOnReap,
        assignedGoal: input.assignedGoal,
        tools: input.tools,
      };
      writeFileSync(manifest.sessionFile, JSON.stringify({ type: "session", id: "coord" }) + "\n", {
        mode: 0o600,
      });
      store.writeManifest(manifest);
      return manifest;
    };
    try {
      const started = await manager.launch(
        {
          task: "coordinate",
          worktree: true,
          cleanupWorktreesOnReap: true,
          background: true,
          acceptance: ["done"],
          tools: assignment.goalTools,
        },
        owner,
        repo,
        undefined,
        assignment,
      );
      const group = manager.groups.get(started.details.job_id);
      const child = group.children[0];
      await waitUntil("the coordinator to start", () => child.started === true);
      const worktree = child.spec.worktreeInfo.path;
      // Live-test evidence the coordinator never committed.
      await mkdir(join(worktree, ".dev"));
      writeFileSync(join(worktree, ".dev", "evidence.txt"), "keep me\n");

      // Automatic retirement waits while the Goal remains active.
      await saveGoal(owner, entryId, "active", group);
      dead = true;
      await manager.refresh(owner);
      assert.notEqual(child.reaped, true, "the attempt of an active Goal stays");

      if (mode === "paused-auto") await saveGoal(owner, entryId, "paused", group);
      const goalEvidence = JSON.stringify(await (await savedGoalStore(owner)).load());
      let manualReap: any;
      if (mode === "paused-auto") await manager.refresh(owner);
      else manualReap = await manager.operation({ operation: "reap", job_id: group.id }, owner);
      await waitUntil("the coordinator retirement", () => child.reaped === true);
      await waitUntil("the automatic reap to settle", () => manager.reapFlights.size === 0);
      assert.ok(reaped.includes(child.childId));
      if (mode === "paused-auto")
        assert.ok(notices.some((notice) => notice.message?.includes(worktree)));
      else {
        assert.equal(manualReap.details.worktree_cleanup[0].retainedWorktrees[0].path, worktree);
        assert.ok(manualReap.content[0].text.includes(worktree));
      }
      assert.equal(JSON.stringify(await (await savedGoalStore(owner)).load()), goalEvidence);
      assert.equal(readFileSync(join(worktree, ".dev", "evidence.txt"), "utf8"), "keep me\n");
      const listed = await manager.operation({ operation: "list" }, owner);
      assert.equal(
        listed.details.groups.some((item: any) =>
          item.children.some(
            (listedChild: any) => listedChild.child_id === child.childId && !listedChild.reaped,
          ),
        ),
        false,
      );
      assert.ok(existsSync(join(child.directory, "session.jsonl")));
      if (mode === "active-manual") return;

      // A plain retry still keeps dirty files. Force keeps its existing audit-only behavior.
      const kept = await manager.operation({ operation: "reap", job_id: group.id }, owner);
      assert.equal(kept.details.worktree_cleanup[0].retainedWorktrees[0].path, worktree);
      assert.equal(child.reaped, true);
      const result = await manager.operation(
        { operation: "reap", job_id: group.id, force: true, reason: "Preserve the dirty root" },
        owner,
      );
      assert.equal(result.isError, undefined);
      assert.equal(child.reaped, true);
      assert.equal(result.details.worktree_cleanup[0].audited, true);
      const audited = (await ownedWorktrees(owner)).find((row) => row.taskId === child.taskId);
      assert.ok(audited?.reapAudits?.some((entry) => entry.path === worktree));
      assert.ok(existsSync(join(worktree, ".dev", "evidence.txt")));
      assert.equal(child.verificationBypasses, undefined);
    } finally {
      await manager.shutdown(false);
      restoreGoals();
      restore();
      await rm(root, { recursive: true, force: true });
    }
  });

// A paused Goal is not finished. Its coordinator's pushed PR branch stays checked out so Resume can
// reuse the exact worktree. Completion still cleans it (p143 S2n.5).
for (const status of ["paused", "complete"] as const)
  test(`Goal coordinator retirement while ${status} with a pushed branch`, async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-goal-attempt-pushed-"));
    const restoreGoals = goalStoreFixture(root);
    const restore = withEnvironment({
      HOME: join(root, "home"),
      PI_CODING_AGENT_DIR: join(root, "agent"),
      PI_TUI_WORKER_LAUNCHER: process.env.PI_TUI_TEST_PI ?? "/nix/store/fixture/bin/pi",
      PI_TUI_WORKER_LAUNCH_MODE: "none",
    });
    for (const name of ["home", "agent", "repo"]) await mkdir(join(root, name));
    await mkdir(join(root, "goals"), { mode: 0o700 });
    const repo = join(root, "repo");
    const remote = join(root, "remote.git");
    gitRepository(repo);
    execFileSync("git", ["init", "-q", "--bare", remote], { stdio: "pipe" });
    execFileSync("git", ["-C", repo, "remote", "add", "origin", remote], { stdio: "pipe" });
    execFileSync("git", ["-C", repo, "push", "-q", "origin", "main"], { stdio: "pipe" });
    const owner = "parent";
    const entryId = "77777777-7777-4777-8777-777777777777";
    const assignment = {
      entryId,
      policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
      goalTools: ["goal_complete", "goal_blocked", "goal_wait", "update_progress", "goal_pr"],
    };
    const placement = {
      socketPath: join(root, "tmux.sock"),
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%1",
      ownershipNonce: "a".repeat(64),
    };
    const manager: any = new TuiNativeManager(
      root,
      () => "native",
      () => true,
      16,
    );
    let dead = false;
    manager.activate(owner, () => true);
    manager.tmux.resolveCaller = async () => placement;
    manager.tmux.waitReady = async () => {};
    manager.tmux.inspect = async () => ({ dead, panePid: 1, placement });
    // Like the real reap: worktree cleanup, then the tombstone that proves the stop.
    manager.tmux.reap = async (m: any, _signal: unknown, options: any) => {
      await options?.beforeRemove?.();
      writeFileSync(
        new TuiWorkerStore(m.directory ?? dirname(m.sessionFile)).path("reaped.json"),
        JSON.stringify({ workerEpoch: m.workerEpoch, paneId: m.placement.paneId }),
        { mode: 0o600 },
      );
    };
    manager.tmux.launch = async (input: any) => {
      const store = new TuiWorkerStore(input.directory, true);
      const manifest: any = {
        protocol: 1,
        ownerSessionId: input.ownerSessionId,
        taskId: input.taskId,
        runtimeId: "runtime",
        groupId: input.groupId,
        childId: input.childId,
        attempt: input.attempt,
        workerEpoch: "1".repeat(32),
        controlToken: "1".repeat(64),
        controlSocket: join(input.directory, "control.sock"),
        sessionFile: join(input.directory, "session.jsonl"),
        launchMode: "none",
        placement,
        activityCwd: input.activityCwd,
        cleanupWorktreesOnReap: input.cleanupWorktreesOnReap,
        assignedGoal: input.assignedGoal,
        tools: input.tools,
      };
      writeFileSync(manifest.sessionFile, JSON.stringify({ type: "session", id: "coord" }) + "\n", {
        mode: 0o600,
      });
      store.writeManifest(manifest);
      return manifest;
    };
    try {
      const started = await manager.launch(
        {
          task: "coordinate",
          worktree: true,
          cleanupWorktreesOnReap: true,
          background: true,
          acceptance: ["done"],
          tools: assignment.goalTools,
        },
        owner,
        repo,
        undefined,
        assignment,
      );
      const group = manager.groups.get(started.details.job_id);
      const child = group.children[0];
      await waitUntil("the coordinator to start", () => child.started === true);
      const info = child.spec.worktreeInfo;
      // The coordinator committed and pushed its PR branch, like goal_pr registration needs.
      const git = (...args: string[]) =>
        execFileSync("git", ["-C", info.path, ...args], { stdio: "pipe" });
      writeFileSync(join(info.path, "service.txt"), "logs\n");
      git("add", "service.txt");
      git("-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-q", "-m", "logs");
      git("push", "-q", "origin", `HEAD:refs/heads/${info.branch}`);

      await saveGoal(owner, entryId, "active", group);
      dead = true;
      await manager.refresh(owner);
      assert.notEqual(child.reaped, true, "the attempt of an active Goal stays");

      await saveGoal(owner, entryId, status, group);
      await manager.refresh(owner);
      await waitUntil("the coordinator retirement", () => child.reaped === true);
      await waitUntil("the automatic reap to settle", () => manager.reapFlights.size === 0);
      const record = await ownedWorktree(owner, child.taskId);
      if (status === "complete") {
        assert.equal(existsSync(info.path), false, "a finished Goal's pushed root is cleaned");
        assert.equal(record?.reap?.phase, "cleaned");
        return;
      }
      // Resume verifies exactly this before it relaunches the coordinator in the worktree.
      await verifyOwnedIntegrationWorktree(
        owner,
        { ownerSessionId: owner, taskId: child.taskId, childId: child.childId },
        info,
      );
      assert.ok(existsSync(join(info.path, "service.txt")), "the paused Goal keeps its checkout");
      assert.equal(record?.reap, undefined);
      // Resume relaunches the coordinator in the same harness worktree.
      const next = await manager.launchGoal(
        owner,
        child.spec.cwd,
        { task: "coordinate", cleanupWorktreesOnReap: true, tools: assignment.goalTools },
        assignment,
        { taskId: child.taskId, childId: child.childId, jobId: group.id, attempt: 1 },
        true,
      );
      assert.equal(next.taskId, child.taskId);
      assert.equal(next.attempt, 2);
      const resumed = manager.byChild(owner, next.childId).child;
      assert.equal(resumed.spec.worktreeInfo.path, info.path);
      assert.equal(resumed.spec.cwd, info.path);
      const attached = await ownedWorktree(owner, child.taskId);
      assert.equal(attached?.childId, next.childId);
      assert.equal(attached?.released, false);
      assert.deepEqual(attached?.physicalIdentity, record?.physicalIdentity);
    } finally {
      await manager.shutdown(false);
      restoreGoals();
      restore();
      await rm(root, { recursive: true, force: true });
    }
  });
