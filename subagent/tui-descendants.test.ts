import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { processIdentityEnvironment } from "../shared/process-identity.mjs";
import { processIdentity, processIsAlive } from "./process-identity.ts";
import { test } from "node:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TuiWorkerStore, atomicPrivateJson, readPrivateJson } from "./tui-worker-store.ts";
import { TuiWorkerServer } from "./tui-worker-server.ts";
import { TuiNativeManager } from "./tui-native.ts";
import { TuiWorkerTmux } from "./tui-worker-tmux.ts";
import { serveGoalWorker } from "./goal-rpc.ts";
import { HeadlessForegroundManager } from "./headless-foreground.ts";
import { callTuiWorker } from "./tui-worker-client.ts";
import {
  ownedWorktrees,
  saveOwnedWorktree,
  serialized as serializeWorktree,
} from "../shared/subagent-worktrees.ts";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { createDelegatedGoalExecutor } from "./goal-executor.ts";
import { DelegatedGoalRegistry } from "../workflows/delegated-goals.ts";
import { goalStoreFixture, savedGoalStore } from "../tests/taskwarrior-store-fixture.ts";
import { openRetainedSession } from "./retained-session.ts";

/** True while some process holds the flock on `path`. */
function lockHeld(path: string) {
  return existsSync(path) && spawnSync("flock", ["-n", "-E", "75", path, "true"]).status === 75;
}

async function waitForBarrier(entered: Promise<void>, flight: Promise<unknown>) {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("Timed out waiting for suspended operation")),
      10_000,
    );
  });
  try {
    await Promise.race([
      entered,
      flight.then(
        () => Promise.reject(new Error("Operation settled before its observation barrier")),
        (error) => Promise.reject(error),
      ),
      timeout,
    ]);
  } finally {
    clearTimeout(timer!);
  }
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "pi-tree-"));
  const groups: any[] = [],
    stores: TuiWorkerStore[] = [],
    manifests: any[] = [];
  for (let i = 0; i < 4; i++) {
    const digit = String(i + 1),
      directory = join(root, "workers", digit.repeat(24));
    const store = new TuiWorkerStore(directory, true);
    const groupId = `subagent-job-${digit.repeat(24)}`;
    const manifest: any = {
      protocol: 1,
      ownerSessionId: i === 3 ? "unrelated" : `session-${i}`,
      taskId: `subagent-task-${digit.repeat(24)}`,
      runtimeId: `runtime-${i}`,
      groupId,
      childId: `subagent-child-${digit.repeat(24)}`,
      attempt: 1,
      workerEpoch: digit.repeat(32),
      controlToken: digit.repeat(64),
      controlSocket: join(directory, "control.sock"),
      sessionFile: join(directory, "session.jsonl"),
      launchMode: "none",
      presentation: "background",
      placement: {
        socketPath: "/tmp/tmux",
        serverEpoch: "1:2",
        sessionId: "$1",
        windowId: `@${i}`,
        paneId: `%${i}`,
        ownershipNonce: digit.repeat(64),
      },
    };
    store.writeManifest(manifest);
    await writeFile(
      manifest.sessionFile,
      JSON.stringify({ type: "session", id: `session-${i + 1}` }) + "\n",
      { mode: 0o600 },
    );
    const report = store.report(1, {
      assistant: { stopReason: "stop", content: [{ type: "text", text: `result-${i}` }] },
    });
    const group = {
      version: 1,
      id: groupId,
      owner: manifest.ownerSessionId,
      createdAt: "2026-01-01",
      mode: "single",
      background: true,
      cancelled: false,
      parentOwnerToken: "dead-owner",
      operatorEnabled: true,
      launcher: "unused",
      launchMode: "none",
      caller: manifest.placement,
      children: [
        {
          childId: manifest.childId,
          taskId: manifest.taskId,
          attempt: 1,
          directory,
          spec: { task: "fixture", cwd: root },
          state: i < 2 ? "completed" : "running",
          reaped: i < 2,
          report: i < 2 ? report : undefined,
          operatorCapability: digit.repeat(64),
          started: true,
          notifiedSequence: 0,
        },
      ],
    };
    groups.push(group);
    stores.push(store);
    manifests.push(manifest);
  }
  // Create the private group directory through the production constructor.
  const initial = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  );
  await initial.shutdown(false);
  for (const g of groups) atomicPrivateJson(join(root, "groups", `${g.id}.json`), g);
  const server = new TuiWorkerServer(stores[2], {
    isIdle: () => true,
    send() {},
    abort() {},
    shutdown() {},
  });
  await server.start();
  server.running(true);
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  );
  manager.owner = "session-0";
  const reaped: string[] = [];
  manager.tmux.reap = async (m: any) => {
    reaped.push(m.childId);
  };
  manager.tmux.inspect = async () => ({ dead: false });
  return {
    root,
    groups,
    server,
    manager,
    reaped,
    stores,
    manifests,
    close: async () => {
      await server.close();
      await manager.shutdown(false);
      await rm(root, { recursive: true, force: true });
    },
  };
}

function prepareFinishedWorktreeProbe(f: any) {
  // Known live workers are retained without a probe. Exercise a finished worker's probe.
  f.groups[2].children[0].state = "completed";
  f.server.settled({ assistant: { stopReason: "stop", content: "nested child done" } });
  const unrelated = f.groups[3];
  unrelated.children[0].activityCwd = f.root;
  f.stores[3].writeManifest({ ...f.manifests[3], activityCwd: f.root });
  atomicPrivateJson(join(f.root, "groups", `${unrelated.id}.json`), unrelated);
  f.manager.groups.set(unrelated.id, unrelated);
}

function prepareAutoReapTree(f: any) {
  const parent = f.groups[0].children[0];
  const descendants = f.groups.slice(1, 3);
  for (const [index, group] of [
    [0, f.groups[0]],
    [1, f.groups[1]],
    [2, f.groups[2]],
  ] as const) {
    const child = group.children[0];
    child.state = "completed";
    child.reaped = false;
    child.exited = true;
    child.lastOutcome = { state: "delivered" };
    child.report ??= f.stores[index].report(1, {
      assistant: { stopReason: "stop", content: `result-${index}` },
    });
    atomicPrivateJson(join(f.root, "groups", `${group.id}.json`), group);
    f.manager.groups.set(group.id, group);
  }
  return { parent, descendants };
}

async function runAutoReapTest(f: any, delivered: boolean) {
  const { parent, descendants } = prepareAutoReapTree(f);
  f.manager.completionDelivered = (id: string) => delivered || id.includes(parent.childId);
  f.manager.notify = () => true;
  f.manager.tmux.inspect = async () => ({ dead: true });
  assert.equal(f.manager.finishedRun(parent), true);
  f.manager.notifyTerminal(f.groups[0], parent);
  assert.notEqual(f.manager.publication(parent).delivered, undefined);
  assert.equal(f.manager.reapsOnItsOwn("session-0", f.groups[0], parent), true);
  await f.manager.refresh("session-0");
  assert.deepEqual(f.reaped, [
    descendants[1].children[0].childId,
    descendants[0].children[0].childId,
    parent.childId,
  ]);
}

test("dead-owner sweep reaps finished groups but leaves live work alone", async () => {
  const f = await fixture();
  try {
    const manager = f.manager;
    manager.owner = "root-session";
    const finished = f.groups.slice(0, 3);
    for (const [index, group] of finished.entries()) {
      const child = group.children[0];
      child.state = index === 0 ? "cancelled" : index === 2 ? "lost" : "completed";
      child.reaped = false;
      child.spec.assignedGoal = index === 0 ? { entryId: "cancelled-goal" } : undefined;
      child.report ??= f.stores[index].report(1, {
        assistant: { stopReason: "stop", content: `finished-${index}` },
      });
      atomicPrivateJson(join(f.root, "groups", `${group.id}.json`), group);
    }
    const liveWorkerGroup = {
      ...f.groups[3],
      id: `subagent-job-${"5".repeat(24)}`,
      owner: "dead-owner-with-live-worker",
      children: [
        {
          ...f.groups[3].children[0],
          childId: `subagent-child-${"5".repeat(24)}`,
          taskId: `subagent-task-${"5".repeat(24)}`,
          state: "running",
          reaped: false,
        },
      ],
    };
    atomicPrivateJson(join(f.root, "groups", `${liveWorkerGroup.id}.json`), liveWorkerGroup);

    manager.ownerProcessGone = async (owner: string) => (owner === "unrelated" ? false : true);
    manager.processEvidence = async () => false;
    manager.descendantGroups = (_owner: string, roots: any[]) =>
      roots?.[0]?.id === finished[0].id ? finished.slice(1) : [];
    manager.observe = async () => {};
    manager.refresh = async () => {};
    manager.tmux.reap = async (manifest: any) => {
      f.reaped.push(manifest.childId);
    };
    const sweep = manager.reapDeadOwnerGroups.bind(manager);
    let resolveSweepStarted!: () => void;
    const sweepStarted = new Promise<void>((resolve) => (resolveSweepStarted = resolve));
    let sweepFlight: Promise<void> | undefined;
    manager.reapDeadOwnerGroups = (owner: string) => {
      sweepFlight = sweep(owner);
      resolveSweepStarted();
      return sweepFlight;
    };
    manager.activate("root-session");
    await sweepStarted;
    await sweepFlight;
    assert.deepEqual(
      f.reaped,
      [...finished].reverse().map((group) => group.children[0].childId),
    );
    for (const group of finished) {
      const saved = readPrivateJson(join(f.root, "groups", `${group.id}.json`)) as any;
      assert.equal(saved.children[0].reaped, true);
    }
    assert.equal(liveWorkerGroup.children[0].reaped, false);
    assert.equal(f.groups[3].children[0].reaped, false);
  } finally {
    await f.close();
  }
});

test("one dead-owner pass reaches roots and lost Goal coordinators past 64 groups", async () => {
  const f = await fixture();
  try {
    const manager = f.manager;
    manager.owner = "current-root";
    manager.observe = async () => {};
    manager.tmux.inspect = async (manifest: any) => ({
      dead: manifest.childId !== f.manifests[3].childId,
    });
    const notices: string[] = [];
    manager.reportTerminalFailure = (message: string) => notices.push(message);
    // A mismatched start token proves the saved owner is gone, even if its PID was reused.
    const deadToken = `${process.pid}:0`;
    for (const [index, group] of f.groups.slice(0, 3).entries()) {
      group.parentOwnerToken = deadToken;
      group.children[0].state = index === 0 ? "lost" : "completed";
      group.children[0].reaped = false;
      if (index === 0) {
        group.children[0].spec.assignedGoal = { entryId: "lost-active-goal" };
        group.children[0].assignedGoalStatus = "active";
      }
      atomicPrivateJson(join(f.root, "groups", `${group.id}.json`), group);
    }
    const extras = [];
    for (let i = 1; i <= 72; i++) {
      const suffix = i.toString(16).padStart(24, "0");
      const group = {
        ...f.groups[0],
        id: `subagent-job-${suffix}`,
        owner: i === 72 ? "live-root" : "session-0",
        parentOwnerToken: i === 72 ? await processIdentity(process.pid) : deadToken,
        children: [
          {
            childId: `subagent-child-${suffix}`,
            taskId: `subagent-task-${suffix}`,
            attempt: 1,
            directory: join(f.root, "workers", suffix),
            spec: { task: "finished before launch", cwd: f.root },
            state: "completed",
            reaped: false,
            started: i === 71, // Missing manifest refuses this one without blocking the pass.
            operatorCapability: "a".repeat(64),
            notifiedSequence: 0,
          },
        ],
      };
      extras.push(group);
      atomicPrivateJson(join(f.root, "groups", `${group.id}.json`), group);
    }
    await manager.reapDeadOwnerGroups("current-root");
    for (const group of [...extras.slice(0, 70), ...f.groups.slice(0, 3)]) {
      const saved = readPrivateJson(join(f.root, "groups", `${group.id}.json`)) as any;
      assert.equal(saved.children[0].reaped, true, group.id);
    }
    assert.deepEqual(
      f.reaped,
      f.groups
        .slice(0, 3)
        .reverse()
        .map((group) => group.children[0].childId),
    );
    for (const group of extras.slice(70)) {
      const saved = readPrivateJson(join(f.root, "groups", `${group.id}.json`)) as any;
      assert.equal(saved.children[0].reaped, false);
    }
    assert.equal(notices.length, 1);
    await manager.reapDeadOwnerGroups("current-root");
    assert.equal(notices.length, 1);
  } finally {
    await f.close();
  }
});

