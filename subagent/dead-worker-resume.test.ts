import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TuiWorkerStore } from "./tui-worker-store.ts";
import { TuiWorkerServer } from "./tui-worker-server.ts";
import { TuiNativeManager } from "./tui-native.ts";
import { DelegatedGoalRegistry } from "../workflows/delegated-goals.ts";
import { goalStoreFixture, savedGoalStore } from "../tests/taskwarrior-store-fixture.ts";
import { ownedWorktrees, worktreeGit } from "../shared/subagent-worktrees.ts";
import { isDelegatedGoalLaunchFailure } from "../shared/delegated-goal-errors.ts";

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

test("Goal coordinator preflight rejects tmux, concurrency and dirty-checkout issues", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-goal-launch-preflight-"));
  const repo = join(root, "repo");
  await mkdir(repo);
  gitRepository(repo);
  const restore = withEnvironment({
    PI_TUI_WORKER_LAUNCHER: "/nix/store/fixture/bin/pi",
    PI_TUI_WORKER_LAUNCH_MODE: "none",
  });
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    1,
  );
  manager.activate("parent");
  try {
    manager.tmux.resolveCaller = async () => {
      throw new Error("tmux unavailable");
    };
    await assert.rejects(manager.preflightGoalLaunch("parent", repo));

    manager.tmux.resolveCaller = async () => ({
      socketPath: join(root, "tmux.sock"),
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%1",
      ownershipNonce: "a".repeat(64),
    });
    manager.groupLimit = 0;
    await assert.rejects(manager.preflightGoalLaunch("parent", repo));
    manager.groupLimit = 1;
    await writeFile(join(repo, "uncommitted"), "change");
    await assert.rejects(manager.preflightGoalLaunch("parent", repo));
  } finally {
    await manager.shutdown(false);
    restore();
    await rm(root, { recursive: true, force: true });
  }
});

