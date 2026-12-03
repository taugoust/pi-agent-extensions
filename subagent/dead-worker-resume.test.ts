import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TuiWorkerStore } from "./tui-worker-store.ts";
import { TuiWorkerServer } from "./tui-worker-server.ts";
import { TuiNativeManager } from "./tui-native.ts";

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

test("resume of a worker whose process died passes the worktree activity check", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-dead-worker-resume-"));
  const restore = withEnvironment({
    HOME: join(root, "home"),
    PI_CODING_AGENT_DIR: join(root, "agent"),
    PI_TUI_WORKER_LAUNCHER: process.env.PI_TUI_TEST_PI ?? "/nix/store/fixture/bin/pi",
    PI_TUI_WORKER_LAUNCH_MODE: "none",
  });
  await mkdir(join(root, "home"));
  await mkdir(join(root, "agent"));
  const repo = join(root, "repo");
  await mkdir(repo);
  gitRepository(repo);
  const owner = "parent";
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
  const servers: TuiWorkerServer[] = [];
  const launched: any[] = [];
  let launches = 0;
  manager.activate(owner);
  manager.tmux.resolveCaller = async () => placement;
  manager.tmux.waitReady = async () => {};
  manager.tmux.reap = async () => {
    throw new Error("No reap in this test");
  };
  // The first attempt gets a real control server. Its pane is dead once the server is gone.
  manager.tmux.inspect = async (m: any) => ({
    dead: !servers.some((server: any) => server.manifest?.childId === m.childId),
    panePid: 1,
    placement,
  });
  manager.tmux.launch = async (input: any) => {
    launches++;
    const store = new TuiWorkerStore(input.directory, true);
    const manifest: any = {
      protocol: 1,
      ownerSessionId: input.ownerSessionId,
      taskId: input.taskId,
      runtimeId: `runtime-${launches}`,
      groupId: input.groupId,
      childId: input.childId,
      attempt: input.attempt,
      workerEpoch: String(launches).repeat(32),
      controlToken: String(launches).repeat(64),
      controlSocket: join(input.directory, "control.sock"),
      sessionFile: join(input.directory, "session.jsonl"),
      launchMode: "none",
      presentation: "background",
      placement: { ...placement, paneId: `%${launches}` },
      activityCwd: input.activityCwd,
      cleanupWorktreesOnReap: input.cleanupWorktreesOnReap,
    };
    store.writeManifest(manifest);
    launched.push(input);
    if (launches === 1) {
      const server = new TuiWorkerServer(store, {
        isIdle: () => true,
        send() {},
        abort() {},
        shutdown() {},
      });
      await server.start();
      servers.push(server);
    }
    return manifest;
  };
  try {
    // Its worktree is removed on reap, so it is not reaped on its own and stays unreaped.
    const started = await manager.launch(
      {
        task: "work in a worktree",
        worktree: true,
        cleanupWorktreesOnReap: true,
        background: true,
        acceptance: ["done"],
      },
      owner,
      repo,
    );
    const jobId = started.details.job_id;
    const child = () => manager.groups.get(jobId).children[0];
    await waitUntil("the first attempt to start", () => child().started === true);
    const server = servers[0];
    server.settled({
      assistant: { stopReason: "stop", content: [{ type: "text", text: "done" }] },
    });
    await waitUntil("the first attempt to finish", async () => {
      await manager.refresh(owner);
      return child().state === "completed";
    });
    // Its Pi is killed: nothing listens on its control socket any more.
    await server.close();
    servers.length = 0;

    const resumed = await manager.operation(
      { operation: "resume", task_id: child().taskId, message: "Continue" },
      owner,
    );
    assert.notEqual(resumed.details.job_id, jobId);
    await waitUntil("the new attempt to launch", () => launches === 2);
    assert.equal(launched[1].taskId, child().taskId);
    assert.equal(launched[1].attempt, 2);
    assert.equal(launched[1].worktreeRoot, launched[0].worktreeRoot, "the worktree carried over");
  } finally {
    for (const server of servers) await server.close();
    await manager.shutdown(false);
    restore();
    await rm(root, { recursive: true, force: true });
  }
});

test("resume refuses while the earlier attempt's process may still run", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-live-worker-resume-"));
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  );
  const directory = join(root, "workers", "a".repeat(24));
  const store = new TuiWorkerStore(directory, true);
  const manifest: any = {
    protocol: 1,
    ownerSessionId: "parent",
    taskId: `subagent-task-${"b".repeat(24)}`,
    runtimeId: "runtime",
    groupId: `subagent-job-${"c".repeat(24)}`,
    childId: `subagent-child-${"d".repeat(24)}`,
    attempt: 1,
    workerEpoch: "e".repeat(32),
    controlToken: "f".repeat(64),
    controlSocket: join(directory, "control.sock"),
    sessionFile: join(directory, "session.jsonl"),
    launchMode: "none",
    presentation: "background",
    placement: {
      socketPath: "/tmp/tmux",
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%1",
      ownershipNonce: "1".repeat(64),
    },
  };
  store.writeManifest(manifest);
  const child: any = {
    childId: manifest.childId,
    taskId: manifest.taskId,
    attempt: 1,
    directory,
    state: "completed",
    started: true,
    reaped: false,
    spec: { task: "work", cwd: root },
    operatorCapability: "2".repeat(64),
    notifiedSequence: 0,
  };
  const group: any = {
    id: manifest.groupId,
    owner: "parent",
    background: true,
    mode: "single",
    launchMode: "none",
    children: [child],
  };
  manager.owner = "parent";
  manager.groups.set(group.id, group);
  manager.refresh = async () => {};
  let launches = 0;
  manager.launch = async () => {
    launches++;
    return { details: {} };
  };
  // The worker can't be reached, and whether its pane is dead can't be told.
  manager.tmux.inspect = async () => {
    throw new Error("Worker pane inspection failed.");
  };
  try {
    await assert.rejects(
      manager.operation({ operation: "resume", task_id: child.taskId }, "parent"),
    );
    assert.equal(launches, 0);
    assert.equal(child.exited, undefined);
  } finally {
    await manager.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});