test("automatic reap clears delivered descendants after their owner exits", async () => {
  const f = await fixture();
  try {
    await runAutoReapTest(f, true);
  } finally {
    await f.close();
  }
});

test("automatic reap also clears undelivered descendants after their owner exits", async () => {
  const f = await fixture();
  try {
    await runAutoReapTest(f, false);
  } finally {
    await f.close();
  }
});

test("unfinished worktrees do not exclude automatic worker reap (#656, #932)", async () => {
  const f = await fixture();
  try {
    const { parent, descendants } = prepareAutoReapTree(f);
    for (const group of descendants) {
      group.children[0].reaped = true;
      atomicPrivateJson(join(f.root, "groups", `${group.id}.json`), group);
    }
    f.manager.completionDelivered = () => true;
    f.manager.notify = () => true;
    f.manager.tmux.inspect = async () => ({ dead: true });
    parent.spec.worktreeInfo = {
      path: join(f.root, "worktree"),
      branch: "audit",
      baseCommit: "0".repeat(40),
      includedChanges: false,
    };
    for (const state of ["checkpointed", "partial", "blocked"]) {
      parent.lastOutcome = { state, next_action: "resume" };
      f.manager.notifyTerminal(f.groups[0], parent);
      assert.equal(f.manager.reapsOnItsOwn("session-0", f.groups[0], parent), true, state);
      assert.equal(f.manager.reapsAfterExit(f.groups[0], parent), true, state);
    }
    parent.lastOutcome = { state: "delivered" };
    f.manager.notifyTerminal(f.groups[0], parent);
    assert.equal(f.manager.reapsOnItsOwn("session-0", f.groups[0], parent), true);
    delete parent.spec.worktreeInfo;
    parent.lastOutcome = { state: "checkpointed", next_action: "resume" };
    assert.equal(
      f.manager.reapsOnItsOwn("session-0", f.groups[0], parent),
      true,
      "without a worktree, resume after reap still works",
    );
  } finally {
    await f.close();
  }
});

test("automatic reap leaves a running descendant tree alone", async () => {
  const f = await fixture();
  try {
    for (const [index, group] of [f.groups[0], f.groups[1], f.groups[2]].entries()) {
      const child = group.children[0];
      child.state = index === 1 ? "running" : "completed";
      child.reaped = false;
      child.exited = index !== 1;
      if (index !== 1) child.lastOutcome = { state: "delivered" };
      child.report ??= f.stores[index].report(1, {
        assistant: { stopReason: "stop", content: `result-${index}` },
      });
      atomicPrivateJson(join(f.root, "groups", `${group.id}.json`), group);
      f.manager.groups.set(group.id, group);
    }
    f.manager.completionDelivered = () => true;
    f.manager.notify = () => true;
    const runningChild = f.groups[1].children[0];
    f.manager.tmux.inspect = async (manifest: any) => ({
      dead: manifest.childId !== runningChild.childId,
    });
    await f.manager.refresh("session-0");
    assert.deepEqual(f.reaped, []);
    assert.equal(f.manager.groups.get(f.groups[1].id).children[0].state, "running");
    assert.ok(f.groups.slice(0, 3).every((group) => !group.children[0].reaped));
  } finally {
    await f.close();
  }
});

test("direct group reap ignores an unrelated descendant that never answers (#962)", async () => {
  for (const byChild of [false, true]) {
    const f = await fixture();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    try {
      const target = f.groups[3];
      target.owner = "session-0";
      const child = target.children[0];
      child.state = "completed";
      child.reaped = false;
      child.exited = true;
      child.report = f.stores[3].report(1, {
        assistant: { stopReason: "stop", content: "independent finished work" },
      });
      f.stores[3].writeManifest({ ...f.manifests[3], ownerSessionId: target.owner });
      f.manager.groups.set(target.id, target);
      f.manager.save(target);
      f.manager.tmux.inspect = async () => ({ dead: true });
      f.manager.ownerProcessGone = async () => true;
      const observe = f.manager.observe.bind(f.manager);
      let descendantProbes = 0;
      let targetProbes = 0;
      f.manager.observe = (group: any, worker: any, ...args: any[]) => {
        if (group.id === f.groups[2].id) {
          descendantProbes++;
          return new Promise(() => {});
        }
        if (group.id === target.id) targetProbes++;
        return observe(group, worker, ...args);
      };
      assert.deepEqual(
        f.manager.descendantGroups("session-0").map((group: any) => group.id),
        f.groups.slice(1, 3).map((group) => group.id),
      );
      const result = await f.manager.operation(
        {
          operation: "reap",
          ...(byChild ? { child_id: child.childId } : { job_id: target.id }),
        },
        "session-0",
        controller.signal,
      );
      assert.equal(result.details.job_id, target.id);
      assert.equal(result.details.group.children[0].reaped, true);
      assert.deepEqual(f.reaped, [child.childId]);
      assert.equal(descendantProbes, 0);
      assert.ok(targetProbes > 0);
    } finally {
      clearTimeout(timer);
      controller.abort();
      await f.close();
    }
  }
});

test("intermediate reap names its idle waiting descendant without cancelling it", async () => {
  const f = await fixture();
  try {
    f.server.settled({ assistant: { stopReason: "stop", content: "idle final answer" } });
    f.groups[2].children[0].spec.verification = [{ command: "true" }];
    atomicPrivateJson(join(f.root, "groups", `${f.groups[2].id}.json`), f.groups[2]);
    await assert.rejects(
      f.manager.operation({ operation: "reap", job_id: f.groups[1].id }, "session-0"),
      new RegExp(`${f.groups[2].id}/${f.manifests[2].childId} waiting`),
    );
    assert.deepEqual(f.reaped, []);
    assert.equal(f.server.state.active, false);
    assert.equal(f.server.state.sealed, false);
    assert.equal(f.server.state.parentCancelledIdle, undefined);
  } finally {
    await f.close();
  }
});

test(
  "ancestry observation waits for a published startup header; strict cleanup and " +
    "malformed/oversized headers fail closed",
  async () => {
    const f = await fixture();
    try {
      for (const partial of ["", '{"type":"session","id":"not-yet-published"}']) {
        await writeFile(f.manifests[0].sessionFile, partial, { mode: 0o600 });
        assert.deepEqual(
          f.manager.descendantGroups("session-0"),
          [],
          "partial header grants no descendant reachability",
        );
        assert.throws(
          () => f.manager.descendantGroups("session-0", undefined, undefined, true),
          Error,
        );
      }
      await writeFile(
        f.manifests[0].sessionFile,
        JSON.stringify({ type: "session", id: "session-1" }) + "\n",
        { mode: 0o600 },
      );
      assert.equal(f.manager.descendantGroups("session-0").length, 2);
      assert.equal(f.manager.descendantGroups("session-0", undefined, undefined, true).length, 2);
      for (const malformed of ['{"secret":"must-not-leak"\n', "{}\n", "null\n"]) {
        await writeFile(f.manifests[0].sessionFile, malformed, { mode: 0o600 });
        for (const strict of [false, true])
          assert.throws(
            () => f.manager.descendantGroups("session-0", undefined, undefined, strict),
            (error) => {
              assert.ok(error instanceof Error);
              assert.equal(error.message.includes("must-not-leak"), false);
              return true;
            },
          );
      }
      await writeFile(f.manifests[0].sessionFile, "x".repeat(8192), { mode: 0o600 });
      for (const strict of [false, true])
        assert.throws(
          () => f.manager.descendantGroups("session-0", undefined, undefined, strict),
          Error,
        );
    } finally {
      await f.close();
    }
  },
);

test("reaped native Goal pauses and completes with retained worker identity", async () => {
  const f = await fixture();
  try {
    const group = f.groups[0];
    const child = group.children[0];
    const assignment = {
      entryId: "pending",
      goalTools: ["goal_manage", "goal_complete", "goal_blocked", "goal_wait", "update_progress"],
      policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
    };
    f.manager.groups.set(group.id, group);
    const childIdentity = {
      sessionId: group.owner,
      runtimeId: "runtime-0",
      taskId: child.taskId,
      childId: child.childId,
      jobId: group.id,
      attempt: child.attempt,
      workerEpoch: f.manifests[0].workerEpoch,
    };
    const running = createDelegatedGoalExecutor({
      sessionId: group.owner,
      runtimeId: "runtime-0",
      async launch() {
        return {
          identity: childIdentity,
          model: "fixture",
          async start() {
            return {
              goalId: "native-goal",
              status: "active",
              executionStopped: false,
              waiting: null,
            };
          },
          async resume() {
            throw new Error("unexpected resume");
          },
          async pause() {
            throw new Error("unexpected pause");
          },
          async observe() {
            throw new Error("unexpected observation");
          },
          async stop() {},
        };
      },
    });
    const registry = new DelegatedGoalRegistry(group.owner, running, () => {});
    let state = await registry.mutate(group.owner, {
      action: "goals.create",
      requestId: "create-native",
      expectedGoalId: null,
      objective: "Verify native retained completion",
    });
    let entry = state.entries[0];
    assignment.entryId = entry.id;
    state = await registry.mutate(group.owner, {
      action: "goals.add_task",
      requestId: "task-native",
      expectedGoalId: entry.id,
      expectedEntryRevision: entry.revision,
      text: "Review the native result",
    });
    entry = state.entries[0];
    state = await registry.mutate(group.owner, {
      action: "goals.start",
      requestId: "start-native",
      expectedGoalId: entry.id,
      expectedEntryRevision: entry.revision,
    });
    child.spec.assignedGoal = assignment;
    f.manifests[0].tools = assignment.goalTools;
    f.manifests[0].assignedGoal = assignment;
    f.stores[0].writeManifest(f.manifests[0]);
    child.reaped = false;
    await (f.manager as any).reapChild(group, child);
    assert.equal(child.workerSessionId, "session-1");

    const details = f.manager.goalDetails(group.owner, state.entries[0].child!, entry.id);
    const retainedBytes = await readFile(details.sessionFile);
    const restored = createDelegatedGoalExecutor({
      sessionId: group.owner,
      runtimeId: "restored",
      async verifyStopped() {},
      async retainedCompletion() {
        const manager = await openRetainedSession(details.sessionFile, details.sessionId);
        assert.ok(manager);
        return null; // The retained session has no child completion marker.
      },
      async launch() {
        throw new Error("must not relaunch");
      },
    });
    const restoredRegistry = new DelegatedGoalRegistry(group.owner, restored, () => {}, state);
    state = await restoredRegistry.mutate(group.owner, {
      action: "goals.pause",
      requestId: "pause-native",
      expectedGoalId: state.entries[0].id,
      expectedEntryRevision: state.entries[0].revision,
    });
    assert.equal(state.entries[0].status, "paused");
    assert.equal(details.sessionId, "session-1");
    assert.deepEqual(await readFile(details.sessionFile), retainedBytes);
    state = await restoredRegistry.mutate(group.owner, {
      action: "goals.complete",
      requestId: "complete-native",
      expectedGoalId: state.entries[0].id,
      expectedEntryRevision: state.entries[0].revision,
      user_authorized: true,
      summary: "Reviewed the native child output.",
      taskEvidence: [{ taskId: state.entries[0].tasks[0].id, evidence: "Reviewed the output." }],
    });
    assert.equal(state.entries[0].status, "complete");
    assert.equal(state.entries[0].tasks[0].status, "completed");
    assert.equal(state.entries[0].summary, "Reviewed the native child output.");
  } finally {
    await f.close();
  }
});