test("live legacy Goal Resume leaves the shared cwd before opening an owned worktree", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-goal-legacy-resume-worktree-"));
  const restoreGoals = goalStoreFixture(root);
  const restore = withEnvironment({
    HOME: join(root, "home"),
    PI_CODING_AGENT_DIR: join(root, "agent"),
    PI_TUI_WORKER_LAUNCHER: "/nix/store/fixture/bin/pi",
    PI_TUI_WORKER_LAUNCH_MODE: "none",
  });
  for (const name of ["home", "agent", "goals", "repo"]) await mkdir(join(root, name));
  const repo = join(root, "repo");
  gitRepository(repo);
  const owner = "legacy-goal-parent";
  const entryId = "77777777-7777-4777-8777-777777777777";
  const secondEntryId = "88888888-8888-4888-8888-888888888888";
  const assignmentFor = (id: string) => ({
    entryId: id,
    policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
    goalTools: ["goal_complete", "goal_blocked", "goal_wait", "update_progress"],
  });
  const assignment = assignmentFor(entryId);
  const placement = {
    socketPath: join(root, "tmux.sock"),
    serverEpoch: "1:2",
    sessionId: "$1",
    windowId: "@1",
    paneId: "%1",
    ownershipNonce: "b".repeat(64),
  };
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  );
  const refreshFlights = new Set<Promise<void>>();
  const refresh = manager.refresh.bind(manager);
  manager.refresh = async (sessionOwner: string) => {
    const flight = refresh(sessionOwner);
    refreshFlights.add(flight);
    try {
      await flight;
    } finally {
      refreshFlights.delete(flight);
    }
  };
  const dead = new Set<string>();
  const launches: any[] = [];
  let exits = 0;
  manager.activate(owner);
  manager.tmux.resolveCaller = async () => placement;
  manager.tmux.waitReady = async () => {};
  manager.tmux.inspect = async (manifest: any) => ({
    dead: dead.has(manifest.childId),
    panePid: process.pid,
    placement,
  });
  manager.tmux.launch = async (input: any) => {
    if (launches.length === 1)
      assert.equal(exits, 1, "legacy process must stop before successor launch");
    launches.push(input);
    const store = new TuiWorkerStore(input.directory, true);
    const sessionFile = join(input.directory, "session.jsonl");
    writeFileSync(
      sessionFile,
      JSON.stringify({ type: "session", id: `legacy-${input.attempt}` }) + "\n",
      { mode: 0o600 },
    );
    const manifest: any = {
      protocol: 1,
      ownerSessionId: input.ownerSessionId,
      taskId: input.taskId,
      runtimeId: `legacy-runtime-${input.attempt}`,
      groupId: input.groupId,
      childId: input.childId,
      attempt: input.attempt,
      workerEpoch: String(input.attempt).repeat(32),
      controlToken: String(input.attempt).repeat(64),
      controlSocket: join(input.directory, "control.sock"),
      sessionFile,
      launchMode: "none",
      presentation: "background",
      placement,
      activityCwd: input.activityCwd,
      cleanupWorktreesOnReap: input.cleanupWorktreesOnReap,
      automaticWorktrees: input.automaticWorktrees,
      tools: input.tools,
      assignedGoal: input.assignedGoal,
    };
    store.writeManifest(manifest);
    return manifest;
  };
  manager.verifyGoalStopped = async () => {};
  manager.startPrompt = async () => {};
  manager.exitIdleWorker = async (manifest: any) => {
    exits++;
    dead.add(manifest.childId);
  };
  try {
    const initial = await manager.launch(
      {
        task: "legacy coordinator",
        background: true,
        acceptance: ["complete"],
        tools: assignment.goalTools,
        worktree: false,
      },
      owner,
      repo,
      undefined,
      undefined,
      undefined,
      assignment,
    );
    await waitUntil("the live legacy coordinator launch", () => launches.length === 1);
    const priorGroup = manager.groups.get(initial.details.job_id),
      priorChild = priorGroup.children[0];
    const prior = {
      taskId: priorChild.taskId,
      childId: priorChild.childId,
      jobId: priorGroup.id,
      attempt: priorChild.attempt,
      model: priorChild.spec.model,
    };
    const makeEntry = (id: string, child: any) => ({
      id,
      revision: 1,
      text: "legacy Goal",
      status: "paused",
      tasks: [],
      child,
      tokenBudget: null,
      tokensUsed: 0,
      automaticTurns: 0,
      noProgressTurns: 0,
      summary: null,
      waiting: null,
    });
    let entries = [makeEntry(entryId, prior)];
    const saveRegistry = () =>
      savedGoalStore(owner).save({ version: 1, revision: entries.length, entries } as any);
    saveRegistry();

    const resumed = await manager.launchGoal(
      owner,
      repo,
      {
        task: "legacy Goal",
        acceptance: ["complete"],
        model: priorChild.spec.model,
        tools: assignment.goalTools,
        automaticWorktrees: true,
      },
      assignment,
      prior,
      join(launches[0].directory, "session.jsonl"),
      true,
    );
    const resumedGroup = manager.groups.get(resumed.jobId),
      resumedChild = resumedGroup.children[0];
    assert.equal(exits, 1, "the live legacy coordinator exits before a second writer starts");
    assert.equal(launches.length, 2);
    assert.equal(launches[1].resumeSessionFile, join(launches[0].directory, "session.jsonl"));
    assert.ok(resumedChild.spec.worktreeInfo);
    assert.notEqual(resumedChild.spec.worktreeInfo.path, repo);
    assert.notEqual(resumedChild.spec.worktreeInfo.borrowed, true);

    const secondInitial = await manager.launch(
      {
        task: "dead legacy coordinator",
        background: true,
        acceptance: ["complete"],
        tools: assignment.goalTools,
        worktree: false,
      },
      owner,
      repo,
      undefined,
      undefined,
      undefined,
      assignmentFor(secondEntryId),
    );
    const deadGroup = manager.groups.get(secondInitial.details.job_id),
      deadChild = deadGroup.children[0],
      deadPrior = {
        taskId: deadChild.taskId,
        childId: deadChild.childId,
        jobId: deadGroup.id,
        attempt: deadChild.attempt,
        model: deadChild.spec.model,
      };
    entries = [...entries, makeEntry(secondEntryId, deadPrior)];
    saveRegistry();
    await waitUntil("the second legacy coordinator launch", () => launches.length === 3);
    dead.add(deadChild.childId);
    const deadResume = await manager.launchGoal(
      owner,
      repo,
      {
        task: "dead legacy coordinator",
        acceptance: ["complete"],
        model: deadChild.spec.model,
        tools: assignment.goalTools,
        automaticWorktrees: true,
      },
      assignmentFor(secondEntryId),
      deadPrior,
      join(launches[2].directory, "session.jsonl"),
      true,
    );
    const deadResumeChild = manager.groups.get(deadResume.jobId).children[0];
    assert.equal(exits, 1, "a dead legacy coordinator needs no extra exit request");
    assert.equal(launches.length, 4);
    assert.equal(launches[3].resumeSessionFile, join(launches[2].directory, "session.jsonl"));
    assert.ok(deadResumeChild.spec.worktreeInfo);
    assert.notEqual(deadResumeChild.spec.worktreeInfo.path, repo);
    assert.notEqual(deadResumeChild.spec.worktreeInfo.borrowed, true);
    assert.equal((await worktreeGit(["branch", "--show-current"], repo)).trim(), "main");
  } finally {
    await manager.shutdown(false);
    while (refreshFlights.size) await Promise.allSettled([...refreshFlights]);
    restoreGoals();
    restore();
    await rm(root, { recursive: true, force: true });
  }
});

