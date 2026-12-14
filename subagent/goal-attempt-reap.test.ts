import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TuiWorkerStore } from "./tui-worker-store.ts";
import { TuiNativeManager } from "./tui-native.ts";
import { delegatedGoalStore } from "../workflows/delegated-goal-store.ts";
import { ownedWorktrees } from "../shared/subagent-worktrees.ts";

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
function saveGoal(owner: string, entryId: string, status: string, group: any) {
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
  writeFileSync(delegatedGoalStore(owner).path, JSON.stringify({ sessionId: owner, registry }), {
    mode: 0o600,
  });
}

test("a paused Goal coordinator's dirty owned root refuses reap until force audit", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-goal-attempt-dirty-"));
  const restore = withEnvironment({
    HOME: join(root, "home"),
    PI_CODING_AGENT_DIR: join(root, "agent"),
    PI_DELEGATED_GOALS_STATE_ROOT: join(root, "goals"),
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
      presentation: "background",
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
      undefined,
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

    // Its process dies while its Goal is still active, so it is kept and a reap is refused.
    dead = true;
    saveGoal(owner, entryId, "active", group);
    await manager.refresh(owner);
    assert.notEqual(child.reaped, true, "the attempt of an active Goal stays");
    await assert.rejects(manager.operation({ operation: "reap", job_id: group.id }, owner));
    assert.notEqual(child.reaped, true);

    // Once the Goal is paused, automatic reap still refuses the dirty owned root.
    saveGoal(owner, entryId, "paused", group);
    await manager.refresh(owner);
    // Automatic worktree cleanup runs in the background (#699). Wait for its refusal notice.
    await waitUntil("the automatic reap refusal", () =>
      notices.some(
        (notice) =>
          String(notice.message).includes(worktree) &&
          String(notice.message).includes("evidence.txt"),
      ),
    );
    await waitUntil("the automatic reap to settle", () => manager.reapFlights.size === 0);
    assert.notEqual(child.reaped, true);
    assert.equal(readFileSync(join(worktree, ".dev", "evidence.txt"), "utf8"), "keep me\n");
    const listed = await manager.operation({ operation: "list" }, owner);
    assert.ok(
      listed.details.groups.some((item: any) =>
        item.children.some(
          (listedChild: any) => listedChild.child_id === child.childId && !listedChild.reaped,
        ),
      ),
    );
    assert.ok(existsSync(join(child.directory, "session.jsonl")));

    // Explicit ordinary reap also refuses. Force audits the leftover and keeps the file.
    await assert.rejects(manager.operation({ operation: "reap", job_id: group.id }, owner));
    assert.notEqual(child.reaped, true);
    const result = await manager.operation(
      { operation: "reap", job_id: group.id, force: true, reason: "Preserve the dirty root" },
      owner,
    );
    assert.equal(result.isError, undefined);
    assert.equal(child.reaped, true);
    assert.equal(child.worktreeCleanup.audited, true);
    const audited = (await ownedWorktrees(owner)).find((row) => row.taskId === child.taskId);
    assert.ok(audited?.reapAudits?.some((entry) => entry.path === worktree));
    assert.ok(existsSync(join(worktree, ".dev", "evidence.txt")));
    assert.equal(child.verificationBypasses, undefined);
  } finally {
    await manager.shutdown(false);
    restore();
    await rm(root, { recursive: true, force: true });
  }
});