test("reaped native Goal rejects a retained session with a different pinned identity", async () => {
  const f = await fixture();
  try {
    const group = f.groups[0];
    const child = group.children[0];
    const entryId = "11111111-1111-4111-8111-111111111111";
    child.spec.assignedGoal = {
      entryId,
      goalTools: ["goal_manage", "goal_complete", "goal_blocked", "goal_wait", "update_progress"],
      policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
    };
    f.manifests[0].tools = child.spec.assignedGoal.goalTools;
    f.manifests[0].assignedGoal = child.spec.assignedGoal;
    f.stores[0].writeManifest(f.manifests[0]);
    child.workerSessionId = "session-1";
    f.manager.groups.set(group.id, group);
    const details = f.manager.goalDetails(
      group.owner,
      {
        taskId: child.taskId,
        childId: child.childId,
        jobId: group.id,
        attempt: child.attempt,
      },
      entryId,
    );
    assert.equal(details.sessionId, "session-1");
    await writeFile(
      details.sessionFile,
      JSON.stringify({ type: "session", id: "foreign-session" }) + "\n",
      { mode: 0o600 },
    );
    await assert.rejects(openRetainedSession(details.sessionFile, details.sessionId), Error);
  } finally {
    await f.close();
  }
});

test("only finished Goal cleanup may reap idle waiting workers", async () => {
  const f = await fixture();
  try {
    const group = f.groups[0];
    const child = group.children[0];
    child.state = "waiting";
    child.reaped = false;
    child.spec.assignedGoal = { entryId: "goal", goalTools: [], policy: {} };
    child.assignedGoalStatus = "complete";
    f.manager.groups.set(group.id, group);
    atomicPrivateJson(join(f.root, "groups", `${group.id}.json`), group);
    f.manager.observe = async () => {};
    let reaped = 0;
    f.manager.reapChild = async () => {
      reaped++;
    };
    await assert.rejects(f.manager.prepareReap("session-0", async () => {}));
    assert.equal(reaped, 0);
    const release = await f.manager.prepareReap("session-0", async () => {}, {
      allowFinishedWaiters: true,
    });
    assert.equal(reaped, 1);
    release();

    child.state = "waiting";
    child.reaped = false;
    child.report = f.stores[0].report(2, {
      assistant: { stopReason: "toolUse", content: "still unfinished" },
    });
    await assert.rejects(
      f.manager.prepareReap("session-0", async () => {}, { allowFinishedWaiters: true }),
    );
    assert.equal(reaped, 1);
  } finally {
    await f.close();
  }
});

test("finished plain coordinators persist accepted idle descendant cancellation", async () => {
  const f = await fixture();
  let coordinatorServer: TuiWorkerServer | undefined;
  let childServer: TuiWorkerServer | undefined;
  try {
    const coordinator = f.groups[0],
      target = f.groups[1],
      nested = f.groups[2];
    nested.children[0].reaped = true;
    nested.children[0].state = "completed";
    nested.children[0].report = f.stores[2].report(2, {
      assistant: { stopReason: "stop", content: "nested worker done" },
    });
    coordinator.children[0].reaped = false;
    coordinator.children[0].state = "completed";
    coordinator.children[0].report = f.stores[0].report(2, {
      assistant: { stopReason: "stop", content: "coordinator done" },
    });
    target.children[0].reaped = false;
    target.children[0].state = "waiting";
    target.children[0].report = f.stores[1].report(2, {
      assistant: { stopReason: "stop", content: "worker done" },
    });
    atomicPrivateJson(join(f.root, "groups", `${coordinator.id}.json`), coordinator);
    atomicPrivateJson(join(f.root, "groups", `${target.id}.json`), target);
    atomicPrivateJson(join(f.root, "groups", `${nested.id}.json`), nested);
    f.manager.groups.set(coordinator.id, coordinator);
    coordinatorServer = new TuiWorkerServer(f.stores[0], {
      isIdle: () => true,
      send() {},
      abort() {},
      shutdown() {},
      async prepareJobReap(preserve) {
        await preserve({ jobs: [] });
        return () => {};
      },
    });
    childServer = new TuiWorkerServer(f.stores[1], {
      isIdle: () => true,
      send() {},
      abort() {},
      shutdown() {},
      async prepareJobReap(preserve) {
        await preserve({ jobs: [] });
        return () => {};
      },
    });
    await coordinatorServer.start();
    coordinatorServer.settled({ assistant: { stopReason: "stop", content: "coordinator done" } });
    await childServer.start();
    childServer.settled({ assistant: { stopReason: "stop", content: "worker done" } });
    const result = await f.manager.operation(
      { operation: "cancel", child_id: f.manifests[1].childId },
      "session-0",
    );
    assert.equal(result.details.child_id, f.manifests[1].childId);
    assert.equal(childServer.state.parentCancelledIdle, true);
    f.manager.tmux.inspect = async (manifest: any) => ({
      dead: manifest.childId === f.manifests[0].childId,
    });
    await f.manager.operation({ operation: "list" }, "session-0");
    const persisted = readPrivateJson(join(f.root, "groups", `${target.id}.json`)) as any;
    assert.equal(persisted.children[0].state, "cancelled");
    f.manager.tmux.reap = async (manifest: any) => {
      const reaped = await callTuiWorker(manifest, { operation: "prepare_reap" });
      assert.equal(reaped.ok, true, JSON.stringify(reaped));
    };
    await f.manager.operation({ operation: "reap", job_id: target.id }, "session-0");
    const reapedTarget = readPrivateJson(join(f.root, "groups", `${target.id}.json`)) as any;
    assert.equal(reapedTarget.children[0].reaped, true);
    await f.manager.operation({ operation: "reap", job_id: coordinator.id }, "session-0");
    assert.equal(coordinatorServer.state.sealed, true);
    assert.equal(childServer.state.sealed, true);
    assert.equal(f.manager.groups.get(coordinator.id).children[0].reaped, true);
  } finally {
    await childServer?.close();
    await coordinatorServer?.close();
    await f.close();
  }
});

for (const ownerProof of ["finished", "stopped"] as const)
  test(
    `root cancels and reaps an unallocated Pending descendant after ${ownerProof} owner ` + "proof",
    async () => {
      const f = await fixture();
      let coordinatorServer: TuiWorkerServer | undefined;
      try {
        const coordinator = f.groups[0];
        const target = f.groups[1];
        const pending = target.children[0];
        coordinator.children[0].reaped = false;
        coordinator.children[0].state = "completed";
        coordinator.children[0].report = f.stores[0].report(2, {
          assistant: { stopReason: "stop", content: "coordinator done" },
        });
        pending.state = "pending";
        pending.reaped = false;
        pending.started = false;
        pending.report = undefined;
        pending.lastOutcome = undefined;
        pending.reportOutcome = undefined;
        pending.launch = { rec: "failed", started: false, noEffect: false };
        atomicPrivateJson(join(f.root, "groups", `${coordinator.id}.json`), coordinator);
        atomicPrivateJson(join(f.root, "groups", `${target.id}.json`), target);
        await rm(pending.directory, { recursive: true, force: true });
        f.manager.groups.set(coordinator.id, coordinator);
        f.manager.tmux.inspect = async () => ({ dead: false });
        f.manager.finishedCoordinatorOwner = async () => ownerProof === "finished";
        f.manager.stoppedGoalOwner = async () => ownerProof === "stopped";
        coordinatorServer = new TuiWorkerServer(f.stores[0], {
          isIdle: () => true,
          send() {},
          abort() {},
          shutdown() {},
        });
        await coordinatorServer.start();
        coordinatorServer.settled({
          assistant: { stopReason: "stop", content: "coordinator done" },
        });
        const cancelled = await f.manager.operation(
          { operation: "cancel", job_id: target.id, child_id: pending.childId },
          "session-0",
        );
        assert.equal(cancelled.details.child_id, pending.childId);
        assert.equal(cancelled.details.worker_allocated, false);
        assert.equal(cancelled.details.child_status, "cancelled");
        assert.equal(existsSync(pending.directory), false, "no child worker was allocated");
        const savedCancelled = readPrivateJson(join(f.root, "groups", `${target.id}.json`)) as any;
        assert.equal(savedCancelled.children[0].state, "cancelled");
        // Finished/stopped proof permits cancellation, not foreign-namespace reap
        // while the owner's process is still alive.
        await assert.rejects(
          f.manager.operation({ operation: "reap", job_id: target.id }, "session-0"),
          Error,
        );
        const retained = readPrivateJson(join(f.root, "groups", `${target.id}.json`)) as any;
        assert.equal(retained.children[0].reaped, false);
        f.manager.tmux.inspect = async (manifest: any) => ({
          dead: manifest.childId === f.manifests[0].childId,
        });
        await f.manager.operation({ operation: "reap", job_id: target.id }, "session-0");
        const savedReaped = readPrivateJson(join(f.root, "groups", `${target.id}.json`)) as any;
        assert.equal(savedReaped.children[0].reaped, true);
      } finally {
        await coordinatorServer?.close();
        await f.close();
      }
    },
  );

test("interrupted plain coordinator gates do not block idle descendant cancellation", async () => {
  const f = await fixture();
  let coordinatorServer: TuiWorkerServer | undefined;
  let childServer: TuiWorkerServer | undefined;
  try {
    const coordinator = f.groups[0],
      target = f.groups[1],
      gates = [{ command: "unavailable coordinator check" }];
    f.manifests[0].verification = gates;
    f.stores[0].writeManifest(f.manifests[0]);
    coordinator.children[0].reaped = false;
    coordinator.children[0].state = "completed";
    coordinator.children[0].spec.verification = gates;
    coordinator.children[0].report = f.stores[0].report(2, {
      assistant: { stopReason: "stop", content: "coordinator done" },
    });
    target.children[0].reaped = false;
    target.children[0].state = "waiting";
    atomicPrivateJson(join(f.root, "groups", `${coordinator.id}.json`), coordinator);
    atomicPrivateJson(join(f.root, "groups", `${target.id}.json`), target);
    f.manager.groups.set(coordinator.id, coordinator);
    coordinatorServer = new TuiWorkerServer(f.stores[0], {
      isIdle: () => true,
      send() {},
      abort() {},
      shutdown() {},
    });
    childServer = new TuiWorkerServer(f.stores[1], {
      isIdle: () => true,
      send() {},
      abort() {},
      shutdown() {},
    });
    await coordinatorServer.start();
    coordinatorServer.settled({ assistant: { stopReason: "stop", content: "coordinator done" } });
    await childServer.start();
    childServer.settled({ assistant: { stopReason: "stop", content: "worker done" } });
    coordinatorServer.state.verification = {
      version: 1,
      identity: {
        ownerSessionId: f.manifests[0].ownerSessionId,
        taskId: f.manifests[0].taskId,
        childId: f.manifests[0].childId,
        attempt: f.manifests[0].attempt,
        workerEpoch: f.manifests[0].workerEpoch,
        runtimeId: f.manifests[0].runtimeId,
        cwd: f.root,
      },
      contract: "interrupted-fixture",
      status: "interrupted",
      runs: [],
    };

    const result = await f.manager.operation(
      { operation: "cancel", child_id: f.manifests[1].childId },
      "session-0",
    );
    assert.equal(result.details.child_id, f.manifests[1].childId);
    assert.equal(childServer.state.parentCancelledIdle, true);
    await assert.rejects(
      f.manager.operation({ operation: "reap", job_id: coordinator.id }, "session-0"),
    );
    assert.equal(coordinatorServer.state.sealed, false);
  } finally {
    await childServer?.close();
    await coordinatorServer?.close();
    await f.close();
  }
});