test("a recorded Goal worktree creation keeps tmux failure behind the launch fence", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-goal-worktree-effect-boundary-"));
  const restore = withEnvironment({
    HOME: join(root, "home"),
    PI_CODING_AGENT_DIR: join(root, "agent"),
    PI_TUI_WORKER_LAUNCHER: "/nix/store/fixture/bin/pi",
    PI_TUI_WORKER_LAUNCH_MODE: "none",
  });
  for (const name of ["home", "agent", "repo"]) await mkdir(join(root, name));
  const repo = join(root, "repo");
  gitRepository(repo);
  const owner = "goal-worktree-effect-parent";
  const placement = {
    socketPath: join(root, "tmux.sock"),
    serverEpoch: "1:2",
    sessionId: "$1",
    windowId: "@1",
    paneId: "%1",
    ownershipNonce: "c".repeat(64),
  };
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  );
  manager.activate(owner);
  manager.tmux.resolveCaller = async () => placement;
  manager.tmux.waitReady = async () => {};
  manager.tmux.inspect = async () => ({ dead: true, panePid: 1, placement });
  let worktreeExistedBeforeTmuxFailure = false;
  manager.tmux.launch = async (input: any) => {
    worktreeExistedBeforeTmuxFailure = (await ownedWorktrees(owner)).some(
      (record) => record.taskId === input.taskId && existsSync(record.path),
    );
    throw new Error("injected tmux launch failure after worktree provisioning");
  };
  try {
    await assert.rejects(
      manager.launchGoal(
        owner,
        repo,
        { task: "effect boundary", model: "fixture", tools: [] },
        {
          entryId: "99999999-9999-4999-8999-999999999999",
          policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
          goalTools: ["goal_complete", "goal_blocked", "goal_wait", "update_progress"],
        },
        undefined,
        undefined,
        true,
      ),
      isDelegatedGoalLaunchFailure,
    );
    assert.equal(worktreeExistedBeforeTmuxFailure, true);
    const record = (await ownedWorktrees(owner))[0];
    assert.ok(record);
    assert.ok(existsSync(record.path));
    assert.equal((await worktreeGit(["branch", "--show-current"], repo)).trim(), "main");
  } finally {
    await manager.shutdown(false);
    restore();
    await rm(root, { recursive: true, force: true });
  }
});

