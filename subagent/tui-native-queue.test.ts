import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { TuiNativeManager } from "./tui-native.ts";
import { TuiWorkerTmux } from "./tui-worker-tmux.ts";
import { TuiWorkerStore } from "./tui-worker-store.ts";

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
      presentation: "background",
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

test(
  "unrelated reap and status complete during allocation (#988)",
  { timeout: 15000 },
  async () => {
    const f = fixture();
    const blocked = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    try {
      f.manager.backgroundRefresh = () => {};
      const finished = await f.start();
      const g = f.manager.groups.get(finished.details.job_id);
      g.cancelled = true;
      g.children[0].state = "cancelled";
      f.manager.save(g);
      f.manager.tmux.launch = async (input: any) => {
        entered.resolve();
        await blocked.promise;
        return f.allocate(input);
      };
      const started = await f.start();
      const refreshing = f.manager.refresh(f.owner);
      await entered.promise;
      const reaped = await f.manager.operation(
        {
          operation: "reap",
          job_id: g.id,
        },
        f.owner,
      );
      assert.equal(reaped.details.group.children[0].reaped, true);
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
      await f.manager.promote(f.owner, control.details.job_id);
      const cancelled = await f.manager.operation(
        { operation: "cancel", job_id: control.details.job_id },
        f.owner,
      );
      assert.equal(cancelled.details.group.children[0].status, "cancelled");
      assert.equal(f.panes.size, 0);
      blocked.resolve();
      await refreshing;
    } finally {
      blocked.resolve();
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

test("a foreground launch waits for its native worker and returns the result", async () => {
  const f = fixture();
  const running = Promise.withResolvers<any>();
  try {
    f.manager.startPrompt = async (_g: any, c: any) => {
      c.started = true;
      c.launch = { rec: "started", confirmedBy: "fixture" };
      c.state = "running";
      running.resolve(c);
    };
    let returned = false;
    const launching = f.manager
      .launch({ task: "Foreground task", worktree: false }, f.owner, f.root)
      .finally(() => (returned = true));
    const child = await running.promise;
    assert.equal(f.launched[0].foreground, true);
    assert.equal(returned, false, "the parent waits while its worker runs");
    child.state = "completed";
    const result = await launching;
    assert.equal(result.details.operation, "result");
    assert.equal(result.details.group.status, "completed");
  } finally {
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
    assert.equal(f.manager.tmux.groupLaunches.size, 0);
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
        f.manager.tmux.epoch = async () => caller.serverEpoch;
        f.manager.tmux.scopeStarted = async () => {};
        f.manager.tmux.locate = async (_socket: string, paneId: string) => {
          if (paneId === "%2") {
            entered.resolve();
            await blocked.promise;
          }
          return { ...caller, paneId };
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
          foreground: false,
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
        assert.equal(f.manager.tmux.groupLaunches.size, 0);
        assert.equal(f.manager.tmux.groupLaunchUsers.size, 0);
      } finally {
        blocked.resolve();
        await f.close();
      }
    },
  );
}

test(
  "an admitted reap finalizes while another operation holds the queue",
  { timeout: 5000 },
  async () => {
    const f = fixture(),
      cleanup = Promise.withResolvers<void>(),
      entered = Promise.withResolvers<void>();
    const blocked = Promise.withResolvers<void>(),
      queued = Promise.withResolvers<void>();
    let queue = Promise.resolve();
    try {
      f.manager.backgroundRefresh = () => {};
      const started = await f.start(),
        group = f.manager.groups.get(started.details.job_id);
      const child = group.children[0];
      await f.allocate({ ...child, groupId: group.id });
      child.state = "cancelled";
      child.started = true;
      f.manager.save(group);
      f.manager.tmux.reap = async () => {
        entered.resolve();
        await cleanup.promise;
      };
      const reap = f.manager.operation({ operation: "reap", job_id: group.id }, f.owner);
      await entered.promise;
      queue = f.manager.serial(async () => {
        queued.resolve();
        await blocked.promise;
      });
      await queued.promise;
      cleanup.resolve();
      const result = await reap;
      assert.equal(result.details.group.reaping, false);
      assert.equal(result.details.group.children[0].reaped, true);
    } finally {
      blocked.resolve();
      cleanup.resolve();
      await queue;
      await f.close();
    }
  },
);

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

test("retained reaped groups publish notices without observing workers", async () => {
  const f = fixture();
  try {
    f.manager.backgroundRefresh = () => {};
    const started = await f.start();
    const g = f.manager.groups.get(started.details.job_id);
    g.children[0].state = "failed";
    g.children[0].reaped = true;
    g.children[0].error = "Retained failure";
    let notices = 0;
    f.manager.notifyTerminal = () => {
      notices++;
    };
    f.manager.observe = async () => assert.fail("Reaped workers need no observation");
    await f.manager.refresh(f.owner);
    assert.equal(notices, 1);
  } finally {
    await f.close();
  }
});