test(
  "parent cancels idle descendants and reaps only under a fresh final Goal",
  { timeout: 15_000 },
  async () => {
    const f = await fixture();
    let childServer: TuiWorkerServer | undefined;
    let coordinatorManager: any;
    let coordinatorServer: TuiWorkerServer | undefined;
    let goalServer: Awaited<ReturnType<typeof serveGoalWorker>> | undefined;
    try {
      const assignment = {
        entryId: "11111111-1111-4111-8111-111111111111",
        policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
        goalTools: ["goal_manage", "goal_complete", "goal_blocked", "goal_wait", "update_progress"],
      };
      const coordinator = {
        ...f.manifests[0],
        tools: assignment.goalTools,
        assignedGoal: assignment,
      };
      f.stores[0].writeManifest(coordinator);
      f.manifests[0].tools = assignment.goalTools;
      f.manifests[0].assignedGoal = assignment;
      f.groups[0].children[0].spec.assignedGoal = assignment;
      f.groups[0].children[0].reaped = false;
      f.groups[0].children[0].state = "waiting";
      f.manager.groups.set(f.groups[0].id, f.groups[0]);
      atomicPrivateJson(join(f.root, "groups", `${f.groups[0].id}.json`), f.groups[0]);
      let childAborts = 0;
      let coordinatorAborts = 0;
      childServer = new TuiWorkerServer(f.stores[1], {
        isIdle: () => true,
        send() {},
        abort() {
          childAborts++;
        },
        shutdown() {},
        async prepareJobReap(preserve) {
          await preserve({ jobs: [] });
          return () => {};
        },
      });
      coordinatorManager = new TuiNativeManager(
        f.root,
        () => "native",
        () => true,
        16,
      );
      coordinatorManager.owner = "session-1";
      coordinatorManager.tmux.reap = async (manifest: any) => {
        const result = await callTuiWorker(manifest, { operation: "prepare_reap" });
        assert.equal(result.ok, true, JSON.stringify(result));
      };
      coordinatorServer = new TuiWorkerServer(f.stores[0], {
        isIdle: () => true,
        goalState: () => ({ entryId: assignment.entryId, status: goalStatus }),
        send() {},
        abort() {
          coordinatorAborts++;
        },
        shutdown() {},
        async prepareJobReap(preserve, options) {
          return await coordinatorManager.prepareReap("session-1", preserve, options);
        },
      });
      const identity = {
        sessionId: coordinator.ownerSessionId,
        runtimeId: coordinator.runtimeId,
        taskId: coordinator.taskId,
        childId: coordinator.childId,
        jobId: coordinator.groupId,
        attempt: coordinator.attempt,
        workerEpoch: coordinator.workerEpoch,
      };
      let goalStatus = "active";
      const observedGoalId = assignment.entryId;
      goalServer = await serveGoalWorker({
        path: join(f.root, "workers", "1".repeat(24), "goal.sock"),
        token: coordinator.controlToken,
        identity,
        isCurrent: () => true,
        async handle() {
          return {
            goalId: observedGoalId,
            status: goalStatus,
            executionStopped: true,
          };
        },
      });
      await childServer.start();
      childServer.settled({ assistant: { stopReason: "stop", content: "idle" } });
      f.groups[1].children[0].reaped = false;
      f.groups[1].children[0].state = "waiting";
      f.groups[1].children[0].report = childServer.state.lastReport;
      atomicPrivateJson(join(f.root, "groups", `${f.groups[1].id}.json`), f.groups[1]);
      f.groups[2].children[0].state = "completed";
      f.groups[2].children[0].reaped = true;
      f.groups[2].children[0].report = f.stores[2].report(2, {
        assistant: { stopReason: "stop", content: "nested worker" },
      });
      atomicPrivateJson(join(f.root, "groups", `${f.groups[2].id}.json`), f.groups[2]);
      coordinatorManager.groups.set(f.groups[1].id, f.groups[1]);
      await coordinatorServer.start();
      coordinatorServer.settled({ assistant: { stopReason: "stop", content: "goal done" } });
      f.manager.tmux.reap = async (manifest: any) => {
        const result = await callTuiWorker(manifest, { operation: "prepare_reap" });
        assert.equal(result.ok, true, JSON.stringify(result));
      };
      coordinatorManager.activate("session-1");
      await assert.rejects(
        f.manager.operation(
          {
            operation: "cancel",
            child_id: f.manifests[1].childId,
            task_id: f.groups[1].children[0].taskId,
          },
          "session-0",
        ),
      );
      assert.equal(childServer.state.parentCancelledIdle, undefined);
      goalStatus = "complete";
      coordinatorServer.running(true);
      coordinatorServer.settled({ assistant: { stopReason: "stop", content: "goal done" } });
      childServer.running(true);
      await assert.rejects(
        f.manager.operation({ operation: "reap", job_id: f.groups[0].id }, "session-0"),
      );
      assert.equal(coordinatorServer.state.sealed, false);
      assert.equal(childServer.state.sealed, false);
      assert.equal(childAborts, 0);
      assert.equal(coordinatorAborts, 0);
      childServer.settled({ assistant: { stopReason: "stop", content: "idle" } });
      const cancelled = await f.manager.operation(
        { operation: "cancel", child_id: f.manifests[1].childId },
        "session-0",
      );
      assert.equal(cancelled.details.child_id, f.manifests[1].childId);
      assert.equal(childServer.state.parentCancelledIdle, true);
      await coordinatorManager.refresh("session-1");
      const persisted = readPrivateJson(join(f.root, "groups", `${f.groups[1].id}.json`)) as any;
      assert.equal(persisted.children[0].state, "cancelled");
      assert.equal(childAborts, 0);
      assert.equal(coordinatorAborts, 0);
      await f.manager.operation({ operation: "reap", job_id: f.groups[0].id }, "session-0");
      assert.equal(coordinatorServer.state.sealed, true);
      assert.equal(childServer.state.sealed, true);
      assert.equal(f.manager.groups.get(f.groups[0].id).children[0].reaped, true);
    } finally {
      await goalServer?.close();
      await childServer?.close();
      await coordinatorServer?.close();
      await coordinatorManager?.shutdown(false);
      await f.close();
    }
  },
);

test(
  "reserved worktree inventory follows exact session ancestry including nested headless and " +
    "excludes foreign owners",
  async () => {
    const f = await fixture();
    const foreground: any = new HeadlessForegroundManager(
      f.root,
      () => "native",
      () => false,
      16,
    );
    try {
      const digit = "e".repeat(24),
        childId = `subagent-child-${digit}`,
        taskId = `subagent-task-${digit}`;
      const group = {
        version: 1,
        id: `subagent-job-${digit}`,
        owner: "session-2",
        ownerToken: "fixture",
        createdAt: new Date().toISOString(),
        mode: "single",
        cancelled: false,
        launchMode: "none",
        launcher: "unused",
        children: [
          {
            childId,
            taskId,
            attempt: 1,
            directory: join(f.root, "workers", digit),
            spec: { task: "nested flat fixture", cwd: f.root },
            status: "reaped",
            reaped: true,
            started: true,
            ownerToken: "fixture",
            operatorCapability: "e".repeat(64),
          },
        ],
      };
      atomicPrivateJson(join(f.root, "headless-groups", `${group.id}.json`), group);
      f.manager.reapReserved = true;
      foreground.owner = "session-0";
      foreground.concurrencyTransition({ type: "reap-admit", ownerMatches: true, closed: false });
      const owners = f.manager.worktreeReapOwners("session-0");
      assert.deepEqual(owners, ["session-0", "session-1", "session-2", "session-3"]);
      const native = f.manager.worktreeReapTargets("session-0");
      assert.deepEqual(
        native.map((row: any) => row.childId),
        f.manifests.slice(0, 3).map((row) => row.childId),
      );
      assert.equal(native.at(-1).reaped, false, "live nested child remains a cleanup blocker");
      const flat = foreground.worktreeReapTargets("session-0", owners);
      assert.deepEqual(flat, [
        { ownerSessionId: "session-2", taskId, childId, reaped: true, attempt: 1 },
      ]);
      assert.ok(!native.some((row: any) => row.ownerSessionId === "unrelated"));
      await rm(f.manifests[1].sessionFile);
      assert.throws(() => f.manager.worktreeReapOwners("session-0"), Error);
    } finally {
      f.manager.reapReserved = false;
      foreground.concurrencyTransition({ type: "reap-released" });
      await foreground.shutdown(false);
      await f.close();
    }
  },
);

test("parent worktree reconciliation refuses a live recovered owner even when forced", async () => {
  const f = await fixture();
  const activeManager: any = new TuiNativeManager(
    f.root,
    () => "native",
    () => false,
    16,
  );
  try {
    activeManager.activate("session-1");
    await assert.rejects(
      f.manager.reconcileWorktrees(f.groups[0], f.groups[0].children[0], {
        force: true,
        reason: "retain old pane",
      }),
      Error,
    );
  } finally {
    await activeManager.shutdown(false);
    await f.close();
  }
});

