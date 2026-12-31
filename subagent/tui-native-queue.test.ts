import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { TuiNativeManager } from "./tui-native.ts";
import { TuiWorkerTmux } from "./tui-worker-tmux.ts";
import { TuiWorkerStore } from "./tui-worker-store.ts";
import { TuiWorkerServer } from "./tui-worker-server.ts";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "native-queue-"));
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  );
  const previous = {
    launcher: process.env.PI_TUI_WORKER_LAUNCHER,
    mode: process.env.PI_TUI_WORKER_LAUNCH_MODE,
  };
  process.env.PI_TUI_WORKER_LAUNCHER = "/nix/store/fixture/bin/pi";
  process.env.PI_TUI_WORKER_LAUNCH_MODE = "none";
  const owner = "parent";
  manager.owner = owner;
  const placement = {
    socketPath: join(root, "tmux.sock"),
    serverEpoch: "1:2",
    sessionId: "$1",
    windowId: "@1",
    paneId: "%1",
    ownershipNonce: "1".repeat(64),
  };
  const panes = new Set<string>();
  const launched: any[] = [];
  manager.tmux.resolveCaller = async () => placement;
  manager.observe = async () => {};
  manager.exitFinishedWorker = async () => {};
  manager.observeDescendants = async () => [];
  manager.descendantGroups = () => [];
  manager.tmux.waitReady = async () => {};
  manager.startPrompt = async (_g: any, c: any) => {
    c.started = true;
    c.launch = { rec: "started", confirmedBy: "fixture" };
    c.state = "running";
  };
  manager.tmux.stopFailedStartup = async (manifest: any) => {
    panes.delete(manifest.childId);
  };
  manager.tmux.stopUncommittedStartup = async () => {};
  const allocate = async (input: any) => {
    launched.push(input);
    panes.add(input.childId);
    const store = new TuiWorkerStore(input.directory, true);
    const manifest = {
      protocol: 1,
      ownerSessionId: owner,
      runtimeId: "runtime",
      groupId: input.groupId,
      taskId: input.taskId,
      childId: input.childId,
      attempt: input.attempt,
      workerEpoch: "2".repeat(32),
      controlToken: "3".repeat(64),
      controlSocket: store.path("control.sock"),
      sessionFile: store.path("session.jsonl"),
      placement,
      activityCwd: root,
      launchMode: "none",
    };
    store.writeManifest(manifest as any);
    return manifest;
  };
  manager.tmux.launch = allocate;
  const start = (count = 1) =>
    manager.launch(
      {
        background: true,
        tasks: Array.from({ length: count }, (_, i) => ({ task: `Task ${i}`, worktree: false })),
      },
      owner,
      root,
    );
  return {
    root,
    manager,
    owner,
    panes,
    launched,
    allocate,
    start,
    async close() {
      await manager.shutdown(false);
      if (previous.launcher === undefined) delete process.env.PI_TUI_WORKER_LAUNCHER;
      else process.env.PI_TUI_WORKER_LAUNCHER = previous.launcher;
      if (previous.mode === undefined) delete process.env.PI_TUI_WORKER_LAUNCH_MODE;
      else process.env.PI_TUI_WORKER_LAUNCH_MODE = previous.mode;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("parent job identity uses the exact native child and its physical checkout", async () => {
  const f = fixture();
  try {
    const started = await f.start();
    await f.manager.refresh(f.owner);
    const c = f.manager.groups.get(started.details.job_id).children[0];
    const store = new TuiWorkerStore(c.directory);
    const m = {
      ...store.readManifest(),
      launchMode: "agentsh-child" as const,
      panePid: 123,
      paneProcessToken: "123:456",
    };
    const scope = { ...m, ownerRuntimeEpoch: "runtime" };
    assert.throws(() => f.manager.parentJobIdentity(scope));
    store.writeManifest(m);
    assert.deepEqual(f.manager.parentJobIdentity(scope), {
      sessionId: f.owner,
      childId: m.childId,
      cwd: f.root,
      // The background-job placement check compares shared/process-identity tokens.
      placement: { ...m.placement, panePid: 123, paneStartToken: "linux-proc:456" },
    });
    const offered: string[] = [];
    const worker = new TuiWorkerServer(store, {
      isIdle: () => true,
      send(_message, _mode, _source, jobId) {
        offered.push(jobId!);
      },
      abort() {},
      shutdown() {},
    });
    try {
      await worker.start();
      const jobId = `job-${"f".repeat(24)}`;
      assert.equal(await f.manager.jobCompletion(f.owner, m.childId, jobId, "Finished"), true);
      assert.deepEqual(offered, [jobId]);
    } finally {
      await worker.close();
    }
    for (const change of [
      { childId: "foreign" },
      { ownerSessionId: "foreign" },
      { workerEpoch: "replaced" },
      { attempt: 2 },
    ])
      assert.throws(() => f.manager.parentJobIdentity({ ...scope, ...change }));
    const hc = {
      backend: "hc",
      socketPath: "/tmp/hc.sock",
      paneId: "p1",
      ownershipNonce: "a".repeat(64),
      windowId: "w1",
      herdr: { socketPath: "/tmp/herdr.sock", workspaceId: "ws1", paneId: "hp1" },
    };
    store.writeManifest({ ...m, execution: "hc", placement: hc } as any);
    assert.deepEqual(f.manager.parentJobIdentity(scope).placement, hc);
    store.writeManifest({ ...m, activityCwd: tmpdir() });
    c.activityCwd = tmpdir();
    assert.throws(() => f.manager.parentJobIdentity(scope));
  } finally {
    await f.close();
  }
});

test(
  "unrelated reap and status complete during allocation (#988)",
  { timeout: 15000 },
  async () => {
    const f = fixture();
    const blocked = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const queued = Promise.withResolvers<void>();
    let queue = Promise.resolve();
    try {
      f.manager.backgroundRefresh = () => {};
      const finished = await f.start();
      const g = f.manager.groups.get(finished.details.job_id);
      g.cancelled = true;
      g.children[0].state = "cancelled";
      g.children[0].started = true;
      await f.allocate({ ...g.children[0], groupId: g.id });
      f.manager.save(g);
      f.manager.tmux.launch = async (input: any) => {
        entered.resolve();
        await blocked.promise;
        return f.allocate(input);
      };
      const started = await f.start();
      const refreshing = f.manager.refresh(f.owner);
      await entered.promise;
      const status = await f.manager.operation(
        {
          operation: "status",
          job_id: started.details.job_id,
        },
        f.owner,
      );
      assert.equal(status.details.group.children[0].status, "launching");
      // New delegation and controls do not join another group's blocked allocation.
      const control = await f.start();
      const cancelled = await f.manager.operation(
        { operation: "cancel", job_id: control.details.job_id },
        f.owner,
      );
      assert.equal(cancelled.details.group.children[0].status, "cancelled");
      f.manager.tmux.reap = async (manifest: any) => {
        queue = f.manager.serial(async () => {
          queued.resolve();
          await blocked.promise;
        });
        await queued.promise;
        f.panes.delete(manifest.childId);
      };
      const reaped = await f.manager.operation({ operation: "reap", job_id: g.id }, f.owner);
      assert.equal(reaped.details.group.reaping, false);
      assert.equal(reaped.details.group.children[0].reaped, true);
      assert.equal(f.panes.size, 0);
      blocked.resolve();
      await refreshing;
    } finally {
      blocked.resolve();
      await queue;
      await f.close();
    }
  },
);

test(
  "parallel launch reserves four children and keeps the remaining two pending",
  { timeout: 15000 },
  async () => {
    const f = fixture();
    const blocked = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    let launching = 0;
    try {
      f.manager.tmux.launch = async (input: any) => {
        if (++launching === 4) entered.resolve();
        await blocked.promise;
        return f.allocate(input);
      };
      const started = await f.start(6);
      await entered.promise;
      const g = f.manager.groups.get(started.details.job_id);
      assert.deepEqual(
        g.children.map((c: any) => c.state),
        ["launching", "launching", "launching", "launching", "pending", "pending"],
      );
      blocked.resolve();
      await f.manager.refresh(f.owner);
      assert.equal(f.launched.length, 4);
    } finally {
      blocked.resolve();
      await f.close();
    }
  },
);

test("single, parallel, chain and Goal launches return IDs before allocation", async () => {
  for (const mode of ["single", "parallel", "chain", "goal"]) {
    const f = fixture();
    try {
      f.manager.backgroundRefresh = () => {};
      const spec = { task: "Task", worktree: false };
      const result =
        mode === "goal"
          ? await f.manager.launchGoal(f.owner, f.root, spec, {
              entryId: "11111111-1111-1111-1111-111111111111",
              policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
              goalTools: ["goal_complete", "goal_blocked", "goal_wait", "update_progress"],
            })
          : await f.manager.launch(
              mode === "parallel"
                ? { tasks: [spec, spec] }
                : mode === "chain"
                  ? { chain: [spec, { ...spec, task: "Use {previous}" }] }
                  : spec,
              f.owner,
              f.root,
            );
      assert.ok(mode === "goal" ? result.jobId : result.details.job_id);
      assert.ok(mode === "goal" ? result.childId : result.details.group.children[0].child_id);
      assert.equal(f.launched.length, 0);
      if (mode === "goal") await f.manager.awaitGoalReady(f.owner, result);
      else await f.manager.refresh(f.owner);
      await f.manager.shutdown();
      assert.ok(f.panes.size > 0);
    } finally {
      await f.close();
    }
  }
});

test("a Pi Auto Goal waits out its launch's readiness before its Goal starts", async (t) => {
  const f = fixture();
  const ready = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  try {
    // The launch holds its group's refresh until the worker is ready. A Pi Auto controller
    // boots its MicroVM first, which takes minutes.
    f.manager.tmux.waitReady = async () => {
      waiting.resolve();
      await ready.promise;
    };
    const result = await f.manager.launchGoal(
      f.owner,
      f.root,
      { task: "Task", worktree: false },
      {
        entryId: "11111111-1111-1111-1111-111111111111",
        policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
        goalTools: ["goal_complete", "goal_blocked", "goal_wait", "update_progress"],
      },
    );
    await waiting.promise;
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const native = f.manager.awaitGoalReady(f.owner, result);
    const piAuto = f.manager.awaitGoalReady(f.owner, { ...result, backend: "pi-auto" });
    let piAutoSettled = false;
    piAuto.then(
      () => (piAutoSettled = true),
      () => (piAutoSettled = true),
    );
    t.mock.timers.tick(5 * 60_000);
    // A native worker that isn't ready within the refresh bound is reported.
    await assert.rejects(native);
    assert.equal(piAutoSettled, false);
    t.mock.timers.reset();
    ready.resolve();
    await piAuto;
  } finally {
    t.mock.timers.reset();
    ready.resolve();
    await f.close();
  }
});

test("a Pi Auto Goal whose VM never becomes ready fails closed after its bound", async (t) => {
  const f = fixture();
  const waiting = Promise.withResolvers<void>();
  const never = Promise.withResolvers<void>();
  try {
    f.manager.tmux.waitReady = async () => {
      waiting.resolve();
      await never.promise;
    };
    const result = await f.manager.launchGoal(
      f.owner,
      f.root,
      { task: "Task", worktree: false },
      {
        entryId: "11111111-1111-1111-1111-111111111111",
        policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
        goalTools: ["goal_complete", "goal_blocked", "goal_wait", "update_progress"],
      },
    );
    await waiting.promise;
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let settled = false;
    const piAuto = f.manager.awaitGoalReady(f.owner, { ...result, backend: "pi-auto" });
    piAuto.then(
      () => (settled = true),
      () => (settled = true),
    );
    t.mock.timers.tick(11 * 60_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, false);
    t.mock.timers.tick(60_000 + 1);
    await assert.rejects(piAuto);
  } finally {
    t.mock.timers.reset();
    never.resolve();
    await f.close();
  }
});

for (const stage of ["allocation", "readiness"]) {
  test(`cancel fences an in-flight ${stage} and removes its pane`, { timeout: 15000 }, async () => {
    const f = fixture();
    const blocked = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    let prompted = false;
    try {
      const block = async () => {
        entered.resolve();
        await blocked.promise;
      };
      if (stage === "allocation")
        f.manager.tmux.launch = async (input: any) => {
          await block();
          return f.allocate(input);
        };
      else f.manager.tmux.waitReady = block;
      f.manager.startPrompt = async () => {
        prompted = true;
      };
      const started = await f.start();
      await entered.promise;
      const g = f.manager.groups.get(started.details.job_id);
      const cancellation = f.manager.operation({ operation: "cancel", job_id: g.id }, f.owner);
      assert.equal(f.manager.cancellationPending(g.children[0]), true);
      blocked.resolve();
      await cancellation;
      await f.manager.refresh(f.owner);
      assert.equal(g.children[0].state, "cancelled");
      assert.equal(g.children[0].launch.rec, "failed");
      assert.equal(prompted, false);
      assert.equal(f.panes.size, 0);
    } finally {
      blocked.resolve();
      await f.close();
    }
  });
}

test("a launch that returns after its cancel deadline still removes its late pane", async () => {
  const f = fixture();
  const blocked = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  try {
    f.manager.tmux.launch = async (input: any) => {
      entered.resolve();
      await blocked.promise;
      return f.allocate(input);
    };
    const started = await f.start();
    await entered.promise;
    const g = f.manager.groups.get(started.details.job_id);
    g.children[0].launch.deadline = 0;
    await f.manager.operation({ operation: "cancel", job_id: g.id }, f.owner);
    assert.equal(g.children[0].state, "cancelled");
    blocked.resolve();
    await f.manager.refresh(f.owner);
    assert.equal(g.children[0].state, "cancelled");
    assert.equal(f.panes.size, 0);
  } finally {
    blocked.resolve();
    await f.close();
  }
});

test("pane allocation shares a window without blocking another group", async () => {
  const f = fixture();
  const blocked = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const allocations: any[] = [];
  try {
    f.manager.tmux.commitLaunch = async (input: any) => {
      allocations.push(input);
      if (input.childId === "first") {
        entered.resolve();
        await blocked.promise;
      }
      return { placement: { windowId: input.groupWindowId ?? "@2" } };
    };
    const input = {
      caller: { socketPath: "/unused", serverEpoch: "1:2" },
      ownerSessionId: f.owner,
      groupId: "group",
    };
    const allocate = (childId: string, groupId = "group") =>
      f.manager.tmux.commitGroupLaunch({ ...input, childId, groupId }, {}, () => {});
    const first = allocate("first");
    await entered.promise;
    const second = allocate("second");
    await allocate("unrelated", "another");
    assert.deepEqual(
      allocations.map((input) => input.childId),
      ["first", "unrelated"],
    );
    blocked.resolve();
    await Promise.all([first, second]);
    assert.equal(allocations[2].groupWindowId, "@2");
  } finally {
    blocked.resolve();
    await f.close();
  }
});

for (const slowFirst of [false, true]) {
  test(
    `slow preparation joins its sibling's published window (${slowFirst ? "slow" : "fast"} first)`,
    { timeout: 15000 },
    async () => {
      const f = fixture();
      const blocked = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      const allocations: any[] = [];
      try {
        f.manager.tmux.launch = TuiWorkerTmux.prototype.launch.bind(f.manager.tmux);
        const caller = await f.manager.tmux.resolveCaller();
        f.manager.tmux.scopeStarted = async () => {};
        f.manager.tmux.terminal.revalidateCaller = async ({ paneId }: { paneId: string }) => {
          if (paneId === "%2") {
            entered.resolve();
            await blocked.promise;
          }
        };
        f.manager.tmux.commitLaunch = async (input: any, launch: any, requestPane: any) => {
          launch.protocol.authorize("processCreated");
          requestPane();
          launch.protocol.completed("processCreated");
          allocations.push(input);
          launch.protocol.authorize("manifestSaved");
          launch.protocol.completed("manifestSaved");
          return { placement: { windowId: input.groupWindowId ?? `@${allocations.length}` } };
        };
        const input = {
          ownerSessionId: f.owner,
          groupId: `subagent-job-${"a".repeat(24)}`,
          attempt: 1,
          cwd: f.root,
          caller,
          parentDisposition: "native",
          launcher: process.execPath,
          launchMode: "none",
          workerExtension: join(f.root, "fake-extension.ts"),
        };
        const launch = (digit: string) =>
          f.manager.tmux.launch({
            ...input,
            caller: { ...caller, paneId: `%${digit}` },
            directory: join(f.root, "workers", digit.repeat(24)),
            taskId: `subagent-task-${digit.repeat(24)}`,
            childId: `subagent-child-${digit.repeat(24)}`,
          });
        // Force the slow sibling to arrive first in one case, regardless of filesystem order.
        const slow = slowFirst ? launch("2") : undefined;
        if (slowFirst) await entered.promise;
        const first = launch("1");
        const second = slow ?? launch("2");
        await entered.promise;
        await first;
        blocked.resolve();
        await second;
        assert.equal(allocations[1].groupWindowId, "@1");
      } finally {
        blocked.resolve();
        await f.close();
      }
    },
  );
}

test("Goal reap facts stay outside the queue and reject a changed child snapshot", async () => {
  const f = fixture();
  const blocked = Promise.withResolvers<boolean>();
  const entered = Promise.withResolvers<void>();
  try {
    f.manager.backgroundRefresh = () => {};
    const started = await f.start();
    const g = f.manager.groups.get(started.details.job_id);
    const child = g.children[0];
    child.state = "waiting";
    child.workerSessionId = "worker";
    child.runSequence = 1;
    f.manager.goalDone = () => true;
    f.manager.finishedRun = () => true;
    f.manager.finishedGoalOwner = async () => {
      entered.resolve();
      return blocked.promise;
    };
    f.manager.reapChild = async () => assert.fail("Stale facts cannot authorize reap");
    const reaping = f.manager.reapGroup(g, f.owner, [], {});
    await entered.promise;
    await f.manager.serial(async () => {
      child.runSequence = 2;
    });
    blocked.resolve(true);
    await assert.rejects(reaping);
    assert.notEqual(child.reaped, true);
  } finally {
    blocked.resolve(false);
    await f.close();
  }
});