for (const failureStage of ["store", "save"] as const)
  for (const goalLaunch of [false, true])
    test(`${goalLaunch ? "Goal" : "ordinary"} ${failureStage} failure retains state`, async () => {
      const root = await mkdtemp(join(tmpdir(), "pi-launch-store-effect-"));
      const restoreGoals = goalStoreFixture(root);
      const restore = withEnvironment({
        HOME: join(root, "home"),
        PI_CODING_AGENT_DIR: join(root, "agent"),
        PI_TUI_WORKER_LAUNCHER: "/nix/store/fixture/bin/pi",
        PI_TUI_WORKER_LAUNCH_MODE: "none",
      });
      for (const name of ["home", "agent", "goals", "repo"]) await mkdir(join(root, name));
      const repo = join(root, "repo");
      gitRepository(repo);
      const owner = `effect-${failureStage}-${goalLaunch}`;
      const placement = {
        socketPath: join(root, "tmux.sock"),
        serverEpoch: "1:2",
        sessionId: "$1",
        windowId: "@1",
        paneId: "%1",
        ownershipNonce: "d".repeat(64),
      };
      const manager: any = new TuiNativeManager(
        root,
        () => "native",
        () => true,
        16,
      );
      const saveManagerState = manager.save.bind(manager);
      let tmuxLaunches = 0;
      manager.activate(owner);
      manager.tmux.resolveCaller = async () => placement;
      manager.tmux.launch = async () => {
        tmuxLaunches++;
        throw new Error("tmux must not launch after store preparation fails");
      };
      if (failureStage === "store")
        manager.initializeWorkerStore = () => {
          throw new Error("injected worker store failure");
        };
      else
        manager.save = () => {
          throw new Error("injected group save failure");
        };
      const goalTools = ["goal_complete", "goal_blocked", "goal_wait", "update_progress"];
      try {
        if (!goalLaunch) {
          await assert.rejects(
            manager.launch(
              {
                task: "ordinary effect boundary",
                background: true,
                acceptance: ["complete"],
                tools: ["read"],
                worktree: {},
              },
              owner,
              repo,
            ),
            new RegExp(failureStage === "store" ? "worker store failure" : "group save failure"),
          );
        } else {
          const store = savedGoalStore(owner);
          const executor: any = {
            async preflight() {
              await manager.preflightGoalLaunch(owner, repo);
            },
            async start(entry: any) {
              const gitCheckout = await manager.preflightGoalLaunch(owner, repo);
              return await manager.launchGoal(
                owner,
                repo,
                {
                  task: entry.text,
                  acceptance: ["complete"],
                  model: "fixture",
                  tools: goalTools,
                  automaticWorktrees: true,
                },
                {
                  entryId: entry.id,
                  policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
                  goalTools,
                },
                undefined,
                undefined,
                gitCheckout,
              );
            },
            async resume() {
              throw new Error("unexpected Resume");
            },
            async pause() {},
          };
          const registry = new DelegatedGoalRegistry(
            owner,
            executor,
            (state) => store.save(state),
            store.load(),
            { initial: store.loadIntent(), save: (intents) => store.saveIntent(intents) },
          );
          await registry.mutate(owner, {
            action: "goals.create",
            requestId: "create",
            expectedGoalId: null,
            objective: "Keep a post-effect failure fenced",
          });
          const entry = registry.snapshot().entries[0];
          await assert.rejects(
            registry.mutate(owner, {
              action: "goals.start",
              requestId: "start",
              expectedGoalId: entry.id,
              expectedEntryRevision: entry.revision,
            }),
            Error,
          );
          assert.notEqual(registry.blockedReason(entry.id), null);
          assert.equal(store.loadIntent().length, 1);
        }
        assert.equal(tmuxLaunches, 0);
        assert.equal(manager.groups.size, 0, "failed setup removes its in-memory group");
        const [record] = await ownedWorktrees(owner);
        assert.ok(record, "the already-created worktree remains registered for cleanup");
        assert.equal(record.released, true, "failed setup releases the worktree attachment");
        assert.ok(existsSync(record.path));
        assert.equal((await worktreeGit(["branch", "--show-current"], repo)).trim(), "main");
      } finally {
        manager.save = saveManagerState;
        await manager.shutdown(false);
        restoreGoals();
        restore();
        await rm(root, { recursive: true, force: true });
      }
    });