test("headless cleanup skips only provably never-launched cancelled successors", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-unlaunched-clean-"));
  const initial = new HeadlessForegroundManager(
    root,
    () => "native",
    () => true,
  );
  await initial.shutdown(false);
  const id = "a".repeat(24),
    directory = join(root, "workers", id);
  const child = {
    taskId: `subagent-task-${id}`,
    childId: `subagent-child-${id}`,
    attempt: 1,
    directory,
    spec: { task: "cancelled chain successor", cwd: root },
    status: "cancelled",
    started: false,
    ownerToken: "owner-token",
    operatorCapability: "b".repeat(64),
  };
  const group = {
    version: 1,
    id: `subagent-job-${id}`,
    owner: "owner",
    ownerToken: "owner-token",
    mode: "chain",
    cancelled: true,
    children: [child],
  };
  const file = join(root, "headless-groups", `${group.id}.json`);
  try {
    for (const evidence of [
      "untouched",
      "started",
      "launcher",
      "launching",
      "directory",
    ] as const) {
      const candidate: any = structuredClone(group);
      if (evidence === "started") candidate.children[0].started = true;
      if (evidence === "launcher") {
        candidate.children[0].launcherPid = process.pid;
        candidate.children[0].launcherToken = "uncertain-token";
      }
      if (evidence === "launching") candidate.children[0].launching = true;
      if (evidence === "directory") await mkdir(directory, { mode: 0o700 });
      atomicPrivateJson(file, candidate);
      const manager: any = new HeadlessForegroundManager(
        root,
        () => "native",
        () => true,
      );
      manager.owner = "owner";
      let snapshots = 0;
      try {
        if (evidence === "untouched") {
          const release = await manager.prepareReap("owner", async () => {
            snapshots++;
          });
          assert.equal(snapshots, 1);
          assert.equal((readPrivateJson(file) as any).children[0].reaped, true);
          release();
        } else {
          await assert.rejects(
            manager.prepareReap("owner", async () => {}),
            Error,
          );
          assert.equal(manager.reapReserved, false);
          assert.notEqual((readPrivateJson(file) as any).children[0].reaped, true);
        }
      } finally {
        await manager.shutdown(false);
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "root prompt delivery and coordinator continuation list bypass a suspended " +
    "root observation lease",
  { timeout: 15_000 },
  async () => {
    const f = await fixture();
    const coordinator = new TuiWorkerServer(f.stores[0], {
      isIdle: () => false,
      send() {},
      abort() {},
      shutdown() {},
    });
    const childManager: any = new TuiNativeManager(
      f.root,
      () => "native",
      () => true,
      16,
    );
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const leaseAttempts: string[] = [];
    const acquire = f.manager.tryOwnerLease.bind(f.manager);
    f.manager.tryOwnerLease = (owner: string) => {
      leaseAttempts.push(owner);
      return acquire(owner);
    };
    const observe = f.manager.observe.bind(f.manager);
    f.manager.observe = async (group: any, child: any, observationOnly: boolean) => {
      if (group.owner === "session-1") {
        entered.resolve();
        await resume.promise;
      }
      await observe(group, child, observationOnly);
    };
    try {
      await coordinator.start();
      coordinator.running(true);
      f.groups[0].children[0].reaped = false;
      atomicPrivateJson(join(f.root, "groups", `${f.groups[0].id}.json`), f.groups[0]);
      f.manager.groups.set(f.groups[0].id, f.groups[0]);
      const rootObservation = f.manager.refresh("session-0");
      await waitForBarrier(entered.promise, rootObservation);
      childManager.tmux.inspect = async () => ({ dead: false });
      childManager.activate("session-1");
      const lock = join(
        f.root,
        `owner-${createHash("sha256").update("session-1").digest("hex").slice(0, 32)}.lock`,
      );
      const [prompt, listing] = await Promise.all([
        callTuiWorker(
          f.manifests[0],
          { operation: "prompt", mode: "steer", message: "Continue your coordinator work" },
          { timeoutMs: 1000 },
        ),
        childManager.operation({ operation: "list" }, "session-1"),
      ]);
      assert.equal(prompt.ok, true);
      assert.equal(listing.details.groups.length, 1);
      assert.equal(existsSync(lock), true, "the coordinator process retains its scheduler lease");
      assert.equal(leaseAttempts.includes("session-1"), false);
      resume.resolve();
      await rootObservation;
      const [publicPrompt, continuedListing] = await Promise.all([
        f.manager.operation(
          {
            operation: "prompt",
            child_id: f.manifests[0].childId,
            message: "Continue through the root public prompt route",
          },
          "session-0",
        ),
        childManager.operation({ operation: "list" }, "session-1"),
      ]);
      assert.equal(publicPrompt.details.operation, "prompt");
      assert.equal(publicPrompt.details.child_id, f.manifests[0].childId);
      assert.equal(continuedListing.details.groups.length, 1);
      assert.equal(existsSync(lock), true);
      assert.equal(leaseAttempts.includes("session-1"), false);
    } finally {
      resume.resolve();
      await childManager.shutdown(false);
      await coordinator.close();
      await f.close();
    }
  },
);

test(
  "worktree cleanup observes child status outside scheduler and registry locks",
  { timeout: 15_000 },
  async () => {
    const f = await fixture();
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const agentDir = join(f.root, "agent");
    const checkout = join(f.root, "checkout");
    await mkdir(agentDir, { mode: 0o700 });
    await mkdir(checkout, { mode: 0o700 });
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const nested = f.groups[2];
    const nestedChild = nested.children[0];
    prepareFinishedWorktreeProbe(f);
    nestedChild.activityCwd = checkout;
    f.stores[2].writeManifest({ ...f.manifests[2], activityCwd: checkout });
    atomicPrivateJson(join(f.root, "groups", `${nested.id}.json`), nested);
    f.manager.groups.set(nested.id, nested);
    await saveOwnedWorktree({
      version: 1,
      ownerSessionId: "session-2",
      taskId: f.manifests[2].taskId,
      childId: f.manifests[2].childId,
      title: "nested fixture",
      repo: checkout,
      commonDir: checkout,
      path: checkout,
      cwd: checkout,
      branch: "fixture",
      baseCommit: "a".repeat(40),
      includedChanges: false,
      createdAt: new Date().toISOString(),
      released: false,
      state: "ready",
    });
    const registry = join(agentDir, "state", "subagent-worktrees-v1");
    const worktreeRecordKey = createHash("sha256")
      .update(`session-2\0${f.manifests[2].taskId}`)
      .digest("hex");
    const worktreeLock = join(registry, `${worktreeRecordKey}.json.lock`);
    f.manager.owner = "session-0";
    f.manager.worktreeHead = () => "a".repeat(40);
    f.manager.tmux.inspect = async () => ({ dead: true });
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const observe = f.manager.observe.bind(f.manager);
    f.manager.observe = async (group: any, child: any, observationOnly: boolean) => {
      if (group.owner === "session-2") {
        assert.equal(existsSync(f.manager.ownerLockPath("session-2")), false);
        assert.equal(existsSync(f.manager.ownerLockPath("session-3")), false);
        assert.equal(lockHeld(worktreeLock), false);
        entered.resolve();
        await resume.promise;
      }
      await observe(group, child, observationOnly);
    };
    f.manager.runWorktreeReap = async (request: any) => ({
      activity: await request.context.managedWorktreeActivity(checkout),
    });
    try {
      const cleanup = f.manager.reconcileWorktrees(f.groups[1], f.groups[1].children[0], {});
      await waitForBarrier(entered.promise, cleanup);
      let otherOperationCompleted = false;
      await serializeWorktree("session-2", f.manifests[2].taskId, async () => {
        otherOperationCompleted = true;
      });
      assert.equal(otherOperationCompleted, true);
      assert.equal(lockHeld(worktreeLock), false);
      resume.resolve();
      const report = await cleanup;
      assert.equal(report.activity, false);
    } finally {
      resume.resolve();
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      await f.close();
    }
  },
);

test(
  "worktree status RPC holds neither foreign scheduler nor registry lock",
  { timeout: 15_000 },
  async () => {
    const f = await fixture();
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const agentDir = join(f.root, "agent");
    const checkout = join(f.root, "checkout");
    await mkdir(agentDir, { mode: 0o700 });
    await mkdir(checkout, { mode: 0o700 });
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8", timeout: 5000 });
    git("init");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    await writeFile(join(checkout, "file"), "first head\n");
    git("add", "file");
    git("commit", "-m", "first head");
    const initialHead = git("rev-parse", "HEAD").trim();
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const nested = f.groups[2];
    prepareFinishedWorktreeProbe(f);
    nested.children[0].activityCwd = checkout;
    f.stores[2].writeManifest({ ...f.manifests[2], activityCwd: checkout });
    atomicPrivateJson(join(f.root, "groups", `${nested.id}.json`), nested);
    f.manager.groups.set(nested.id, nested);
    const record = {
      version: 1 as const,
      ownerSessionId: "session-2",
      taskId: f.manifests[2].taskId,
      childId: f.manifests[2].childId,
      title: "nested fixture",
      repo: checkout,
      commonDir: checkout,
      path: checkout,
      cwd: checkout,
      branch: "fixture",
      baseCommit: initialHead,
      includedChanges: false,
      createdAt: new Date().toISOString(),
      released: false,
      state: "ready" as const,
    };
    await saveOwnedWorktree(record);
    const worktreeLock = join(
      getAgentDir(),
      "state",
      "subagent-worktrees-v1",
      `${createHash("sha256").update(`session-2\0${record.taskId}`).digest("hex")}.json.lock`,
    );
    f.manager.tmux.inspect = async () => ({ dead: true });
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const handle = f.server.handle.bind(f.server);
    f.server.handle = async (request: any) => {
      if (request.operation === "status") {
        assert.equal(existsSync(f.manager.ownerLockPath("session-2")), false);
        assert.equal(existsSync(f.manager.ownerLockPath("session-3")), false);
        assert.equal(lockHeld(worktreeLock), false);
        entered.resolve();
        await resume.promise;
      }
      return handle(request);
    };
    let cleanupUnderLock = false;
    const worktreeHead = f.manager.worktreeHead.bind(f.manager);
    f.manager.worktreeHead = (path: string) => {
      if (cleanupUnderLock) assert.equal(lockHeld(worktreeLock), true);
      return worktreeHead(path);
    };
    f.manager.runWorktreeReap = async (request: any) =>
      serializeWorktree("session-2", record.taskId, async () => {
        cleanupUnderLock = true;
        try {
          return { activity: await request.context.managedWorktreeActivity(checkout) };
        } finally {
          cleanupUnderLock = false;
        }
      });
    try {
      const cleanup = f.manager.reconcileWorktrees(f.groups[1], f.groups[1].children[0], {});
      await waitForBarrier(entered.promise, cleanup);
      let otherOperationCompleted = false;
      await serializeWorktree("session-2", record.taskId, async () => {
        otherOperationCompleted = true;
      });
      assert.equal(otherOperationCompleted, true);
      assert.equal(lockHeld(worktreeLock), false);
      await writeFile(join(checkout, "file"), "second head\n");
      git("add", "file");
      git("commit", "-m", "second head");
      cleanupUnderLock = false;
      resume.resolve();
      await assert.rejects(cleanup);
      git("reset", "--hard", initialHead);
      f.manager.runWorktreeReap = async (request: any) =>
        serializeWorktree("session-2", record.taskId, async () => {
          cleanupUnderLock = true;
          try {
            const current = (await ownedWorktrees("session-2")).find(
              (row) => row.taskId === record.taskId,
            );
            assert.ok(current);
            await saveOwnedWorktree({
              ...current,
              reap: {
                version: 1,
                phase: "worktree-removed",
                requestedAt: new Date().toISOString(),
                branchOid: initialHead,
              },
            });
            await rm(checkout, { recursive: true, force: true });
            return { activity: await request.context.managedWorktreeActivity(checkout) };
          } finally {
            cleanupUnderLock = false;
          }
        });
      const authorized = await f.manager.reconcileWorktrees(
        f.groups[1],
        f.groups[1].children[0],
        {},
      );
      assert.equal(authorized.activity, false, "same-flight cleanup may reconcile its removal");
      assert.equal(existsSync(checkout), false);
    } finally {
      resume.resolve();
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      await f.close();
    }
  },
);

test(
  "a worker's worktree reap doesn't observe an unrelated sibling worker (#896)",
  { timeout: 15_000 },
  async () => {
    const f = await fixture();
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const agentDir = join(f.root, "agent");
    const checkout = join(f.root, "sibling-checkout");
    await mkdir(agentDir, { mode: 0o700 });
    await mkdir(checkout, { mode: 0o700 });
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8", timeout: 5000 });
    git("init");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    await writeFile(join(checkout, "file"), "sibling\n");
    git("add", "file");
    git("commit", "-m", "sibling");
    process.env.PI_CODING_AGENT_DIR = agentDir;
    // A running sibling of the reaped worker. Same owner, its own worktree, unrelated task.
    const owner = f.groups[1].owner;
    const sibling = {
      ...structuredClone(f.groups[1]),
      id: `subagent-job-${"9".repeat(24)}`,
      children: [
        {
          ...structuredClone(f.groups[1].children[0]),
          childId: `subagent-child-${"9".repeat(24)}`,
          taskId: `subagent-task-${"9".repeat(24)}`,
          directory: join(f.root, "workers", "9".repeat(24)),
          state: "running",
          reaped: false,
          report: undefined,
          activityCwd: checkout,
        },
      ],
    };
    f.manager.groups.set(sibling.id, sibling);
    await saveOwnedWorktree({
      version: 1 as const,
      ownerSessionId: owner,
      taskId: sibling.children[0].taskId,
      childId: sibling.children[0].childId,
      title: "sibling fixture",
      repo: checkout,
      commonDir: checkout,
      path: checkout,
      cwd: checkout,
      branch: "sibling",
      baseCommit: git("rev-parse", "HEAD").trim(),
      includedChanges: false,
      createdAt: new Date().toISOString(),
      released: false,
      state: "ready" as const,
    });
    f.manager.tmux.inspect = async () => ({ dead: true });
    // The sibling's observation times out, as it does on a busy host.
    const observed: string[] = [];
    const observe = f.manager.observe.bind(f.manager);
    f.manager.observe = async (group: any, child: any, observationOnly: boolean) => {
      observed.push(child.childId);
      if (child.childId === sibling.children[0].childId) {
        child.observationError = "No result arrived before timeout";
        return;
      }
      await observe(group, child, observationOnly);
    };
    let reapRan = false;
    f.manager.runWorktreeReap = async () => {
      reapRan = true;
      return { removed: [], blocked: [], remaining: [], remainingWorktrees: [] };
    };
    try {
      await f.manager.reconcileWorktrees(f.groups[1], f.groups[1].children[0], {});
      assert.equal(reapRan, true);
      assert.equal(observed.includes(sibling.children[0].childId), false);
    } finally {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      await f.close();
    }
  },
);

test(
  "a resumed owner fences stale writes and destructive cleanup during " + "dead-owner reap",
  { timeout: 15_000 },
  async () => {
    const f = await fixture();
    const group = f.groups[1];
    const child = group.children[0];
    child.reaped = false;
    atomicPrivateJson(join(f.root, "groups", `${group.id}.json`), group);
    f.manager.groups.set(group.id, group);
    f.manager.tmux.inspect = async () => ({ dead: true });
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const childManager: any = new TuiNativeManager(
      f.root,
      () => "native",
      () => true,
      16,
    );
    f.manager.tmux.reap = async (manifest: any, _timeout: number, options: any) => {
      entered.resolve();
      await resume.promise;
      await options.beforeRemove();
      f.reaped.push(manifest.childId);
    };
    try {
      const reaping = f.manager.reapStoppedDescendants([group], { requireAll: true });
      await waitForBarrier(entered.promise, reaping);
      childManager.tmux.inspect = async () => ({ dead: false });
      childManager.activate("session-1");
      assert.equal(existsSync(f.manager.ownerLockPath("session-1")), true);
      const actualOwnerGone = f.manager.ownerProcessGone.bind(f.manager);
      let staleProof = true;
      f.manager.ownerProcessGone = async (owner: string, groups: any[]) => {
        if (owner === "session-1" && staleProof) {
          staleProof = false;
          return true;
        }
        return actualOwnerGone(owner, groups);
      };
      const current: any = readPrivateJson(join(f.root, "groups", `${group.id}.json`));
      assert.equal(current.reaping, true, "the resumed owner must retain the cleanup fence");
      await childManager.operation({ operation: "list" }, "session-1");
      const afterList: any = readPrivateJson(join(f.root, "groups", `${group.id}.json`));
      assert.equal(afterList.reaping, true, "the active cleanup fence stays persisted");
      resume.resolve();
      await assert.rejects(reaping);
      const after: any = readPrivateJson(join(f.root, "groups", `${group.id}.json`));
      assert.equal(after.children[0].reaped, false, "root must not save its stale child snapshot");
      assert.equal(after.reaping, true, "the owner keeps its cleanup fence");
      assert.deepEqual(f.reaped, [], "root must not complete destructive cleanup after resume");
    } finally {
      resume.resolve();
      await childManager.shutdown(false);
      await f.close();
    }
  },
);

test("a live resumed attempt blocks takeover of its dead prior session", async () => {
  const f = await fixture();
  try {
    const digit = "e";
    const directory = join(f.root, "workers", digit.repeat(24));
    const store = new TuiWorkerStore(directory, true);
    const groupId = `subagent-job-${digit.repeat(24)}`;
    const manifest = {
      ...f.manifests[0],
      groupId,
      childId: `subagent-child-${digit.repeat(24)}`,
      attempt: 2,
      directory,
      controlSocket: join(directory, "control.sock"),
      sessionFile: join(directory, "session.jsonl"),
    };
    store.writeManifest(manifest);
    await writeFile(
      manifest.sessionFile,
      JSON.stringify({ type: "session", id: "session-1" }) + "\n",
      { mode: 0o600 },
    );
    const resumed = {
      ...f.groups[0],
      id: groupId,
      children: [
        {
          ...f.groups[0].children[0],
          childId: manifest.childId,
          taskId: manifest.taskId,
          attempt: 2,
          directory,
          workerSessionId: "session-1",
          reaped: false,
          state: "running",
        },
      ],
    };
    atomicPrivateJson(join(f.root, "groups", `${groupId}.json`), resumed);
    f.manager.groups.set(f.groups[0].id, f.groups[0]);
    f.manager.groups.set(groupId, resumed);
    f.manager.tmux.inspect = async (item: any) => ({
      dead: item.childId === f.manifests[0].childId,
    });
    assert.equal(await f.manager.ownerProcessGone("session-1"), false);
  } finally {
    await f.close();
  }
});

test("worktree cleanup observes a child without holding its scheduler owner lease", async () => {
  const f = await fixture();
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = join(f.root, "agent");
  const path = join(f.root, "checkout");
  await mkdir(agentDir, { mode: 0o700 });
  await mkdir(path);
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const nested = f.groups[2];
  const child = nested.children[0];
  prepareFinishedWorktreeProbe(f);
  child.activityCwd = path;
  const manifest = { ...f.manifests[2], activityCwd: path };
  f.stores[2].writeManifest(manifest);
  atomicPrivateJson(join(f.root, "groups", `${nested.id}.json`), nested);
  f.manager.groups.set(nested.id, nested);
  await saveOwnedWorktree({
    version: 1,
    ownerSessionId: "session-2",
    taskId: f.manifests[2].taskId,
    childId: f.manifests[2].childId,
    title: "nested fixture",
    repo: path,
    commonDir: path,
    path,
    cwd: path,
    branch: "fixture",
    baseCommit: "a".repeat(40),
    includedChanges: false,
    createdAt: new Date().toISOString(),
    released: false,
    state: "ready",
  });
  f.manager.worktreeHead = () => "a".repeat(40);
  f.manager.tmux.inspect = async () => ({ dead: true });
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const observe = f.manager.observe.bind(f.manager);
  f.manager.observe = async (group: any, observedChild: any, observationOnly: boolean) => {
    if (group.owner === "session-2") {
      assert.equal(existsSync(f.manager.ownerLockPath("session-2")), false);
      assert.equal(existsSync(f.manager.ownerLockPath("session-3")), false);
      entered.resolve();
      await resume.promise;
    }
    await observe(group, observedChild, observationOnly);
  };
  f.manager.runWorktreeReap = async (request: any) => {
    const active = await request.context.managedWorktreeActivity(path);
    assert.equal(active, false);
    return { active };
  };
  try {
    const cleanup = f.manager.reconcileWorktrees(f.groups[1], f.groups[1].children[0], {});
    await waitForBarrier(entered.promise, cleanup);
    assert.equal(existsSync(f.manager.ownerLockPath("session-2")), false);
    assert.equal(existsSync(f.manager.ownerLockPath("session-3")), false);
    resume.resolve();
    await cleanup;
  } finally {
    resume.resolve();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await f.close();
  }
});

test(
  "multi-group reap failures release every prepared fence and a resumed " + "owner retries",
  { timeout: 15_000 },
  async () => {
    const f = await fixture();
    const first = f.groups[1];
    const second = f.groups[2];
    for (const group of [f.groups[0], first, second]) f.manager.groups.set(group.id, group);
    f.manager.tmux.inspect = async () => ({ dead: true });
    first.children[0].reaped = false;
    first.children[0].state = "completed";
    second.children[0].reaped = false;
    second.children[0].state = "running";
    atomicPrivateJson(join(f.root, "groups", `${first.id}.json`), first);
    atomicPrivateJson(join(f.root, "groups", `${second.id}.json`), second);
    try {
      await assert.rejects(
        f.manager.reapStoppedDescendants([second, first], { requireAll: true }),
        Error,
      );
      const firstAfterPrepareFailure: any = readPrivateJson(
        join(f.root, "groups", `${first.id}.json`),
      );
      assert.equal(firstAfterPrepareFailure.reaping, undefined);

      f.server.settled({ assistant: { stopReason: "stop", content: "nested child done" } });
      second.children[0].state = "completed";
      atomicPrivateJson(join(f.root, "groups", `${second.id}.json`), second);
      let heldLease: (() => void) | undefined;
      f.manager.tmux.reap = async (manifest: any) => {
        if (manifest.childId === f.manifests[2].childId) {
          heldLease = f.manager.observerLease("session-1", true);
          assert.equal(typeof heldLease, "function");
          throw new Error("planned first-group reap failure");
        }
      };
      await assert.rejects(
        f.manager.reapStoppedDescendants([first, second], { requireAll: true }),
        Error,
      );
      heldLease?.();
      const secondAfterFailure: any = readPrivateJson(join(f.root, "groups", `${second.id}.json`));
      assert.equal(secondAfterFailure.reaping, undefined);
      const fenced: any = readPrivateJson(join(f.root, "groups", `${first.id}.json`));
      assert.equal(fenced.reaping, true, "completion artifact keeps an active owner fenced");
      assert.equal(typeof fenced.reapingToken, "string");
      const marker = f.manager.reapingCompletionPath(first.id, fenced.reapingToken);
      assert.equal(existsSync(marker), true);

      const resumed: any = new TuiNativeManager(
        f.root,
        () => "native",
        () => true,
        16,
      );
      try {
        resumed.tmux.inspect = async () => ({ dead: false });
        resumed.tmux.reap = async () => {};
        resumed.activate("session-1");
        const released: any = readPrivateJson(join(f.root, "groups", `${first.id}.json`));
        assert.equal(released.reaping, undefined);
        assert.equal(released.reapingToken, undefined);
        assert.equal(existsSync(marker), false);
        await resumed.operation({ operation: "reap", job_id: first.id }, "session-1");
        const retried: any = readPrivateJson(join(f.root, "groups", `${first.id}.json`));
        assert.equal(retried.children[0].reaped, true);
      } finally {
        await resumed.shutdown(false);
      }
    } finally {
      await f.close();
    }
  },
);

test(
  "root discovers multilevel orphan, blocks active ancestor reap, reconciles settlement and " +
    "retains result",
  async () => {
    const f = await fixture();
    try {
      const listing = await f.manager.operation({ operation: "list" }, "session-0");
      assert.equal(listing.details.descendants.length, 2);
      const leaf = listing.details.descendants.find(
        (group: any) => group.job_id === f.groups[2].id,
      );
      assert.ok(leaf, "descendant job identity remains structured, not a human-facing alias");
      assert.equal(leaf.children[0].child_id, f.manifests[2].childId);
      assert.equal(leaf.children[0].task_id, f.manifests[2].taskId);
      await assert.rejects(
        f.manager.operation({ operation: "reap", job_id: f.groups[0].id }, "session-0"),
        Error,
      );
      assert.deepEqual(f.reaped, []);
      await f.server.outcome({
        version: 1,
        state: "delivered",
        summary: "Done",
        acceptance: [{ criterion: "fixture", status: "passed", evidence: "test" }],
        artifacts: [],
        remaining: [],
      });
      await assert.rejects(
        f.manager.operation({ operation: "reap", job_id: f.groups[0].id }, "session-0"),
        Error,
      );
      f.server.settled({
        assistant: { stopReason: "stop", content: [{ type: "text", text: "leaf final answer" }] },
      });
      f.manager.tmux.inspect = async () => ({ dead: true });
      const done = await f.manager.operation({ operation: "list" }, "session-0");
      assert.equal(done.details.descendants[1].children[0].status, "completed");
      const saved: any = readPrivateJson(join(f.root, "groups", `${f.groups[2].id}.json`));
      assert.equal(
        saved.children[0].state,
        "completed",
        "stopped-parent state must be reconciled durably",
      );
      assert.equal(
        saved.children[0].notifiedSequence,
        0,
        "root must not consume child notifications",
      );
      await f.manager.operation({ operation: "reap", job_id: f.groups[0].id }, "session-0");
      assert.deepEqual(f.reaped, [f.manifests[2].childId]);
      const result = await f.manager.operation(
        { operation: "result", job_id: f.groups[2].id },
        "session-0",
      );
      const unrelated: any = readPrivateJson(join(f.root, "groups", `${f.groups[3].id}.json`));
      assert.equal(unrelated.children[0].state, "running");
      for (const operation of ["status", "result", "reap", "prompt"]) {
        await assert.rejects(
          f.manager.operation(
            {
              operation,
              job_id: f.groups[3].id,
              ...(operation === "reap" ? { cleanup_worktree: true } : {}),
            },
            "session-0",
          ),
          Error,
        );
      }
      await assert.rejects(
        f.manager.operation(
          { operation: "prompt", child_id: f.manifests[2].childId, message: "do work" },
          "session-0",
        ),
        Error,
      );
    } finally {
      await f.close();
    }
  },
);

test(
  "selecting a reaped intermediate ancestor still blocks and then recovers its nested " + "orphan",
  async () => {
    const f = await fixture();
    try {
      await assert.rejects(
        f.manager.operation({ operation: "reap", job_id: f.groups[1].id }, "session-0"),
        Error,
      );
      assert.deepEqual(f.reaped, []);
      f.server.settled({ assistant: { stopReason: "stop", content: "leaf" } });
      f.manager.tmux.inspect = async () => ({ dead: true });
      await f.manager.operation({ operation: "reap", job_id: f.groups[1].id }, "session-0");
      assert.deepEqual(f.reaped, [f.manifests[2].childId]);
    } finally {
      await f.close();
    }
  },
);

test(
  "retained descendant reap forwards explicit worktree cleanup " + "to its owner manager",
  async () => {
    const f = await fixture();
    const cleanups: Array<{ owner: string; child: string; requested: boolean }> = [];
    try {
      f.manager.tmux.inspect = async () => ({ dead: true });
      f.groups[2].children[0].state = "completed";
      f.groups[2].children[0].reaped = true;
      atomicPrivateJson(join(f.root, "groups", `${f.groups[2].id}.json`), f.groups[2]);
      f.manager.reconcileWorktrees = async (group: any, child: any, options: any) => {
        cleanups.push({
          owner: group.owner,
          child: child.childId,
          requested: child.cleanupWorktreeRequested === true || options.cleanupWorktree === true,
        });
      };
      await f.manager.operation(
        { operation: "reap", job_id: f.groups[1].id, cleanup_worktree: true },
        "session-0",
      );
      assert.deepEqual(cleanups, [
        { owner: "session-1", child: f.manifests[1].childId, requested: true },
      ]);
    } finally {
      await f.close();
    }
  },
);

test(
  "live multilevel cleanup preserves every result and seals descendants before their " + "parents",
  async () => {
    const f = await fixture();
    const managers: any[] = [],
      servers: TuiWorkerServer[] = [];
    try {
      for (const group of f.groups.slice(0, 3)) {
        group.children[0].reaped = false;
        atomicPrivateJson(join(f.root, "groups", `${group.id}.json`), group);
      }
      const order: string[] = [];
      for (let i = 0; i < 4; i++) {
        const manager: any = new TuiNativeManager(
          f.root,
          () => "native",
          () => true,
          16,
        );
        manager.owner = `session-${i}`;
        manager.tmux.reap = async (manifest: any) => {
          const result = await callTuiWorker(manifest, { operation: "prepare_reap" });
          assert.equal(result.ok, true, JSON.stringify(result));
          const state = new TuiWorkerStore(
            join(f.root, "workers", String(i + 1).repeat(24)),
          ).readState();
          assert.equal(state.sealed, true);
          assert.ok((readPrivateJson(state.jobCleanup!.artifact) as any).report);
          order.push(manifest.childId);
        };
        managers.push(manager);
      }
      for (let i = 0; i < 2; i++) {
        const server = new TuiWorkerServer(f.stores[i], {
          isIdle: () => true,
          send() {},
          abort() {},
          shutdown() {},
          recursiveCleanup: true,
          prepareJobReap: (preserve) => managers[i + 1].prepareReap(`session-${i + 1}`, preserve),
        });
        await server.start();
        server.settled({ assistant: { stopReason: "stop", content: `result-${i}` } });
        servers.push(server);
      }
      (f.server as any).adapter.prepareJobReap = (preserve: any) =>
        managers[3].prepareReap("session-3", preserve);
      f.server.settled({ assistant: { stopReason: "stop", content: "leaf" } });
      let rootReport: any;
      const release = await managers[0].prepareReap("session-0", async (report: any) => {
        rootReport = report;
      });
      assert.equal(rootReport.results[0].report.assistant.content, "result-0");
      assert.deepEqual(order, [
        f.manifests[2].childId,
        f.manifests[1].childId,
        f.manifests[0].childId,
      ]);
      release();
    } finally {
      for (const server of servers) await server.close();
      for (const manager of managers) await manager.shutdown(false);
      await f.close();
    }
  },
);

test("old live worker cannot be stopped by reap without recursive cleanup capability", async () => {
  const f = await fixture();
  try {
    f.server.settled({ assistant: { stopReason: "stop", content: "done" } });
    const tmux: any = new TuiWorkerTmux();
    tmux.inspect = async () => ({ dead: false, panePid: 123 });
    tmux.run = async () => {
      throw new Error("No tmux mutation is permitted");
    };
    await assert.rejects(tmux.reap(f.manifests[2]), Error);
    assert.equal(f.server.state.sealed, false);
    assert.equal(f.server.state.reapReservation, undefined);
  } finally {
    await f.close();
  }
});

test("parallel dead-owner reconciliations fail closed and can retry", async () => {
  const f = await fixture();
  try {
    const first = f.manager.observerLease("session-2", true);
    assert.ok(first, "a proven-dead owner's lease is available");
    assert.equal(f.manager.observerLease("session-2", true), undefined);
    first();
    const retry = f.manager.observerLease("session-2", true);
    assert.equal(
      typeof retry,
      "function",
      "the lease is available after the first flight releases it",
    );
    retry!();
  } finally {
    await f.close();
  }
});

test("a lease held by another live owner is not waited for", async () => {
  const f = await fixture();
  const activeManager: any = new TuiNativeManager(
    f.root,
    () => "native",
    () => false,
    16,
  );
  try {
    activeManager.activate("session-2");
    const started = Date.now();
    assert.equal(f.manager.observerLease("session-2", false), undefined);
    assert.ok(Date.now() - started < 5_000);
  } finally {
    await activeManager.shutdown(false);
    await f.close();
  }
});

test("live descendant owner prevents persistence and ancestor takeover", async () => {
  const f = await fixture();
  const activeManager: any = new TuiNativeManager(
    f.root,
    () => "native",
    () => false,
    16,
  );
  try {
    activeManager.activate("session-2");
    f.server.settled({ assistant: { stopReason: "stop", content: "done" } });
    await f.manager.operation({ operation: "list" }, "session-0");
    assert.equal(
      (readPrivateJson(join(f.root, "groups", `${f.groups[2].id}.json`)) as any).children[0].state,
      "running",
    );
    await assert.rejects(
      f.manager.operation({ operation: "reap", job_id: f.groups[2].id }, "session-0"),
      Error,
    );
    assert.deepEqual(f.reaped, []);
  } finally {
    await activeManager.shutdown(false);
    await f.close();
  }
});

test(
  "corrupt retained inventory cannot authorize ancestor cleanup or escape the worker " + "root",
  async () => {
    const f = await fixture();
    try {
      f.server.settled({ assistant: { stopReason: "stop", content: "done" } });
      const corrupt = structuredClone(f.groups[2]);
      corrupt.children[0].directory = join(f.root, "workers", "..", "outside", "3".repeat(24));
      atomicPrivateJson(join(f.root, "groups", `${corrupt.id}.json`), corrupt);
      await assert.rejects(
        f.manager.operation({ operation: "reap", job_id: f.groups[0].id }, "session-0"),
        Error,
      );
      await assert.rejects(
        f.manager.prepareReap("session-0", async () => {}),
        Error,
      );
      assert.deepEqual(f.reaped, []);
      assert.equal(f.manager.reapReserved, false);
    } finally {
      await f.close();
    }
  },
);

test(
  "headless descendants block cleanup while active and preserve terminal results before " + "reap",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-headless-clean-"));
    const manager: any = new HeadlessForegroundManager(
      root,
      () => "native",
      () => true,
      16,
    );
    manager.owner = "owner";
    const child = { childId: "child", taskId: "task", status: "running", directory: root };
    const group = { id: "group", owner: "owner", children: [child] };
    manager.groups.set("group", group);
    manager.observe = async () => {};
    manager.manifest = () => ({ execution: "rpc-headless" });
    manager.persist = () => {};
    let retained = false,
      reaps = 0;
    manager.sealAndReap = async () => {
      assert.equal(retained, true);
      reaps++;
    };
    try {
      await assert.rejects(
        manager.prepareReap("owner", async () => {}),
        Error,
      );
      assert.equal(reaps, 0);
      assert.equal(manager.reapReserved, false);
      child.status = "completed";
      const release = await manager.prepareReap("owner", async () => {
        retained = true;
      });
      assert.equal(reaps, 1);
      await assert.rejects(manager.operation({ operation: "reap" }, "owner"));
      release();
      assert.equal(manager.reapReserved, false);
    } finally {
      await manager.shutdown(false);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "local native cleanup reserves delegation and preserves results before recursive " + "reap",
  async () => {
    const f = await fixture();
    try {
      f.manager.owner = "session-2";
      await assert.rejects(
        f.manager.prepareReap("session-2", async () => {}),
        Error,
      );
      assert.equal(f.manager.reapReserved, false);
      f.server.settled({ assistant: { stopReason: "stop", content: "done" } });
      let preserved = false;
      f.manager.tmux.reap = async () => {
        assert.equal(preserved, true);
      };
      const release = await f.manager.prepareReap("session-2", async (report: any) => {
        assert.equal(report.results[0].report.assistant.content, "done");
        preserved = true;
      });
      await assert.rejects(
        f.manager.operation({ operation: "prompt", child_id: f.manifests[2].childId }, "session-2"),
        Error,
      );
      assert.equal(f.manager.reapReserved, true);
      release();
      assert.equal(f.manager.reapReserved, false);
    } finally {
      await f.close();
    }
  },
);

test("a parent-completed Goal lets its stopped coordinator's workers be cleaned up", async () => {
  const root = await mkdtemp(join(tmpdir(), "parent-goal-"));
  const restoreGoals = goalStoreFixture(root);
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  );
  try {
    const entryId = "22222222-2222-4222-8222-222222222222";
    const child: any = {
      taskId: `subagent-task-${"a".repeat(24)}`,
      childId: `subagent-child-${"b".repeat(24)}`,
      attempt: 1,
      workerSessionId: "coordinator-session",
      state: "cancelled",
      reaped: false,
      assignedGoalStatus: "active",
      spec: { task: "goal", cwd: root, assignedGoal: { entryId, policy: {}, goalTools: [] } },
    };
    const group: any = { id: `subagent-job-${"c".repeat(24)}`, owner: "parent", children: [child] };
    manager.groups.set(group.id, group);
    manager.observe = async () => {};
    const store = savedGoalStore("parent");
    const saveGoal = (status: string, childId = child.childId) => {
      const linked = { taskId: child.taskId, childId, jobId: group.id, attempt: 1 };
      const entry = {
        id: entryId,
        revision: 1,
        text: "goal",
        status,
        tasks: [],
        child: linked,
        tokenBudget: null,
        tokensUsed: 0,
        automaticTurns: 0,
        noProgressTurns: 0,
        summary: null,
        waiting: null,
      };
      const registry = { version: 1, revision: 1, entries: [entry] };
      store.save(registry as any);
    };

    assert.equal(await manager.finishedGoalOwner("coordinator-session"), false);
    saveGoal("paused");
    assert.equal(await manager.finishedGoalOwner("coordinator-session"), false);
    saveGoal("complete", `subagent-child-${"d".repeat(24)}`);
    assert.equal(await manager.finishedGoalOwner("coordinator-session"), false);
    let reapOptions: any;
    manager.reapStoppedDescendants = async (_groups: unknown, options: unknown) => {
      reapOptions = options;
    };
    manager.reapChild = async () => {};
    manager.save = () => {};
    manager.descendantGroups = () => [];
    await manager.reapGroup(group, "parent", [], {});
    assert.equal(reapOptions.allowFinishedWaiters, undefined);
    saveGoal("complete");
    assert.equal(await manager.finishedGoalOwner("coordinator-session"), true);
    await manager.reapGroup(group, "parent", [], {});
    assert.equal(reapOptions.allowFinishedWaiters, true);

    const intent = { requestId: "r", action: "goals.pause", entryId, expectedEntryRevision: 1 };
    store.saveIntent([intent] as any);
    assert.equal(await manager.finishedGoalOwner("coordinator-session"), false);
    store.saveIntent(null);

    child.state = "running";
    assert.equal(await manager.finishedGoalOwner("coordinator-session"), false);
  } finally {
    restoreGoals();
    await manager.shutdown?.(false);
    await rm(root, { recursive: true, force: true });
  }
});

test("parent cancels a running worker of a coordinator whose Goal stopped", async () => {
  const f = await fixture();
  const restoreGoals = goalStoreFixture(f.root);
  let childServer: TuiWorkerServer | undefined;
  let coordinatorServer: TuiWorkerServer | undefined;
  try {
    const assignment = {
      entryId: "33333333-3333-4333-8333-333333333333",
      policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
      goalTools: ["goal_complete", "goal_blocked", "goal_wait", "update_progress"],
    };
    f.manifests[0].tools = assignment.goalTools;
    f.manifests[0].assignedGoal = assignment;
    f.stores[0].writeManifest(f.manifests[0]);
    const coordinator = f.groups[0].children[0];
    coordinator.spec.assignedGoal = assignment;
    coordinator.reaped = false;
    coordinator.state = "waiting";
    f.manager.groups.set(f.groups[0].id, f.groups[0]);
    atomicPrivateJson(join(f.root, "groups", `${f.groups[0].id}.json`), f.groups[0]);
    let goalStatus = "active";
    coordinatorServer = new TuiWorkerServer(f.stores[0], {
      isIdle: () => true,
      goalState: () => ({ entryId: assignment.entryId, status: goalStatus }),
      send() {},
      abort() {},
      shutdown() {},
    });
    await coordinatorServer.start();
    coordinatorServer.settled({ assistant: { stopReason: "stop", content: "waiting" } });
    // The coordinator's worker is mid-turn. Abort ends the turn.
    let idle = false;
    let aborts = 0;
    childServer = new TuiWorkerServer(f.stores[1], {
      isIdle: () => idle,
      send() {},
      abort() {
        aborts++;
        idle = true;
      },
      shutdown() {},
    });
    await childServer.start();
    childServer.running(true);
    f.groups[1].children[0].reaped = false;
    f.groups[1].children[0].state = "running";
    f.groups[1].children[0].report = undefined;
    atomicPrivateJson(join(f.root, "groups", `${f.groups[1].id}.json`), f.groups[1]);
    const cancel = () =>
      f.manager.operation({ operation: "cancel", child_id: f.manifests[1].childId }, "session-0");

    goalStatus = "blocked";
    const descendantGroupPath = join(f.root, "groups", `${f.groups[1].id}.json`);
    const beforeTimeout = readFileSync(descendantGroupPath);
    const abortDescendant = f.manager.abortDescendant.bind(f.manager);
    let forceStopCalls = 0;
    f.manager.abortDescendant = async () => {
      throw Object.assign(new Error("simulated cancel RPC timeout"), { code: "ETIMEDOUT" });
    };
    f.manager.tmux.forceStopUnresponsive = async () => {
      forceStopCalls++;
      throw new Error("Simulated process identity mismatch");
    };
    await assert.rejects(cancel(), (error: unknown) => {
      assert.ok(error instanceof Error);
      return true;
    });
    assert.equal(forceStopCalls, 1, "a bounded timeout permits exact descendant stop");
    assert.deepEqual(readFileSync(descendantGroupPath), beforeTimeout);
    assert.equal(aborts, 0, "a failed identity check leaves the child untouched");
    f.manager.abortDescendant = abortDescendant;
    const cancelled = await cancel();
    assert.equal(cancelled.details.child_id, f.manifests[1].childId);
    assert.equal(aborts, 1);
    assert.equal(childServer.state.active, false);
    assert.equal(childServer.state.parentCancelledIdle, true);
  } finally {
    restoreGoals();
    await childServer?.close();
    await coordinatorServer?.close();
    await f.close();
  }
});

test("parent cancels a worker of a coordinator that died", async () => {
  const f = await fixture();
  const restoreGoals = goalStoreFixture(f.root);
  let childServer: TuiWorkerServer | undefined;
  try {
    const assignment = {
      entryId: "44444444-4444-4444-8444-444444444444",
      policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
      goalTools: ["goal_complete", "goal_blocked", "goal_wait", "update_progress"],
    };
    f.manifests[0].tools = assignment.goalTools;
    f.manifests[0].assignedGoal = assignment;
    f.stores[0].writeManifest(f.manifests[0]);
    const coordinator = f.groups[0].children[0];
    coordinator.spec.assignedGoal = assignment;
    coordinator.reaped = false;
    coordinator.state = "waiting";
    f.manager.groups.set(f.groups[0].id, f.groups[0]);
    atomicPrivateJson(join(f.root, "groups", `${f.groups[0].id}.json`), f.groups[0]);
    // The coordinator's process is gone: nothing listens and its pane is dead.
    f.manager.tmux.inspect = async (m: any) => ({ dead: m.childId === f.manifests[0].childId });
    let idle = false;
    childServer = new TuiWorkerServer(f.stores[1], {
      isIdle: () => idle,
      send() {},
      abort() {
        idle = true;
      },
      shutdown() {},
    });
    await childServer.start();
    childServer.running(true);
    f.groups[1].children[0].reaped = false;
    f.groups[1].children[0].state = "running";
    f.groups[1].children[0].report = undefined;
    atomicPrivateJson(join(f.root, "groups", `${f.groups[1].id}.json`), f.groups[1]);
    f.manager.abortDescendant = async () => {
      throw Object.assign(new Error("simulated cancel RPC timeout"), { code: "ETIMEDOUT" });
    };
    let forceStopCalls = 0;
    f.manager.tmux.forceStopUnresponsive = async (manifest: any) => {
      assert.equal(manifest.childId, f.manifests[1].childId);
      forceStopCalls++;
      return {};
    };
    const cancelled = await f.manager.operation(
      { operation: "cancel", child_id: f.manifests[1].childId },
      "session-0",
    );
    assert.equal(cancelled.details.force_stopped, true);
    assert.equal(forceStopCalls, 1, "stopped owner permits exact-identity force-stop");
    assert.equal(childServer.state.active, true, "hung child cannot answer cancellation");
    assert.equal(f.manager.groups.get(f.groups[0].id).children[0].state, "lost");
  } finally {
    restoreGoals();
    await childServer?.close();
    await f.close();
  }
});

test(
  "root stops a hung descendant of a live hung owner without taking its group (#640)",
  { timeout: 45_000 },
  async () => {
    const f = await fixture();
    const processes = [0, 1].map(() =>
      spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        detached: true,
        stdio: "ignore",
      }),
    );
    const connections = new Set<import("node:net").Socket>();
    const hung = [1, 2].map(() =>
      createServer((socket) => {
        connections.add(socket);
        socket.on("close", () => connections.delete(socket));
        socket.on("error", () => {});
        socket.resume();
      }),
    );
    try {
      await f.server.close();
      const environment = processIdentityEnvironment();
      for (const [offset, process] of processes.entries()) {
        const index = offset + 1;
        Object.assign(f.manifests[index], {
          panePid: process.pid!,
          paneProcessToken: await processIdentity(process.pid!),
          processBootId: environment.bootId,
          processPidNamespace: environment.pidNamespace,
        });
        f.stores[index].writeManifest(f.manifests[index]);
        Object.assign(f.groups[index].children[0], {
          state: "running",
          reaped: false,
          report: undefined,
        });
        atomicPrivateJson(join(f.root, "groups", `${f.groups[index].id}.json`), f.groups[index]);
      }
      for (const [offset, server] of hung.entries())
        await new Promise<void>((resolve) =>
          server.listen(f.manifests[offset + 1].controlSocket, resolve),
        );
      f.manager.tmux.inspect = async (manifest: any) => ({
        dead: manifest.panePid
          ? !(await processIsAlive(manifest.panePid, manifest.paneProcessToken))
          : false,
        placement: manifest.placement,
        panePid: manifest.panePid,
      });
      const groupPath = join(f.root, "groups", `${f.groups[2].id}.json`);
      const before = readFileSync(groupPath);
      const started = Date.now();
      const cancelled = await f.manager.operation(
        { operation: "cancel", child_id: f.manifests[2].childId },
        "session-0",
      );
      assert.equal(cancelled.details.force_stopped, true);
      assert.equal(cancelled.details.owner, "session-2");
      assert.ok(Date.now() - started < 40_000);
      assert.equal(await processIsAlive(processes[1].pid!, f.manifests[2].paneProcessToken), false);
      assert.equal(await processIsAlive(processes[0].pid!, f.manifests[1].paneProcessToken), true);
      assert.deepEqual(readFileSync(groupPath), before);
      assert.equal(existsSync(f.manager.ownerLockPath("session-2")), false);
      // The existing worker-local stop proof survives until the direct owner observes it.
      const owner: any = new TuiNativeManager(
        f.root,
        () => "native",
        () => true,
        16,
      );
      try {
        owner.activate("session-2");
        clearInterval(owner.timer);
        owner.tmux.inspect = f.manager.tmux.inspect;
        await owner.refresh("session-2");
        const child = owner.groups.get(f.groups[2].id).children[0];
        assert.equal(child.state, "cancelled");
        assert.equal(child.verifiedProcessStopped, true);
        assert.equal(owner.groups.get(f.groups[2].id).cancelled, false);
      } finally {
        await owner.shutdown(false);
      }
    } finally {
      for (const socket of connections) socket.destroy();
      for (const server of hung)
        await new Promise<void>((resolve) => server.close(() => resolve()));
      for (const child of processes) {
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {}
      }
      await f.close();
    }
  },
);

test("an ancestor prompts a running descendant and a non-ancestor cannot (#923)", async () => {
  const f = await fixture();
  try {
    const sent: string[] = [];
    (f.server as any).adapter.send = (message: string) => sent.push(message);
    const target = f.manifests[2].childId;
    const prompt = (owner: string, childId = target) =>
      f.manager.operation({ operation: "prompt", child_id: childId, message: "nudge" }, owner);

    await assert.rejects(prompt("unrelated"));
    await assert.rejects(prompt("session-0", f.manifests[3].childId));
    assert.deepEqual(sent, []);

    const result = await prompt("session-0");
    assert.equal(result.details.child_id, target);
    assert.equal(result.details.descendant, true);
    for (let i = 0; i < 100 && !sent.length; i++) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(sent, ["nudge"]);
  } finally {
    await f.close();
  }
});