async function resumeDeadWorker(goalLaunch = false, goalStatus: "paused" | "blocked" = "paused") {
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
  const restoreGoals = goalStoreFixture(root);
  const assignment = {
    entryId: "99999999-9999-4999-8999-999999999999",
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
      assignedGoal: input.assignedGoal,
      tools: input.tools,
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
        ...(goalLaunch ? { tools: assignment.goalTools } : {}),
        worktree: true,
        cleanupWorktreesOnReap: true,
        background: true,
        acceptance: ["done"],
      },
      owner,
      repo,
      undefined,
      undefined,
      undefined,
      goalLaunch ? assignment : undefined,
    );
    const jobId = started.details.job_id;
    const child = () => manager.groups.get(jobId).children[0];
    await waitUntil("the first attempt to start", () => {
      assert.equal(child().error, undefined);
      return child().started === true;
    });
    const server = servers[0];
    server.settled({
      assistant: { stopReason: "stop", content: [{ type: "text", text: "done" }] },
    });
    if (!goalLaunch)
      await waitUntil("the first attempt to finish", async () => {
        await manager.refresh(owner);
        return child().state === "completed";
      });
    // Its Pi is killed: nothing listens on its control socket any more.
    await server.close();
    servers.length = 0;

    let resumedJob: string;
    if (goalLaunch) {
      child().state = "cancelled";
      child().assignedGoalStatus = goalStatus;
      manager.save(manager.groups.get(jobId));
      const previous = {
        taskId: child().taskId,
        childId: child().childId,
        jobId,
        attempt: child().attempt,
      };
      const store = savedGoalStore(owner);
      store.save({
        version: 1,
        revision: 1,
        entries: [
          {
            id: assignment.entryId,
            revision: 1,
            text: "Resume the stopped Goal",
            status: goalStatus,
            tasks: [],
            child: previous,
            tokenBudget: null,
            tokensUsed: 0,
            automaticTurns: 0,
            noProgressTurns: 0,
            summary: null,
            waiting: null,
          },
        ],
      });
      manager.verifyGoalStopped = async () => {};
      const resumed = await manager.launchGoal(
        owner,
        repo,
        child().spec,
        assignment,
        previous,
        launched[0].directory + "/session.jsonl",
        true,
      );
      resumedJob = resumed.jobId;
      assert.notEqual(child().reaped, true);
    } else {
      const resumed = await manager.operation(
        { operation: "resume", task_id: child().taskId, message: "Continue" },
        owner,
      );
      resumedJob = resumed.details.job_id;
    }
    assert.notEqual(resumedJob, jobId);
    await waitUntil("the new attempt to launch", () => launches === 2);
    assert.equal(launched[1].taskId, child().taskId);
    assert.equal(launched[1].attempt, 2);
    assert.equal(launched[1].worktreeRoot, launched[0].worktreeRoot, "the worktree carried over");
  } finally {
    for (const server of servers) await server.close();
    await manager.shutdown(false);
    restoreGoals();
    restore();
    await rm(root, { recursive: true, force: true });
  }
}

test("resume of a worker whose process died passes the worktree activity check", () =>
  resumeDeadWorker());
test("a stopped Goal resumes in its worktree before its old attempt is reaped (#916)", async () => {
  for (const status of ["paused", "blocked"] as const) await resumeDeadWorker(true, status);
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

test("resume of a cancelled worker continues while its automatic reap ends", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-cancelled-worker-resume-"));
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
  // The worker was cancelled and its Pi has exited.
  const child: any = {
    childId: manifest.childId,
    taskId: manifest.taskId,
    attempt: 1,
    directory,
    state: "cancelled",
    started: true,
    exited: true,
    reaped: false,
    launch: { rec: "started" },
    spec: { task: "work", cwd: root },
    operatorCapability: "2".repeat(64),
    notifiedSequence: 0,
  };
  const group: any = {
    id: manifest.groupId,
    owner: "parent",
    background: true,
    cancelled: true,
    mode: "single",
    launchMode: "none",
    children: [child],
  };
  manager.owner = "parent";
  manager.groups.set(group.id, group);
  manager.refresh = async () => {};
  manager.lifecycleContext = () => true;
  manager.tmux.cancelDeadJobs = async () => {};
  manager.reapsOnItsOwn = () => true;
  manager.descendantsReaped = () => true;
  manager.completionDelivered = () => true;
  let endReap = () => {};
  const reapRuns = new Promise<void>((resolve) => (endReap = resolve));
  manager.reapChild = async () => {
    await reapRuns;
  };
  // An automatic reap of the cancelled worker starts while resume checks that it is gone.
  let reap: Promise<void> | undefined;
  manager.tmux.inspect = async () => {
    reap ??= manager.reapSettledChild("parent", group, child);
    await waitUntil("the reap to start", () => manager.reapingChildren.has(child.childId));
    return { dead: true };
  };
  const launchSuccessor = manager.launchSuccessor.bind(manager);
  manager.launchSuccessor = (...args: any[]) => {
    const launched = launchSuccessor(...args);
    endReap();
    return launched;
  };
  const launches: any[] = [];
  manager.launch = async (...args: any[]) => {
    launches.push(args);
    return { details: { job_id: `subagent-job-${"9".repeat(24)}` } };
  };
  try {
    await manager.operation({ operation: "resume", task_id: child.taskId }, "parent");
    await reap;
    assert.equal(launches.length, 1);
    assert.equal(launches[0][5].child, child, "the cancelled attempt is continued");
  } finally {
    endReap();
    await manager.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});
