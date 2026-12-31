import assert from "node:assert/strict";
import { installWorkflowService } from "../workflows/service-contract.ts";
import { test } from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { spawn, execFileSync } from "node:child_process";
import { BackgroundJobManager, ReapReservation } from "../background-job/manager.ts";
import { JobStore } from "../background-job/store.ts";
import { SystemdBackend } from "../background-job/systemd.ts";
import { processStartToken } from "../background-job/tmux.ts";
import { once } from "node:events";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { TuiWorkerStore, atomicPrivateJson } from "./tui-worker-store.ts";
import { TuiWorkerServer } from "./tui-worker-server.ts";
import { TaskNameStore } from "./task-name-store.ts";
import { callTuiWorker } from "./tui-worker-client.ts";
import { TuiNativeManager } from "./tui-native.ts";
import { TuiWorkerTmux } from "./tui-worker-tmux.ts";
import { terminalFixture } from "../tests/terminal-fixture.ts";
import { publishNativeGroupMembership } from "./native-group-store.ts";
import { parentEpoch } from "./launch-record.ts";
import { stopWorkerScope, workerUnit } from "./worker-scope.ts";
import { DelegatedGoalNoEffectError } from "../shared/delegated-goal-errors.ts";
import {
  goalStoreFixture,
  savedGoalStore,
  seedGoalIntents,
} from "../tests/taskwarrior-store-fixture.ts";
import { DelegatedGoalRegistry } from "../workflows/delegated-goals.ts";
import { installQuietState } from "../shared/quiet-state.ts";

/** Keeps a process in an attempt's scope, as a live worker's pane does. Returns its stop. */
async function liveScope(workerEpoch: string, directory: string) {
  const unit = workerUnit({ workerEpoch });
  const child = spawn(
    "systemd-run",
    [
      "--user",
      "--scope",
      "--quiet",
      "--unit",
      unit,
      "--",
      "flock",
      "--close",
      "--nonblock",
      join(directory, "pi.flock"),
      "sh",
      "-c",
      "echo up; exec sleep 600",
    ],
    { detached: true, stdio: ["ignore", "pipe", "ignore"] },
  );
  await once(child.stdout!, "data");
  return () => stopWorkerScope({ workerEpoch });
}

async function parentWakes(manager: any, owner: string) {
  const handlers = new Map<string, any>();
  const entries: any[] = [];
  const updates: any[] = [];
  const messages: any[] = [];
  const ctx: any = {
    hasUI: false,
    isIdle: () => true,
    hasPendingMessages: () => false,
    sessionManager: {
      getSessionId: () => owner,
      getBranch: () => entries,
      getEntries: () => entries,
    },
  };
  const quiet = installQuietState(
    {
      on: (name: string, handler: any) => handlers.set(name, handler),
      registerCommand() {},
      appendEntry: (customType: string, data: any) =>
        entries.push({ type: "custom", customType, data }),
      sendMessage(message: any, options: any) {
        entries.push({ type: "custom_message", ...message });
        messages.push({ message, options });
        updates.push(...message.details.updates);
      },
    } as any,
    5,
    () => "send",
  );
  await handlers.get("session_start")({}, ctx);
  manager.notify = (update: any) => quiet.enqueue(ctx, update);
  return {
    updates,
    messages,
    entries,
    async flush() {
      await new Promise((resolve) => setTimeout(resolve, 80));
      await handlers.get("agent_settled")({}, ctx);
    },
    shutdown: () => handlers.get("session_shutdown")({ reason: "quit" }, ctx),
  };
}

async function stopFixture(stopAfter: number, timeoutMs = 1000, hangCancel = false) {
  const root = await mkdtemp(join(tmpdir(), "pi-goal-stop-retry-"));
  const directory = join(root, "workers", "a".repeat(24));
  const store = new TuiWorkerStore(directory, true);
  const owner = "stop-parent";
  const groupId = `subagent-job-${"b".repeat(24)}`;
  const childId = `subagent-child-${"c".repeat(24)}`;
  const taskId = `subagent-task-${"d".repeat(24)}`;
  const manifest: any = {
    protocol: 1,
    ownerSessionId: owner,
    taskId,
    runtimeId: "runtime",
    groupId,
    childId,
    attempt: 1,
    workerEpoch: "e".repeat(32),
    controlToken: "f".repeat(64),
    controlSocket: join(directory, "control.sock"),
    sessionFile: join(directory, "session.jsonl"),
    launchMode: "none",
    placement: {
      socketPath: "/tmp/private-tmux",
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%1",
      ownershipNonce: "a".repeat(64),
    },
  };
  store.writeManifest(manifest);
  let releaseCancel: (() => void) | undefined;
  let exited = false;
  const worker = new TuiWorkerServer(store, {
    isIdle: () => true,
    send() {},
    abort() {
      if (hangCancel)
        return new Promise<void>((resolve) => {
          releaseCancel = resolve;
        });
    },
    // Pi exits after an accepted exit request, which ends its control socket.
    shutdown() {
      exited = true;
      (worker as any).server?.close();
    },
  });
  const child: any = {
    childId,
    taskId,
    attempt: 1,
    directory,
    operatorCapability: "1".repeat(64),
    launch: { rec: "started", confirmedBy: "fixture" },
    started: true,
    state: "running",
    reaped: false,
    spec: { cwd: root, task: "stop retry fixture" },
  };
  const group: any = {
    version: 1,
    id: groupId,
    owner,
    createdAt: new Date().toISOString(),
    mode: "single",
    background: true,
    cancelled: false,
    children: [child],
    caller: manifest.placement,
    parentOwnerToken: `${process.pid}:1`,
    operatorEnabled: true,
    launcher: "/nix/store/fixture/bin/pi",
    launchMode: "none",
  };
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  );
  manager.goalStopTimeoutMs = timeoutMs;
  manager.goalManifest = () => ({ g: group, c: child, m: manifest });
  manager.tmux.inspect = async () => ({ dead: exited, panePid: 1, placement: manifest.placement });
  let observations = 0;
  manager.goalRequest = async () => {
    observations++;
    return observations >= stopAfter
      ? { status: "paused", executionStopped: true }
      : { status: "active", executionStopped: false };
  };
  await worker.start();
  manager.activate(owner);
  group.caller = manifest.placement;
  group.mode = "single";
  group.background = true;
  group.createdAt = new Date().toISOString();
  group.parentOwnerToken = `${process.pid}:1`;
  group.launcher = "/nix/store/fixture/bin/pi";
  group.launchMode = "none";
  group.operatorEnabled = true;
  manager.groups.set(groupId, group);
  manager.save(group);
  return {
    owner,
    child: { taskId, childId, jobId: groupId, attempt: 1 },
    group,
    manager,
    worker,
    root,
    observations: () => observations,
    exited: () => exited,
    releaseCancel: () => releaseCancel?.(),
  };
}

test(
  "automatic child reap leaves its running sibling controllable (#803)",
  { timeout: 10000 },
  async () => {
    const f = await stopFixture(1);
    const sibling = f.group.children[0];
    const directory = join(f.root, "workers", "1".repeat(24));
    const store = new TuiWorkerStore(directory, true);
    const manifest = {
      ...new TuiWorkerStore(sibling.directory).readManifest(),
      childId: `subagent-child-${"2".repeat(24)}`,
      taskId: `subagent-task-${"3".repeat(24)}`,
      controlSocket: join(directory, "control.sock"),
      sessionFile: join(directory, "session.jsonl"),
    };
    store.writeManifest(manifest);
    const completed = {
      ...sibling,
      childId: manifest.childId,
      taskId: manifest.taskId,
      directory,
      state: "completed",
      exited: true,
    };
    f.group.children.unshift(completed);
    f.group.mode = "parallel";
    f.manager.refresh = async () => {};
    f.manager.completionDelivered = () => true;
    f.manager.notify = () => true;
    // This covers reap concurrency. The cancelled sibling keeps its Pi so the later cancel
    // during group reap still reaches it. Stopping a cancelled Pi has its own test.
    f.manager.stopCancelledWorker = async () => undefined;
    f.manager.notifyTerminal(f.group, completed);
    f.manager.save(f.group);
    const sent: string[] = [];
    let cancellations = 0;
    (f.worker as any).adapter.send = (message: string) => {
      sent.push(message);
    };
    (f.worker as any).adapter.abort = () => {
      cancellations++;
    };
    f.worker.running(true);
    let release!: () => void;
    let entered!: () => void;
    let blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let cleanupEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const reaps: string[] = [];
    f.manager.tmux.reap = async (target: any) => {
      reaps.push(target.childId);
      entered();
      await blocked;
    };
    const operation = (operation: string, child_id?: string, extra = {}) =>
      f.manager.operation({ operation, job_id: f.group.id, child_id, ...extra }, f.owner);
    let autoReap: Promise<void> | undefined;
    let groupReap: Promise<any> | undefined;
    try {
      f.manager.resuming.add(completed.taskId);
      assert.equal(f.manager.reapsOnItsOwn(f.owner, f.group, completed), false);
      f.manager.resuming.delete(completed.taskId);
      assert.equal(f.manager.reapsOnItsOwn(f.owner, f.group, completed), true);
      autoReap = f.manager.reapSettledChild(f.owner, f.group, completed);
      await Promise.race([
        cleanupEntered,
        autoReap.then(() => assert.fail("Cleanup did not block")),
      ]);
      assert.equal(f.manager.reapsOnItsOwn(f.owner, f.group, completed), false);
      // A new attempt waits only a bounded time for the blocked reap, then is refused.
      f.manager.successorReapWaitMs = 50;
      // Controls on the worker being reaped wait their turn, here only briefly, then fail.
      f.manager.reapJoinMs = 50;
      await assert.rejects(f.manager.launchSuccessor(f.owner, f.group, completed, undefined, {}));
      assert.equal(f.manager.reapingChildren.has(completed.childId), true);
      const status = await operation("status");
      assert.notEqual(status.details.group.reaping, true);
      assert.equal(sibling.state, "running");
      for (const control of ["prompt", "resume", "verify", "cancel"])
        await assert.rejects(operation(control, completed.childId, { message: "not sent" }));
      await assert.rejects(operation("cancel"));
      await assert.rejects(operation("cancel", undefined, { task_id: sibling.taskId }));
      const prompted = await operation("prompt", sibling.childId, {
        message: "steer the live sibling",
      });
      assert.equal(prompted.details.child_id, sibling.childId);
      // Observe the authenticated enqueue acknowledgement before cancelling the worker.
      await callTuiWorker(new TuiWorkerStore(sibling.directory).readManifest(), {
        operation: "status",
      });
      assert.deepEqual(sent, ["steer the live sibling"]);
      const cancelled = await operation("cancel", sibling.childId);
      assert.equal(cancelled.details.operation, "cancel");
      assert.equal(cancellations, 1);
      assert.equal(sibling.state, "cancelled");
      assert.equal(completed.reaped, false);
      // A group reap waits for the automatic reap of its worker, here only briefly.
      await assert.rejects(f.manager.reapGroup(f.group, f.owner, [], {}));
      release();
      await autoReap;
      assert.equal(completed.reaped, true);
      assert.equal(sibling.reaped, false);
      assert.deepEqual(reaps, [completed.childId]);

      blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      cleanupEntered = new Promise<void>((resolve) => {
        entered = resolve;
      });
      groupReap = operation("reap");
      await Promise.race([
        cleanupEntered,
        groupReap.then(() => assert.fail("Group cleanup did not block")),
      ]);
      assert.equal((await operation("status")).details.group.reaping, true);
      for (const target of [completed, sibling])
        for (const control of ["prompt", "resume", "verify"])
          await assert.rejects(operation(control, target.childId, { message: "not sent" }));
      // A second reap of the group joins the one in flight.
      const joinedReap = operation("reap", sibling.childId);
      // Actual group reap keeps its existing cancellation lane for interrupting verification.
      await operation("cancel", sibling.childId);
      assert.equal(cancellations, 2);
      release();
      await groupReap;
      await joinedReap;
      assert.equal(sibling.reaped, true);
      assert.notEqual(f.group.reaping, true);
      assert.deepEqual(sent, ["steer the live sibling"]);
    } finally {
      release();
      await Promise.allSettled([autoReap, groupReap]);
      await f.worker.close();
      await f.manager.shutdown(false);
      await rm(f.root, { recursive: true, force: true });
    }
  },
);

test("archive reaps only its exact worker and returns reap blockers", async () => {
  const f = await stopFixture(1);
  const sibling = f.group.children[0];
  const directory = join(f.root, "workers", "1".repeat(24));
  const store = new TuiWorkerStore(directory, true);
  const base = new TuiWorkerStore(sibling.directory).readManifest();
  const manifest = {
    ...base,
    childId: `subagent-child-${"2".repeat(24)}`,
    taskId: `subagent-task-${"3".repeat(24)}`,
    workerEpoch: "4".repeat(32),
    controlSocket: join(directory, "control.sock"),
    sessionFile: join(directory, "session.jsonl"),
    placement: { ...base.placement, paneId: "%2" },
  };
  store.writeManifest(manifest);
  const jobStore = new JobStore(join(f.root, "jobs"), join(f.root, "run"));
  await jobStore.initialize();
  await jobStore.initializeRuntime();
  const [sessionId, windowId, paneId, pid] = execFileSync(
    "tmux",
    [
      "-S",
      jobStore.socketPath,
      "-f",
      "/dev/null",
      "new-session",
      "-d",
      "-s",
      "archive-job",
      "-P",
      "-F",
      "#{session_id} #{window_id} #{pane_id} #{pane_pid}",
    ],
    { encoding: "utf8" },
  )
    .trim()
    .split(" ");
  const jobs = new BackgroundJobManager(
    jobStore,
    new SystemdBackend(
      jobStore,
      "tmux",
      process.execPath,
      new URL("../background-job/runner.mjs", import.meta.url).pathname,
    ),
  );
  const ready = createServer();
  ready.listen(join(f.root, "ready.sock"));
  await once(ready, "listening");
  const connected = once(ready, "connection");
  const job = await jobs.start({
    command:
      `printf 'retained job output\\n'; ${process.execPath} -e ` +
      `'require("node:net").connect(process.argv[1]).end()' ` +
      `${join(f.root, "ready.sock")}; exec sleep 600`,
    cwd: f.root,
    sessionId: "archive-worker",
    placement: {
      socketPath: jobStore.socketPath,
      sessionId,
      windowId,
      paneId,
      panePid: Number(pid),
      paneStartToken: await processStartToken(Number(pid)),
    },
  });
  (await connected)[0].destroy();
  ready.close();
  const reservation = new ReapReservation();
  let dead = false;
  let prepares = 0;
  // A worker without recursive cleanup blocks reap until it is reloaded.
  const adapter: any = {
    isIdle: () => true,
    send() {},
    abort() {},
    recursiveCleanup: false,
    async prepareJobReap(preserve: (report: unknown) => Promise<void>) {
      prepares++;
      return reservation.prepare(() =>
        jobs.reapSession("archive-worker", async (report) => {
          await preserve({ ...(report as object), subagents: { groups: [] } });
        }),
      );
    },
    shutdown() {
      dead = true;
    },
  };
  const worker = new TuiWorkerServer(store, adapter);
  await worker.start();
  const kills: string[] = [];
  f.manager.tmux = new TuiWorkerTmux(
    "tmux",
    terminalFixture({ closePane: async (_server, pane) => void kills.push(pane) }),
  );
  f.manager.tmux.inspect = async () => ({ dead });
  const { taskId, childId, attempt, runtimeId, workerEpoch } = manifest;
  const identity = { taskId, childId, attempt, runtimeId, workerEpoch };
  const target = { ...sibling, childId, taskId, directory };
  f.group.children.unshift(target);
  f.manager.save(f.group);
  const archive = (input = identity, current = () => true) =>
    f.manager.archive(f.owner, input, current);
  worker.running();
  worker.settled({ assistant: { stopReason: "stop" }, activeJobs: 1 });
  await f.manager.observe(f.group, target);
  try {
    await assert.rejects(archive({ ...identity, workerEpoch: "5".repeat(32) }));
    await assert.rejects(archive({ ...identity, attempt: 2 }));
    await assert.rejects(archive(identity, () => false));
    await assert.rejects(archive());
    assert.equal(prepares, 0);
    assert.equal(worker.sealed, false);
    assert.deepEqual(kills, []);
    adapter.recursiveCleanup = true;
    f.manager.resuming.add(taskId);
    await assert.rejects(archive());
    f.manager.resuming.delete(taskId);
    worker.running();
    await assert.rejects(archive());
    await f.manager.observe(f.group, target);
    await assert.rejects(archive());
    assert.equal(prepares, 0);
    worker.settled({ assistant: { stopReason: "toolUse" }, activeJobs: 0 });
    await assert.rejects(archive());
    assert.equal(prepares, 0);
    worker.running();
    worker.settled({ assistant: { stopReason: "stop" }, activeJobs: 1 });
    await f.manager.observe(f.group, target);
    assert.equal(target.state, "waiting");
    await assert.rejects(archive());
    assert.equal(prepares, 1);
    assert.equal(worker.sealed, false);
    assert.equal((await jobs.get(job.metadata.id)).status, "running");
    assert.equal(await jobStore.exists(jobStore.path(job.metadata.id, "cancel-requested")), false);
    assert.deepEqual(kills, []);
    await jobs.cancel(job.metadata.id);
    const output = (await jobs.output(job.metadata.id)).text;
    await jobs.reap(job.metadata.id, "archive-worker");
    store.writeManifest({ ...manifest, controlToken: "9".repeat(64) });
    await assert.rejects(archive());
    store.writeManifest(manifest);
    assert.equal(prepares, 1);
    for (const replaced of [true, false]) {
      f.manager.rebindStaleGuidance = async () => {};
      worker.running();
      await f.manager.observe(f.group, target);
      assert.equal(target.state, "running");
      const observed = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let observations = 0;
      f.manager.rebindStaleGuidance = async () => {
        if (++observations === 1) {
          observed.resolve();
          await release.promise;
        } else if (replaced) {
          store.writeManifest({ ...manifest, workerEpoch: "5".repeat(32) });
        }
      };
      const stale = f.manager.groupSerial(f.group, () => f.manager.observe(f.group, target, true));
      await observed.promise;
      worker.settled({ assistant: { stopReason: "stop" }, activeJobs: 0 });
      const closing = archive();
      if (replaced) {
        const refusal = assert.rejects(closing);
        release.resolve();
        await stale;
        await refusal;
        store.writeManifest(manifest);
        assert.equal(worker.sealed, false);
      } else {
        release.resolve();
        await stale;
        await closing;
        assert.equal(observations, 2);
      }
    }
    await archive();
    assert.equal(prepares, 2);
    assert.equal(output, "retained job output\n");
    assert.equal(worker.sealed, true);
    const cleanup = JSON.parse(await readFile(store.readState().jobCleanup!.artifact, "utf8"));
    assert.deepEqual(cleanup.report.jobs, []);
    assert.equal(dead, true);
    assert.deepEqual(kills, ["%2"]);
    assert.equal(target.reaped, true);
    assert.equal(sibling.reaped, false);
    assert.equal(sibling.state, "running");
    const successor = `subagent-child-${"6".repeat(24)}`;
    f.group.children.push({ ...target, childId: successor, attempt: 2, reaped: false });
    f.manager.save(f.group);
    await assert.rejects(archive());
  } finally {
    if (await jobStore.exists(jobStore.jobDir(job.metadata.id))) await jobs.cancel(job.metadata.id);
    execFileSync("tmux", ["-S", jobStore.socketPath, "kill-server"]);
    await worker.close();
    await f.worker.close();
    await f.manager.shutdown(false);
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a pre-cancel running status cannot resurrect a verified force stop", async () => {
  const fixture = await stopFixture(3, 100, true);
  fixture.manager.cancelTimeoutMs = 100;
  fixture.group.children[0].state = "completed";
  fixture.manager.save(fixture.group);
  const statusSocketPath = join(fixture.root, "stale-status.sock");
  let statusSocket: any;
  let statusRequest: any;
  let signalStatusReceived: (() => void) | undefined;
  const receivedStatus = new Promise<void>((resolve) => {
    signalStatusReceived = resolve;
  });
  const statusServer = createServer((socket) => {
    statusSocket = socket;
    socket.on("error", () => {});
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline < 0 || statusRequest) return;
      statusRequest = JSON.parse(buffer.slice(0, newline));
      signalStatusReceived?.();
    });
  });
  await new Promise<void>((resolve, reject) => {
    statusServer.once("error", reject);
    statusServer.listen(statusSocketPath, resolve);
  });
  const readManifest = fixture.manager.manifest.bind(fixture.manager);
  let useStaleSocket = true;
  fixture.manager.manifest = (child: any) => {
    const manifest = readManifest(child);
    if (!useStaleSocket) return manifest;
    useStaleSocket = false;
    return { ...manifest, controlSocket: statusSocketPath };
  };
  let stopped = false;
  fixture.manager.tmux.inspect = async () => ({
    dead: stopped,
    panePid: 21,
    placement: fixture.group.caller,
  });
  fixture.manager.tmux.forceStop = async (manifest: any) => {
    stopped = true;
    fixture.releaseCancel();
    await fixture.worker.close();
    return {
      workerEpoch: manifest.workerEpoch,
      paneId: manifest.placement.paneId,
      stoppedAt: new Date().toISOString(),
    };
  };
  const staleObservation = fixture.manager.observe(fixture.group, fixture.group.children[0]);
  try {
    await receivedStatus;
    const cancelled = await fixture.manager.operation(
      { operation: "cancel", child_id: fixture.child.childId },
      fixture.owner,
    );
    assert.equal(cancelled.details.child_id, fixture.child.childId);
    assert.equal(fixture.group.children[0].state, "cancelled");
    assert.equal(fixture.group.children[0].verifiedProcessStopped, true);
    assert.ok(statusSocket, "stale status request must be in flight before cancellation");
    statusSocket.end(
      JSON.stringify({
        protocol: 1,
        requestId: statusRequest.requestId,
        workerEpoch: fixture.group.children[0].launch.workerEpoch ?? "e".repeat(32),
        ok: true,
        receipt: "applied",
        sequence: 1,
        data: {
          ownerSessionId: fixture.owner,
          taskId: fixture.child.taskId,
          runtimeId: "runtime",
          groupId: fixture.child.jobId,
          childId: fixture.child.childId,
          attempt: fixture.child.attempt,
          workerEpoch: "e".repeat(32),
          sequence: 1,
          active: true,
          readyForPrompts: false,
          accepted_delivery: false,
          events: [],
        },
      }) + "\n",
    );
    await staleObservation;
    assert.equal(fixture.group.children[0].state, "cancelled");
    assert.equal(fixture.group.children[0].verifiedProcessStopped, true);
  } finally {
    statusSocket?.destroy();
    await new Promise<void>((resolve) => statusServer.close(() => resolve()));
    fixture.releaseCancel();
    await fixture.worker.close().catch(() => {});
    await fixture.manager.shutdown(false);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("owner refresh consumes a force-stop receipt after manager reconstruction", async () => {
  const fixture = await stopFixture(3);
  let restored: any;
  const child = fixture.group.children[0];
  const manifest = fixture.manager.manifest(child);
  assert.ok(manifest);
  const store = new TuiWorkerStore(child.directory);
  const proof = {
    workerEpoch: manifest.workerEpoch,
    paneId: manifest.placement.paneId,
    stoppedAt: new Date().toISOString(),
  };
  try {
    if (fixture.manager.timer) clearInterval(fixture.manager.timer);
    await fixture.manager.refresh(fixture.owner);
    await fixture.manager.shutdown(false);
    await fixture.worker.close();
    atomicPrivateJson(store.path("force-stop-proof.json"), proof);

    restored = new TuiNativeManager(
      fixture.root,
      () => "native",
      () => true,
      16,
    ) as any;
    restored.activate(fixture.owner);
    if (restored.timer) clearInterval(restored.timer);
    await restored.refresh(fixture.owner);
    const restoredGroup = restored.groups.get(fixture.group.id);
    const restoredChild = restoredGroup.children[0];

    assert.equal(restoredChild.state, "cancelled");
    assert.equal(restoredChild.verifiedProcessStopped, true);
    assert.equal(restoredChild.forceStopProof.workerEpoch, proof.workerEpoch);
    assert.equal(restoredGroup.cancelled, false, "exact-child stop must not cancel the group");
    const saved = JSON.parse(
      await readFile(join(fixture.root, "groups", `${fixture.group.id}.json`), "utf8"),
    );
    assert.equal(saved.children[0].verifiedProcessStopped, true);
    assert.equal(saved.children[0].forceStopProof.workerEpoch, proof.workerEpoch);
    assert.equal(saved.cancelled, false);
  } finally {
    await restored?.shutdown(false);
    await fixture.worker.close().catch(() => {});
    await fixture.manager.shutdown(false);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("receipt publication fences an already pending stale status response", async () => {
  const fixture = await stopFixture(3);
  const child = fixture.group.children[0];
  const manifest = fixture.manager.manifest(child);
  assert.ok(manifest);
  const statusSocketPath = join(fixture.root, "receipt-race.sock");
  let connection: any;
  let request: any;
  let signalRequest: (() => void) | undefined;
  const requestReceived = new Promise<void>((resolve) => {
    signalRequest = resolve;
  });
  const server = createServer((socket) => {
    connection = socket;
    socket.on("error", () => {});
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline < 0 || request) return;
      request = JSON.parse(buffer.slice(0, newline));
      signalRequest?.();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(statusSocketPath, resolve);
  });
  const realManifest = fixture.manager.manifest.bind(fixture.manager);
  fixture.manager.manifest = (target: any) => ({
    ...realManifest(target),
    controlSocket: statusSocketPath,
  });
  fixture.manager.tmux.inspect = async () => ({
    dead: false,
    panePid: 21,
    placement: manifest.placement,
  });
  const staleObservation = fixture.manager.observe(fixture.group, child);
  try {
    await requestReceived;
    const proof = {
      workerEpoch: manifest.workerEpoch,
      paneId: manifest.placement.paneId,
      stoppedAt: new Date().toISOString(),
    };
    atomicPrivateJson(new TuiWorkerStore(child.directory).path("force-stop-proof.json"), proof);
    connection.end(
      JSON.stringify({
        protocol: 1,
        requestId: request.requestId,
        workerEpoch: manifest.workerEpoch,
        ok: true,
        receipt: "applied",
        sequence: 999,
        data: {
          ownerSessionId: fixture.owner,
          taskId: child.taskId,
          runtimeId: manifest.runtimeId,
          groupId: fixture.group.id,
          childId: child.childId,
          attempt: child.attempt,
          workerEpoch: manifest.workerEpoch,
          sequence: 999,
          active: true,
          readyForPrompts: false,
          accepted_delivery: false,
          events: [],
        },
      }) + "\n",
    );
    await staleObservation;
    assert.equal(child.state, "cancelled");
    assert.equal(child.verifiedProcessStopped, true);
    assert.equal(child.forceStopProof.workerEpoch, proof.workerEpoch);
    assert.equal(fixture.group.cancelled, false);
  } finally {
    connection?.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fixture.worker.close().catch(() => {});
    await fixture.manager.shutdown(false);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("foreign stop receipts never apply to a different attempt", async () => {
  const fixture = await stopFixture(3);
  const child = fixture.group.children[0];
  const manifest = fixture.manager.manifest(child);
  assert.ok(manifest);
  const store = new TuiWorkerStore(child.directory);
  const valid = {
    workerEpoch: manifest.workerEpoch,
    paneId: manifest.placement.paneId,
    stoppedAt: new Date().toISOString(),
  };
  const mutations = [{ workerEpoch: "a".repeat(32) }, { paneId: "%wrong" }];
  try {
    if (fixture.manager.timer) clearInterval(fixture.manager.timer);
    await fixture.manager.refresh(fixture.owner);
    fixture.manager.tmux.inspect = async () => ({
      dead: false,
      panePid: 21,
      placement: manifest.placement,
    });
    for (const mutation of mutations) {
      atomicPrivateJson(store.path("force-stop-proof.json"), { ...valid, ...mutation });
      await fixture.manager.observe(fixture.group, child);
      assert.equal(child.verifiedProcessStopped, undefined);
      assert.equal(child.forceStopProof, undefined);
      assert.equal(child.state, "running");
    }
    atomicPrivateJson(store.path("force-stop-proof.json"), valid);
    child.attempt = 2;
    await fixture.manager.observe(fixture.group, child);
    assert.equal(child.verifiedProcessStopped, undefined);
    assert.equal(child.forceStopProof, undefined);
    child.attempt = 1;
    for (const [manifestField, proofField] of [
      ["workerEpoch", "workerEpoch"],
      ["placement", "paneId"],
    ]) {
      fixture.manager.manifest = () => ({ ...manifest, [manifestField]: undefined });
      atomicPrivateJson(store.path("force-stop-proof.json"), { ...valid, [proofField]: undefined });
      await fixture.manager.observe(fixture.group, child);
      assert.equal(child.verifiedProcessStopped, undefined);
      assert.equal(child.forceStopProof, undefined);
      assert.equal(child.state, "running");
    }
  } finally {
    await fixture.worker.close().catch(() => {});
    await fixture.manager.shutdown(false);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("exact direct-child cancellation is reachable and leaves siblings unchanged", async () => {
  const fixture = await stopFixture(3);
  const sibling: any = {
    ...fixture.group.children[0],
    childId: `subagent-child-${"e".repeat(24)}`,
    taskId: `subagent-task-${"f".repeat(24)}`,
    state: "completed",
    directory: join(fixture.root, "sibling"),
  };
  fixture.group.children.push(sibling);
  fixture.manager.save(fixture.group);
  fixture.manager.tmux.inspect = async () => ({
    dead: fixture.exited(),
    panePid: 1,
    placement: fixture.group.caller,
  });
  try {
    const result = await fixture.manager.operation(
      { operation: "cancel", child_id: fixture.child.childId },
      fixture.owner,
    );
    assert.equal(result.details.child_id, fixture.child.childId);
    assert.equal(fixture.group.children[0].state, "cancelled");
    assert.equal(sibling.state, "completed");
    assert.equal(fixture.group.cancelled, false);
  } finally {
    await fixture.worker.close();
    await fixture.manager.shutdown(false);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("cancel stops the worker's Pi or reports that it still runs", async (t) => {
  // #897: a cancelled worker used to keep its Pi process running.
  const cases = ["exits", "force-stopped", "unstoppable"] as const;
  for (const scenario of cases)
    await t.test(scenario, async () => {
      const fixture = await stopFixture(3);
      const child = fixture.group.children[0];
      let killed = false;
      let forceStops = 0;
      const dead = () => killed || fixture.exited();
      fixture.manager.tmux.inspect = async () => ({
        dead: dead(),
        panePid: 1,
        placement: fixture.group.caller,
      });
      if (scenario !== "exits")
        fixture.manager.exitIdleWorker = async () => {
          throw new Error("Worker request was accepted and is still running");
        };
      fixture.manager.tmux.forceStop = async () => {
        forceStops++;
        if (scenario === "unstoppable") throw new Error("Process identity unavailable");
        killed = true;
        return { workerEpoch: "e".repeat(32), paneId: "%1" };
      };
      try {
        const result = await fixture.manager.operation(
          { operation: "cancel", job_id: fixture.group.id },
          fixture.owner,
        );
        assert.equal(child.state, "cancelled");
        assert.equal(forceStops, scenario === "exits" ? 0 : 1);
        if (scenario === "unstoppable") {
          assert.equal(dead(), false);
          assert.notEqual(child.exited, true);
          assert.deepEqual(
            result.details.processes_still_running.map((row: any) => row.child_id),
            [child.childId],
          );
        } else {
          assert.equal(dead(), true);
          assert.equal(child.exited, true);
          assert.equal(result.details.processes_still_running, undefined);
          if (scenario === "force-stopped") assert.equal(child.verifiedProcessStopped, true);
        }
      } finally {
        await fixture.worker.close();
        await fixture.manager.shutdown(false);
        await rm(fixture.root, { recursive: true, force: true });
      }
    });
});

test("responsive Goal refusals never authorize a process-group stop", async (t) => {
  for (const refusedOperation of ["observe", "pause"]) {
    await t.test(refusedOperation, async () => {
      const fixture = await stopFixture(3);
      const child = fixture.group.children[0];
      child.spec.assignedGoal = {
        entryId: "11111111-1111-1111-1111-111111111111",
        policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
        goalTools: ["goal_complete", "goal_blocked", "goal_wait", "update_progress"],
      };
      fixture.manager.cancelTimeoutMs = 5000;
      fixture.manager.save(fixture.group);
      const requests: string[] = [];
      let stopCalls = 0;
      fixture.manager.goalRequest = async (...args: any[]) => {
        const operation = args[3].operation;
        requests.push(operation);
        if (operation === refusedOperation) throw new Error("Goal refused by current policy");
        assert.equal(operation, "observe");
        return { status: "active", goalId: "goal", activationId: "activation" };
      };
      fixture.manager.tmux.forceStop = async () => {
        stopCalls++;
        throw new Error("Responsive refusal must not signal the process group");
      };
      try {
        await assert.rejects(fixture.manager.cancelGroup(fixture.group, child), Error);
        assert.ok(requests.includes(refusedOperation));
        assert.equal(stopCalls, 0);
        assert.notEqual(child.verifiedProcessStopped, true);
        assert.equal(child.forceStopProof, undefined);
        assert.equal(fixture.group.cancelled, false);
      } finally {
        fixture.releaseCancel();
        await fixture.worker.close();
        await fixture.manager.shutdown(false);
        await rm(fixture.root, { recursive: true, force: true });
      }
    });
  }
});

test("hung Goal RPC force-stops, reconciles parent state, then reaps", async () => {
  const fixture = await stopFixture(3, 100);
  const entryId = "11111111-1111-1111-1111-111111111111";
  fixture.group.children[0].spec.assignedGoal = {
    entryId,
    policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
    goalTools: ["goal_complete", "goal_blocked", "goal_wait", "update_progress"],
  };
  const siblingDirectory = join(fixture.root, "workers", "e".repeat(24));
  const siblingId = `subagent-child-${"f".repeat(24)}`;
  const siblingTask = `subagent-task-${"a".repeat(24)}`;
  const siblingStore = new TuiWorkerStore(siblingDirectory, true);
  const sibling: any = {
    childId: siblingId,
    taskId: siblingTask,
    attempt: 1,
    directory: siblingDirectory,
    operatorCapability: "2".repeat(64),
    launch: { rec: "started", confirmedBy: "fixture" },
    started: true,
    state: "completed",
    reaped: false,
    spec: { cwd: fixture.root, task: "completed sibling" },
    notifiedSequence: 0,
  };
  const siblingManifest: any = {
    protocol: 1,
    ownerSessionId: fixture.owner,
    taskId: siblingTask,
    runtimeId: "sibling-runtime",
    groupId: fixture.child.jobId,
    childId: siblingId,
    attempt: 1,
    workerEpoch: "f".repeat(32),
    controlToken: "2".repeat(64),
    controlSocket: join(siblingDirectory, "control.sock"),
    sessionFile: join(siblingDirectory, "session.jsonl"),
    launchMode: "none",
    placement: { ...fixture.group.caller, paneId: "%2", ownershipNonce: "3".repeat(64) },
  };
  siblingStore.writeManifest(siblingManifest);
  fixture.group.children.push(sibling);
  fixture.manager.save(fixture.group);
  fixture.manager.cancelTimeoutMs = 100;
  let processStopped = false;
  let stopProof: any;
  let goalPauseReconciliations = 0;
  let goalSocketCalls = 0;
  let goalCallsAfterStop = 0;
  const registry = new DelegatedGoalRegistry(
    fixture.owner,
    {
      async start() {
        return fixture.child;
      },
      async resume() {
        return fixture.child;
      },
      async pause() {},
    },
    () => {},
    {
      version: 1,
      revision: 0,
      entries: [
        {
          id: entryId,
          revision: 1,
          text: "Stop the unresponsive coordinator",
          status: "active",
          tasks: [],
          child: fixture.child,
          tokenBudget: null,
          tokensUsed: 0,
          automaticTurns: 0,
          noProgressTurns: 0,
          summary: null,
          waiting: "active",
        },
      ],
    },
  );
  const releaseWorkflow = installWorkflowService({
    async reconcileVerifiedStoppedGoal(identity: any, proof: any) {
      goalPauseReconciliations++;
      return await registry.reconcileVerifiedStoppedChild(fixture.owner, identity, proof);
    },
  });
  fixture.manager.tmux.inspect = async () => ({
    dead: processStopped,
    panePid: 21,
    placement: fixture.group.caller,
  });
  fixture.manager.tmux.forceStop = async (manifest: any) => {
    assert.equal(manifest.childId, fixture.child.childId);
    processStopped = true;
    fixture.releaseCancel();
    await fixture.worker.close();
    stopProof = {
      workerEpoch: manifest.workerEpoch,
      paneId: manifest.placement.paneId,
      stoppedAt: new Date().toISOString(),
    };
    return stopProof;
  };
  fixture.manager.goalRequest = async (...args: any[]) => {
    goalSocketCalls++;
    if (processStopped) {
      goalCallsAfterStop++;
      throw new Error("dead Goal socket used after verified process stop");
    }
    const signal = args[5] as AbortSignal;
    return await new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };
  fixture.manager.tmux.reap = async (_manifest: any, _timeout: any, options: any) => {
    await options.onVerifiedStop?.(fixture.group.children[0].forceStopProof);
  };
  try {
    const pendingCancel = fixture.manager.operation(
      { operation: "cancel", child_id: fixture.child.childId },
      fixture.owner,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    // A second cancel of the same worker joins the one in flight.
    const joinedCancel = fixture.manager.operation(
      { operation: "cancel", child_id: fixture.child.childId },
      fixture.owner,
    );
    await fixture.manager.refresh(fixture.owner);
    const cancelled = await pendingCancel;
    assert.equal(cancelled.details.child_id, fixture.child.childId);
    assert.equal((await joinedCancel).details.child_id, fixture.child.childId);
    assert.equal(fixture.group.children[0].state, "cancelled");
    assert.equal(sibling.state, "completed");
    assert.equal(fixture.group.cancelled, false);
    assert.equal(fixture.group.children[0].verifiedProcessStopped, true);
    assert.deepEqual(fixture.group.children[0].forceStopProof, stopProof);
    assert.equal(goalPauseReconciliations, 1);
    assert.equal(goalSocketCalls, 1, "the assigned Goal socket was contacted and never answered");
    assert.equal(goalCallsAfterStop, 0, "force-stop must not call the dead Goal socket again");
    assert.equal(registry.snapshot().entries[0].status, "paused");
    assert.equal(registry.snapshot().entries[0].stopProof?.workerEpoch, stopProof.workerEpoch);
    assert.equal(processStopped, true);

    await fixture.manager.refresh(fixture.owner);
    assert.equal(fixture.group.children[0].state, "cancelled", "refresh must not resurrect stop");
    assert.equal(sibling.state, "completed", "refresh must not cancel an untouched sibling");
    const reaped = await fixture.manager.operation(
      { operation: "reap", job_id: fixture.child.jobId },
      fixture.owner,
    );
    assert.equal(reaped.details.operation, "reap");
    assert.equal(fixture.group.children[0].reaped, true);
    assert.equal(goalPauseReconciliations, 2, "reap retries durable Goal stop reconciliation");
  } finally {
    releaseWorkflow();
    fixture.releaseCancel();
    await fixture.worker.close().catch(() => {});
    await fixture.manager.shutdown(false);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("force reap keeps an unresolved normal cleanup identity while proving the stop", async () => {
  const fixture = await stopFixture(3, 100, true);
  fixture.manager.cancelTimeoutMs = 100;
  const child = fixture.group.children[0];
  const priorRequestId = `cleanup-prepare_reap-1:${"b".repeat(24)}`;
  child.cleanupRequests = {
    prepare_reap: {
      operationKey: `reap:${"e".repeat(32)}:verify`,
      logicalRequestId: "normal-reap-logical-request",
      requestId: priorRequestId,
      workerEpoch: "e".repeat(32),
      attempt: 1,
      settled: false,
    },
  };
  fixture.manager.save(fixture.group);
  let stopped = false;
  let stopProof: any;
  fixture.manager.tmux.inspect = async () => ({
    dead: stopped,
    panePid: 21,
    placement: fixture.group.caller,
  });
  fixture.manager.tmux.forceStop = async () => {
    stopped = true;
    fixture.releaseCancel();
    await fixture.worker.close();
    stopProof = {
      workerEpoch: "e".repeat(32),
      paneId: "%1",
      stoppedAt: new Date().toISOString(),
    };
    return stopProof;
  };
  fixture.manager.tmux.reap = async (_manifest: any, _timeout: any, options: any) => {
    assert.equal(options.force, true);
    assert.equal(options.reason, "Human confirmed forced recovery");
    assert.equal(
      options.requestId,
      priorRequestId,
      "force status probe must retain the old binding",
    );
    await assert.rejects(options.onRequestId(`cleanup-prepare_reap-2:${"c".repeat(24)}`), Error);
    await options.onVerifiedStop(stopProof);
    return stopProof;
  };
  try {
    const result = await fixture.manager.operation(
      {
        operation: "reap",
        job_id: fixture.child.jobId,
        force: true,
        reason: "Human confirmed forced recovery",
      },
      fixture.owner,
    );
    assert.equal(result.details.operation, "reap");
    assert.equal(stopped, true);
    assert.equal(fixture.group.children[0].verifiedProcessStopped, true);
    assert.deepEqual(fixture.group.children[0].forceStopProof, stopProof);
    assert.equal(fixture.group.children[0].cleanupRequests.prepare_reap.requestId, priorRequestId);
    assert.equal(fixture.group.children[0].cleanupRequests.prepare_reap.settled, true);
    assert.equal(fixture.group.children[0].reaped, true);
  } finally {
    fixture.releaseCancel();
    await fixture.worker.close().catch(() => {});
    await fixture.manager.shutdown(false);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("stopGoal awaits stop proof without publishing a cancelled completion (#1146)", async () => {
  const fixture = await stopFixture(3);
  const notices: any[] = [];
  fixture.manager.notify = (notice: any) => (notices.push(notice), true);
  try {
    await fixture.manager.stopGoal(fixture.owner, fixture.child, "goal");
    assert.equal(fixture.observations(), 4);
    await fixture.manager.refresh(fixture.owner, fixture.group);
    assert.equal(notices.filter((notice) => notice.completion).length, 0);
  } finally {
    await fixture.worker.close();
    await fixture.manager.shutdown(false);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("stopGoal enforces its bounded deadline and retries only known pending proof", async () => {
  const fixture = await stopFixture(Number.POSITIVE_INFINITY, 250);
  try {
    await assert.rejects(
      fixture.manager.stopGoal(fixture.owner, fixture.child, "goal"),
      (error: unknown) =>
        error instanceof Error &&
        error.name === "ManagedGoalStopTimeoutError" &&
        fixture.observations() > 1,
    );
  } finally {
    await fixture.worker.close();
    await fixture.manager.shutdown(false);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("persisted pre-gate resume failure does not become the current task attempt", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-resume-no-effect-ledger-"));
  const previousLauncher = process.env.PI_TUI_WORKER_LAUNCHER;
  const previousMode = process.env.PI_TUI_WORKER_LAUNCH_MODE;
  process.env.PI_TUI_WORKER_LAUNCHER = process.env.PI_TUI_TEST_PI ?? "/nix/store/fixture/bin/pi";
  process.env.PI_TUI_WORKER_LAUNCH_MODE = "none";
  const manager = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  ) as any;
  const owner = "ledger-parent";
  const entryId = "11111111-1111-1111-1111-111111111111";
  const taskId = `subagent-task-${"a".repeat(24)}`;
  const oldChildId = `subagent-child-${"b".repeat(24)}`;
  const oldGroupId = `subagent-job-${"c".repeat(24)}`;
  const failedChildId = `subagent-child-${"d".repeat(24)}`;
  const failedGroupId = `subagent-job-${"e".repeat(24)}`;
  const oldDirectory = join(root, "workers", "1".repeat(24));
  const failedDirectory = join(root, "workers", "2".repeat(24));
  const oldStore = new TuiWorkerStore(oldDirectory, true);
  new TuiWorkerStore(failedDirectory, true);
  const assignment = {
    entryId,
    policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
    goalTools: ["goal_complete", "goal_blocked", "goal_wait", "update_progress"],
  };
  const oldPlacement = {
    socketPath: "/tmp/restarted-private-tmux",
    serverEpoch: "1:2",
    sessionId: "$1",
    windowId: "@1",
    paneId: "%1",
    ownershipNonce: "f".repeat(64),
  };
  oldStore.writeManifest({
    protocol: 1,
    ownerSessionId: owner,
    taskId,
    runtimeId: "old-runtime",
    groupId: oldGroupId,
    childId: oldChildId,
    attempt: 1,
    workerEpoch: "1".repeat(32),
    controlToken: "2".repeat(64),
    controlSocket: join(oldDirectory, "control.sock"),
    sessionFile: join(oldDirectory, "session.jsonl"),
    launchMode: "none",
    placement: oldPlacement,
    activityCwd: root,
    assignedGoal: assignment,
    tools: assignment.goalTools,
  } as any);
  const oldChild: any = {
    childId: oldChildId,
    taskId,
    attempt: 1,
    directory: oldDirectory,
    activityCwd: root,
    spec: { task: "resume after restart", cwd: root, assignedGoal: assignment },
    state: "cancelled",
    operatorCapability: "3".repeat(64),
    started: true,
    reaped: false,
    notifiedSequence: 0,
  };
  const failedChild: any = {
    ...oldChild,
    childId: failedChildId,
    attempt: 2,
    directory: failedDirectory,
    state: "failed",
    started: false,
    launchNoEffect: true,
    error: "tmux confirmed the pre-gate pane disappeared",
  };
  const group = (id: string, child: any) => ({
    version: 1,
    id,
    owner,
    createdAt: new Date().toISOString(),
    mode: "single",
    background: true,
    cancelled: child.state === "cancelled",
    children: [child],
    caller: oldPlacement,
    parentOwnerToken: `${process.pid}:1`,
    operatorEnabled: true,
    launcher: "/nix/store/fixture/pi",
    launchMode: "none",
  });
  const oldGroup = group(oldGroupId, oldChild);
  const failedGroup = group(failedGroupId, failedChild);
  manager.groups.set(oldGroupId, oldGroup);
  manager.groups.set(failedGroupId, failedGroup);
  manager.owner = owner;
  manager.save(oldGroup);
  manager.save(failedGroup);
  await manager.shutdown(false);

  const restored = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  ) as any;
  try {
    restored.loadRetainedGroups(owner);
    const retainedOld = restored.groups.get(oldGroupId);
    const retainedChild = retainedOld.children[0];
    assert.equal(restored.isCurrentTaskAttempt(owner, retainedOld, retainedChild), true);
    assert.equal(restored.byChild(owner, taskId).child.childId, oldChildId);
    restored.activate(owner);
    restored.tmux.resolveCaller = async () => oldPlacement;
    restored.tmux.inspect = async () => ({ dead: true });
    restored.tmux.waitReady = async () => {};
    let launches = 0;
    restored.tmux.launch = async (input: any) => {
      launches++;
      const directory = input.directory;
      const manifest: any = {
        protocol: 1,
        ownerSessionId: owner,
        taskId: input.taskId,
        runtimeId: "resumed-runtime",
        groupId: input.groupId,
        childId: input.childId,
        attempt: input.attempt,
        workerEpoch: "4".repeat(32),
        controlToken: "5".repeat(64),
        controlSocket: join(directory, "control.sock"),
        sessionFile: join(directory, "session.jsonl"),
        launchMode: "none",
        placement: { ...oldPlacement, paneId: "%2", ownershipNonce: "6".repeat(64) },
        activityCwd: input.activityCwd,
        assignedGoal: input.assignedGoal,
      };
      manifest.tools = input.tools;
      new TuiWorkerStore(directory, true).writeManifest(manifest);
      return manifest;
    };
    const next = await restored.launchGoal(
      owner,
      root,
      { task: "resume after restart", model: "fixture/model", tools: assignment.goalTools },
      assignment,
      { taskId, childId: oldChildId, jobId: oldGroupId, attempt: 1 },
      undefined,
      undefined,
    );
    assert.equal(launches, 0);
    assert.equal(next.taskId, taskId);
    assert.equal(next.attempt, 2);
    assert.notEqual(next.jobId, failedGroupId);
    assert.equal(restored.byChild(owner, taskId).child.childId, next.childId);
    await restored.awaitGoalReady(owner, next);
    assert.equal(launches, 1);
  } finally {
    if (previousLauncher === undefined) delete process.env.PI_TUI_WORKER_LAUNCHER;
    else process.env.PI_TUI_WORKER_LAUNCHER = previousLauncher;
    if (previousMode === undefined) delete process.env.PI_TUI_WORKER_LAUNCH_MODE;
    else process.env.PI_TUI_WORKER_LAUNCH_MODE = previousMode;
    await restored.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});

test("restored task ledger retries while an older refresh is blocked (#1009)", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-no-effect-task-ledger-"));
  const previousLauncher = process.env.PI_TUI_WORKER_LAUNCHER;
  const previousMode = process.env.PI_TUI_WORKER_LAUNCH_MODE;
  process.env.PI_TUI_WORKER_LAUNCHER = process.env.PI_TUI_TEST_PI ?? "/nix/store/fixture/bin/pi";
  process.env.PI_TUI_WORKER_LAUNCH_MODE = "none";
  const owner = "ledger-parent";
  const entryId = "11111111-1111-1111-1111-111111111111";
  const taskId = `subagent-task-${"a".repeat(24)}`;
  const oldChildId = `subagent-child-${"b".repeat(24)}`;
  const oldGroupId = `subagent-job-${"c".repeat(24)}`;
  const failedChildId = `subagent-child-${"d".repeat(24)}`;
  const failedGroupId = `subagent-job-${"e".repeat(24)}`;
  const oldDirectory = join(root, "workers", "1".repeat(24));
  const failedDirectory = join(root, "workers", "2".repeat(24));
  const oldStore = new TuiWorkerStore(oldDirectory, true);
  new TuiWorkerStore(failedDirectory, true);
  const assignment = {
    entryId,
    policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
    goalTools: ["goal_complete", "goal_blocked", "goal_wait", "update_progress"],
  };
  const oldPlacement = {
    socketPath: join(root, "tmux.sock"),
    serverEpoch: "1:2",
    sessionId: "$1",
    windowId: "@1",
    paneId: "%1",
    ownershipNonce: "f".repeat(64),
  };
  oldStore.writeManifest({
    protocol: 1,
    ownerSessionId: owner,
    taskId,
    runtimeId: "old-runtime",
    groupId: oldGroupId,
    childId: oldChildId,
    attempt: 1,
    workerEpoch: "1".repeat(32),
    controlToken: "2".repeat(64),
    controlSocket: join(oldDirectory, "control.sock"),
    sessionFile: join(oldDirectory, "session.jsonl"),
    launchMode: "none",
    placement: oldPlacement,
    activityCwd: root,
    assignedGoal: assignment,
    tools: assignment.goalTools,
  } as any);
  const makeChild = (childId: string, attempt: number, directory: string, state: string) => ({
    childId,
    taskId,
    attempt,
    directory,
    activityCwd: root,
    spec: {
      task: "resume after missing-pane failure",
      cwd: root,
      model: "fixture/model",
      worktree: false,
      assignedGoal: assignment,
    },
    state,
    operatorCapability: "3".repeat(64),
    started: state !== "failed",
    reaped: false,
    notifiedSequence: 0,
    ...(state === "failed" ? { launchNoEffect: true } : {}),
  });
  const oldChild = makeChild(oldChildId, 1, oldDirectory, "cancelled");
  const failedChild = makeChild(failedChildId, 2, failedDirectory, "failed");
  const makeGroup = (id: string, child: any) => ({
    version: 1,
    id,
    owner,
    createdAt: new Date().toISOString(),
    mode: "single",
    background: true,
    cancelled: child.state === "cancelled",
    children: [child],
    caller: oldPlacement,
    parentOwnerToken: `${process.pid}:1`,
    operatorEnabled: true,
    launcher: "/nix/store/fixture/bin/pi",
    launchMode: "none",
  });
  const oldGroup = makeGroup(oldGroupId, oldChild);
  const failedGroup = makeGroup(failedGroupId, failedChild);
  const initialManager: any = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  );
  initialManager.groups.set(oldGroupId, oldGroup);
  initialManager.groups.set(failedGroupId, failedGroup);
  initialManager.owner = owner;
  initialManager.save(oldGroup);
  initialManager.save(failedGroup);
  await initialManager.shutdown(false);

  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  );
  const blocked = Promise.withResolvers<void>();
  const scanned = Promise.withResolvers<void>();
  manager.observeDescendants = async () => {
    scanned.resolve();
    await blocked.promise;
    return [];
  };
  try {
    manager.loadRetainedGroups(owner);
    const restoredOld = manager.groups.get(oldGroupId);
    const restoredChild = restoredOld.children[0];
    assert.equal(manager.isCurrentTaskAttempt(owner, restoredOld, restoredChild), true);
    assert.equal(manager.byChild(owner, taskId).child.childId, oldChildId);
    manager.tmux.resolveCaller = async () => oldPlacement;
    manager.tmux.inspect = async () => ({ dead: true });
    manager.tmux.waitReady = async () => {};
    let launches = 0;
    manager.tmux.launch = async (input: any) => {
      launches++;
      const directory = input.directory;
      const manifest: any = {
        protocol: 1,
        ownerSessionId: owner,
        taskId: input.taskId,
        runtimeId: "resumed-runtime",
        groupId: input.groupId,
        childId: input.childId,
        attempt: input.attempt,
        workerEpoch: "4".repeat(32),
        controlToken: "5".repeat(64),
        controlSocket: join(directory, "control.sock"),
        sessionFile: join(directory, "session.jsonl"),
        launchMode: "none",
        placement: { ...oldPlacement, paneId: "%2", ownershipNonce: "6".repeat(64) },
        activityCwd: input.activityCwd,
        assignedGoal: input.assignedGoal,
      };
      manifest.tools = input.tools;
      new TuiWorkerStore(directory, true).writeManifest(manifest);
      return manifest;
    };
    manager.activate(owner);
    if (manager.timer) clearInterval(manager.timer);
    // The activation scan has captured only old groups. Launch returns without joining it.
    await scanned.promise;
    const olderRefresh = manager.refreshFlight;
    const next = await manager.launchGoal(
      owner,
      root,
      {
        task: "resume after missing-pane failure",
        model: "fixture/model",
        worktree: false,
        tools: assignment.goalTools,
      },
      assignment,
      { taskId, childId: oldChildId, jobId: oldGroupId, attempt: 1 },
    );
    assert.equal(launches, 0);
    assert.equal(next.taskId, taskId);
    assert.equal(next.attempt, 2);
    assert.notEqual(next.jobId, failedGroupId);
    assert.equal(manager.byChild(owner, taskId).child.childId, next.childId);
    assert.equal(manager.refreshFlight, olderRefresh);
    blocked.resolve();
    await olderRefresh;
    await manager.refresh(owner);
    assert.equal(launches, 1);
  } finally {
    blocked.resolve();
    if (previousLauncher === undefined) delete process.env.PI_TUI_WORKER_LAUNCHER;
    else process.env.PI_TUI_WORKER_LAUNCHER = previousLauncher;
    if (previousMode === undefined) delete process.env.PI_TUI_WORKER_LAUNCH_MODE;
    else process.env.PI_TUI_WORKER_LAUNCH_MODE = previousMode;
    await manager.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});

test("a committed launch gate does not certify a failed resume as no effect", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-committed-goal-gate-"));
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => false,
    16,
  );
  const owner = "parent";
  const entryId = "11111111-1111-1111-1111-111111111111";
  const previous = {
    taskId: `subagent-task-${"a".repeat(24)}`,
    childId: `subagent-child-${"b".repeat(24)}`,
    jobId: `subagent-job-${"c".repeat(24)}`,
    attempt: 1,
  };
  const oldChild: any = {
    ...previous,
    directory: join(root, "old-worker"),
    state: "waiting",
    reaped: false,
    spec: { cwd: root, task: "old goal coordinator", assignedGoal: { entryId } },
  };
  const oldGroup: any = { id: previous.jobId, owner, children: [oldChild] };
  const oldManifest = { sessionFile: join(root, "retained-session.jsonl") };
  const failedGroupId = `subagent-job-${"d".repeat(24)}`;
  const failedChild: any = {
    ...previous,
    childId: `subagent-child-${"e".repeat(24)}`,
    jobId: failedGroupId,
    attempt: 2,
    directory: join(root, "failed-worker"),
    state: "failed",
    error: "launch failed after Pi gate release",
  };
  const failedGroup: any = { id: failedGroupId, owner, children: [failedChild] };
  await mkdir(failedChild.directory, { recursive: true, mode: 0o700 });
  await writeFile(join(failedChild.directory, "launch-ready"), "ready\\n", { mode: 0o600 });
  manager.ready = () => true;
  manager.disposition = () => "native";
  manager.loadRetainedGoal = async () => {};
  manager.goalAttempt = manager.goalManifest = () => ({ g: oldGroup, c: oldChild, m: oldManifest });
  manager.tmux.inspect = async () => ({ dead: true });
  manager.launch = async () => ({ details: { job_id: failedGroupId } });
  manager.refresh = async () => {};
  manager.owned = () => failedGroup;
  manager.manifest = () => undefined;
  try {
    await assert.rejects(
      manager.launchGoal(
        owner,
        root,
        { task: "resume after released launch gate" },
        {
          entryId,
          policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
          goalTools: ["goal_complete", "goal_blocked", "goal_wait", "update_progress"],
        },
        previous,
      ),
      (error: unknown) => !(error instanceof DelegatedGoalNoEffectError),
    );
  } finally {
    await manager.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});

test("unrelated pending intent does not revoke an active Goal prompt authority", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-unrelated-goal-prompt-"));
  const restoreGoals = goalStoreFixture(root);
  const owner = "prompt-parent";
  const goalId = "22222222-2222-2222-2222-222222222222";
  const assignment = {
    entryId: goalId,
    policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
    goalTools: ["goal_complete", "goal_blocked", "goal_wait", "update_progress"],
  };
  const groupId = `subagent-job-${"a".repeat(24)}`;
  const childId = `subagent-child-${"b".repeat(24)}`;
  const taskId = `subagent-task-${"c".repeat(24)}`;
  const directory = join(root, "workers", "d".repeat(24));
  const workerStore = new TuiWorkerStore(directory, true);
  const manifest: any = {
    protocol: 1,
    ownerSessionId: owner,
    taskId,
    runtimeId: "runtime",
    groupId,
    childId,
    attempt: 1,
    workerEpoch: "e".repeat(32),
    controlToken: "f".repeat(64),
    controlSocket: join(directory, "control.sock"),
    sessionFile: join(directory, "session.jsonl"),
    launchMode: "none",
    placement: {
      socketPath: "/tmp/private-tmux",
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%1",
      ownershipNonce: "a".repeat(64),
    },
    assignedGoal: assignment,
    tools: assignment.goalTools,
  };
  workerStore.writeManifest(manifest);
  const sent: unknown[] = [];
  let resolveDispatch!: () => void;
  const dispatched = new Promise<void>((resolve) => (resolveDispatch = resolve));
  const worker = new TuiWorkerServer(workerStore, {
    isIdle: () => true,
    goalState: () => ({ entryId: goalId, status: "active" }),
    send(message: unknown) {
      sent.push(message);
      resolveDispatch();
    },
    abort() {},
    shutdown() {},
  });
  const child: any = {
    childId,
    taskId,
    attempt: 1,
    directory,
    operatorCapability: "1".repeat(64),
    state: "running",
    started: true,
    reaped: false,
    spec: { cwd: root, task: "active unrelated Goal", assignedGoal: assignment },
  };
  const group: any = {
    id: groupId,
    owner,
    cancelled: false,
    background: true,
    mode: "single",
    launchMode: "none",
    caller: manifest.placement,
    children: [child],
  };
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  );
  manager.groups.set(groupId, group);
  manager.loadRetainedTarget = () => {};
  manager.save = () => {};
  manager.tmux.inspect = async () => ({ dead: false, panePid: 1, placement: manifest.placement });
  manager.goalRequest = async () => ({ status: "active" });
  const pendingStore = await savedGoalStore(owner);
  await seedGoalIntents(pendingStore, [
    {
      requestId: "unrelated-pending-pause",
      action: "goals.pause",
      entryId: "11111111-1111-1111-1111-111111111111",
      expectedEntryRevision: 3,
    },
  ]);
  try {
    await worker.start();
    const result = await manager.operation(
      {
        operation: "prompt",
        job_id: groupId,
        child_id: childId,
        message: "Continue the active unrelated Goal.",
      },
      owner,
    );
    assert.equal(result.details.prompt_receipt, "queued");
    await dispatched;
    assert.equal(sent.length, 1);
    assert.equal(result.details.job_id, groupId);
    assert.equal(child.state, "running");
  } finally {
    restoreGoals();
    await worker.close();
    await manager.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});

test("an unrelated pending intent preserves exact completed-goal observation", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-goal-intent-observation-"));
  const restoreGoals = goalStoreFixture(root);
  const owner = "parent-session";
  const linked = {
    taskId: "task-b",
    childId: "child-b",
    jobId: "job-b",
    attempt: 1,
  };
  const entry = {
    id: "22222222-2222-2222-2222-222222222222",
    revision: 1,
    text: "completed unrelated goal",
    status: "complete" as const,
    tasks: [],
    child: linked,
    tokenBudget: null,
    tokensUsed: 0,
    automaticTurns: 0,
    noProgressTurns: 0,
    summary: "verified",
    waiting: null,
  };
  const store = await savedGoalStore(owner);
  await store.save({ version: 1, revision: 1, entries: [entry] });
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => false,
    16,
  );
  const group: any = { id: linked.jobId, owner, children: [] };
  const child: any = {
    ...linked,
    spec: { cwd: root, assignedGoal: { entryId: entry.id } },
    reaped: false,
  };
  try {
    const pendingOther = {
      requestId: "pending-other-goal",
      action: "goals.pause",
      entryId: "11111111-1111-1111-1111-111111111111",
      expectedEntryRevision: 4,
    };
    const pendingThird = {
      requestId: "pending-third-goal",
      action: "goals.start",
      entryId: "33333333-3333-3333-3333-333333333333",
      expectedEntryRevision: 2,
    };
    await seedGoalIntents(store, [pendingOther, pendingThird]);
    assert.deepEqual(await store.loadIntent(), [pendingOther, pendingThird]);
    assert.equal(await manager.parentCompletedGoal(group, child), true);
    await store.saveIntent([
      pendingOther,
      {
        requestId: "pending-this-goal",
        action: "goals.pause",
        entryId: entry.id,
        expectedEntryRevision: entry.revision,
      },
    ]);
    assert.equal(await manager.parentCompletedGoal(group, child), false);
  } finally {
    restoreGoals();
    await manager.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "dead worker cancellation stays incomplete when child-local job " + "authority is unavailable",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-dead-goal-cancel-"));
    const manager: any = new TuiNativeManager(
      root,
      () => "native",
      () => false,
      16,
    );
    const goalCalls: unknown[] = [];
    const child: any = {
      childId: `subagent-child-${"a".repeat(24)}`,
      taskId: `subagent-task-${"b".repeat(24)}`,
      attempt: 1,
      directory: join(root, "worker"),
      state: "running",
      reaped: false,
      spec: { cwd: root, task: "resume", assignedGoal: { entryId: "goal-entry" } },
    };
    const sibling: any = {
      ...child,
      childId: `subagent-child-${"d".repeat(24)}`,
      taskId: `subagent-task-${"e".repeat(24)}`,
      directory: join(root, "sibling"),
      state: "completed",
    };
    const group: any = {
      id: `subagent-job-${"c".repeat(24)}`,
      owner: "parent",
      cancelled: false,
      children: [child, sibling],
    };
    manager.owner = group.owner;
    manager.tmux.inspect = async () => ({ dead: true, gone: true });
    manager.goalRequest = async (...args: unknown[]) => goalCalls.push(args);
    manager.manifest = () => ({ placement: { paneId: "%1" } });
    try {
      const failure = await manager.cancelGroup(group).then(
        () => undefined,
        (error: unknown) => error,
      );
      assert.ok(failure instanceof Error);
      assert.equal(group.cancelled, true);
      assert.equal(manager.publicGroup(group).status, "running");
      assert.equal(child.state, "running");
      assert.ok(child.error);
      assert.equal(sibling.state, "completed");
      assert.ok(sibling.error);
      assert.deepEqual(goalCalls, []);
      const persisted = JSON.parse(
        await readFile(join(root, "groups", `${group.id}.json`), "utf8"),
      );
      assert.equal(persisted.children[0].state, "running");
      assert.ok(persisted.children[0].error);
      assert.equal(persisted.children[1].state, "completed");
      assert.ok(persisted.children[1].error);
    } finally {
      await manager.shutdown(false);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "task lookup after disk reload selects highest attempt, not random group ID " + "order",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-resume-order-"));
    const manager: any = new TuiNativeManager(
      root,
      () => "native",
      () => false,
      16,
    );
    const taskId = `subagent-task-${"a".repeat(24)}`;
    const children: any[] = [];
    try {
      // Lexical disk order places the original attempt last, as in the incident.
      for (const [digit, attempt] of [
        ["1", 3],
        ["5", 2],
        ["9", 1],
      ] as const) {
        const groupId = `subagent-job-${digit.repeat(24)}`;
        const directory = join(root, "workers", digit.repeat(24));
        const child = {
          childId: `subagent-child-${digit.repeat(24)}`,
          taskId,
          attempt,
          directory,
          operatorCapability: "a".repeat(64),
          state: "completed",
          spec: { cwd: root, task: "Worktree UI" },
        };
        children.push(child);
        const group = { version: 1, id: groupId, owner: "parent", children: [child] };
        publishNativeGroupMembership(root, group);
        atomicPrivateJson(join(root, "groups", `${groupId}.json`), group);
      }
      const restored: any = new TuiNativeManager(
        root,
        () => "native",
        () => false,
        16,
      );
      restored.loadRetainedGroups("parent");
      assert.equal(restored.byChild("parent", taskId).child.attempt, 3);
      assert.equal(
        restored.byChild("parent", children[2].childId).child.attempt,
        1,
        "explicit child lookup remains exact",
      );
      assert.throws(() => restored.byChild("foreign", taskId), Error);
      // The existing claim guard remains strict; the selected successor clears it.
      const identity = {
        ownerSessionId: "parent",
        taskId,
        groupId: "old-group",
        childId: children[0].childId,
        attempt: 3,
        runtimeId: "old-runtime",
        workerEpoch: "old-epoch",
      };
      const names = new TaskNameStore(children[0].directory, identity);
      await names.claim("Worktree UI");
      const selected = restored.byChild("parent", taskId).child;
      const successor = {
        ...identity,
        attempt: selected.attempt + 1,
        childId: "new-child",
        runtimeId: "new-runtime",
        workerEpoch: "new-epoch",
      };
      await assert.rejects(
        new TaskNameStore(children[0].directory, { ...successor, attempt: 3 }).claim("Worktree UI"),
        Error,
      );
      assert.equal(
        (await new TaskNameStore(children[0].directory, successor).claim("Worktree UI")).attempt,
        4,
      );
      await restored.shutdown(false);
    } finally {
      await manager.shutdown(false);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "read-only native task snapshot/report avoids refresh and excludes private artifact " + "fields",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-readonly-task-"));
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
      taskId: `subagent-task-${"a".repeat(24)}`,
      runtimeId: "runtime-public",
      groupId: `subagent-job-${"b".repeat(24)}`,
      childId: `subagent-child-${"c".repeat(24)}`,
      attempt: 2,
      workerEpoch: "d".repeat(32),
      controlToken: "e".repeat(64),
      controlSocket: join(directory, "control.sock"),
      sessionFile: join(directory, "session.jsonl"),
      launchMode: "none",
      placement: {
        socketPath: "/tmp/tmux",
        serverEpoch: "1:2",
        sessionId: "$1",
        windowId: "@1",
        paneId: "%1",
        ownershipNonce: "f".repeat(64),
      },
    };
    store.writeManifest(manifest);
    const report = store.report(9, {
      sessionFile: "/secret/session.jsonl",
      timestamp: "2026-01-02T03:04:05.000Z",
      contextTokens: 100,
      assistant: {
        content: [
          { type: "toolCall", id: "private-call", name: "bash", arguments: { command: "secret" } },
          { type: "text", text: "Final answer 🌍" },
        ],
      },
    });
    manager.owner = "parent";
    const child: any = {
      childId: manifest.childId,
      taskId: manifest.taskId,
      attempt: 2,
      directory,
      report,
      spec: { cwd: root, task: "Review feature" },
      state: "completed",
      lastOutcome: undefined,
    };
    manager.groups.set(manifest.groupId, {
      id: manifest.groupId,
      owner: "parent",
      createdAt: "2026-01-01T00:00:00.000Z",
      children: [child],
    });
    manager.refresh = async () => {
      throw new Error("read-only call must not refresh");
    };
    try {
      const tasks = manager.readonlyTaskList("parent");
      assert.equal(tasks.length, 1);
      assert.equal(tasks[0].runtimeId, "runtime-public");
      assert.equal(tasks[0].attempt, 2);
      assert.equal(tasks[0].lastUpdated, null);
      const names = new TaskNameStore(directory, manifest);
      await names.claim("Parser Review");
      assert.equal(manager.readonlyTaskList("parent")[0].title, "Parser Review");
      await names.rename("User Parser Name", 1, "paseo");
      const renamedTasks = manager.readonlyTaskList("parent");
      assert.equal(renamedTasks[0].title, "User Parser Name");
      assert.equal(renamedTasks[0].taskId, tasks[0].taskId);
      assert.equal(renamedTasks[0].runtimeId, tasks[0].runtimeId);
      assert.equal(renamedTasks[0].attempt, 2);
      await new TaskNameStore(join(root, "workers", "new-attempt"), {
        ...manifest,
        attempt: 3,
        runtimeId: "new-runtime",
        workerEpoch: "new-epoch",
      }).claim("Do Not Replace");
      assert.equal(
        manager.readonlyTaskList("parent")[0].title,
        "User Parser Name",
        "retained attempt shares stable canonical name",
      );
      assert.equal(JSON.stringify(tasks).includes("controlToken"), false);
      const answer = manager.readonlyTaskReport("parent", manifest.taskId, 48 * 1024);
      assert.equal(answer.text, "Final answer 🌍");
      assert.equal(answer.lastUpdated, "2026-01-02T03:04:05.000Z");
      for (const privateValue of [
        "/secret/session.jsonl",
        "private-call",
        "secret",
        "contextTokens",
      ])
        assert.equal(answer.text.includes(privateValue), false);
      const clipped = manager.readonlyTaskReport("parent", manifest.taskId, 13);
      assert.equal(clipped.text, "Final answer ");
      assert.equal(clipped.truncated, true);
      assert.equal(Buffer.from(clipped.text).toString("utf8").includes("�"), false);
      assert.throws(() => manager.readonlyTaskList("foreign"), Error);
    } finally {
      await manager.shutdown(false);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "direct human turn clears old outcome; aborted assistant cancels chain instead of launching " +
    "successor",
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "pi-observe-"));
    const lockDirectory = join(root, "workers", "a".repeat(24));
    await mkdir(lockDirectory, { recursive: true, mode: 0o700 });
    t.after(await liveScope("c".repeat(32), lockDirectory));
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
      taskId: "task",
      runtimeId: "runtime",
      groupId: `subagent-job-${"a".repeat(24)}`,
      childId: `subagent-child-${"b".repeat(24)}`,
      attempt: 1,
      workerEpoch: "c".repeat(32),
      controlToken: "d".repeat(64),
      controlSocket: join(directory, "control.sock"),
      sessionFile: join(directory, "session.jsonl"),
      launchMode: "none",
      placement: {
        socketPath: "/tmp/tmux",
        serverEpoch: "1:2",
        sessionId: "$1",
        windowId: "@1",
        paneId: "%1",
        ownershipNonce: "e".repeat(64),
      },
    };
    store.writeManifest(manifest);
    let activeJobs = 0;
    const server = new TuiWorkerServer(store, {
      isIdle: () => true,
      activeJobs: async () => activeJobs,
      send() {},
      abort() {},
      shutdown() {
        (server as any).server.close();
        void stopWorkerScope(manifest);
      },
    });
    const child = {
      childId: manifest.childId,
      taskId: manifest.taskId,
      directory,
      spec: { cwd: root, task: "first" },
      state: "running",
      started: true,
      notifiedSequence: 0,
    };
    const next = {
      childId: `subagent-child-${"f".repeat(24)}`,
      taskId: "next",
      directory: join(root, "workers", "f".repeat(24)),
      spec: { cwd: root, task: "next" },
      state: "pending",
      launch: { rec: "failed", started: false, noEffect: false },
      started: false,
      notifiedSequence: 0,
    };
    const group = {
      id: manifest.groupId,
      owner: "parent",
      background: true,
      mode: "chain",
      launchMode: "none",
      caller: manifest.placement,
      children: [child, next],
    };
    new TuiWorkerStore(next.directory, true);
    const notifications: any[] = [];
    manager.notify = (update: any) => {
      notifications.push(update);
      return true;
    };
    let launches = 0;
    manager.tmux.resolveCaller = async () => manifest.placement;
    manager.tmux.launch = async () => {
      launches++;
      throw new Error("Must not advance");
    };
    manager.groups.set(group.id, group);
    manager.owner = group.owner;
    try {
      const groupFile = join(root, "groups", `${group.id}.json`);
      let durableWrites = 0;
      manager.persistenceWriter = (file: string, value: unknown) => {
        durableWrites++;
        atomicPrivateJson(file, value);
      };
      await manager.refresh("parent");
      assert.equal(durableWrites, 1, "first observation must persist the group");
      await manager.refresh("parent");
      assert.equal(durableWrites, 1, "unchanged refresh rewrote durable state");
      const restored = new TuiNativeManager(
        root,
        () => "native",
        () => true,
        16,
      ) as any;
      restored.persistenceWriter = (file: string, value: unknown) => {
        durableWrites++;
        atomicPrivateJson(file, value);
      };
      await restored.refresh("parent");
      assert.equal(durableWrites, 1, "unchanged reload rewrote durable state");
      await restored.shutdown(false);
      child.report = "transition";
      await manager.refresh("parent");
      assert.equal(durableWrites, 2, "changed transition was not persisted");
      await server.start();
      server.running(true);
      await server.outcome({
        version: 1,
        state: "delivered",
        summary: "Done",
        acceptance: [{ criterion: "fix", status: "passed", evidence: "test" }],
        artifacts: [],
        remaining: [],
      });
      await manager.refresh("parent");
      assert.equal(
        notifications.filter((u) => u.completion).length,
        0,
        "outcome woke parent before settlement",
      );
      server.settled({ assistant: { stopReason: "stop" } });
      activeJobs = 1;
      await manager.observe(group, child);
      assert.equal((child as any).lastOutcome.state, "delivered");
      assert.equal(child.state, "waiting", "owned live job keeps settled worker waiting");
      activeJobs = 0;
      await manager.observe(group, child);
      assert.equal(child.state, "completed", "worker completes after its owned job settles");
      server.running(true);
      await manager.observe(group, child);
      assert.equal((child as any).lastOutcome, undefined);
      assert.equal((child as any).report, undefined);
      server.settled({ assistant: { stopReason: "aborted" } });
      await manager.refresh("parent");
      assert.equal(child.state, "cancelled");
      assert.equal(next.state, "skipped");
      await manager.refresh("parent");
      assert.equal(next.state, "skipped");
      assert.equal(launches, 0);
      assert.equal(
        notifications.filter((u) => u.completion && u.child_id === child.childId).length,
        1,
        "replayed old settlement or missed cancellation",
      );
      const completion = notifications.find((u) => u.completion && u.child_id === child.childId);
      assert.equal(completion.state, "cancelled");
      assert.equal(completion.job_id, group.id);
      await manager.refresh("parent");
      assert.equal(
        notifications.filter((u) => u.completion && u.child_id === child.childId).length,
        1,
        "duplicate terminal snapshot wake",
      );
      assert.equal(manager.publicGroup(group).status, "cancelled");
    } finally {
      await server.close();
      await manager.shutdown(false);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "native idle request notifies parent, appears in status, and resolves only matching " + "request",
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "pi-idle-notify-"));
    t.after(async () => stopWorkerScope({ workerEpoch: "d".repeat(32) }));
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
      taskId: `subagent-task-${"a".repeat(24)}`,
      runtimeId: "runtime",
      groupId: `subagent-job-${"b".repeat(24)}`,
      childId: `subagent-child-${"c".repeat(24)}`,
      attempt: 1,
      workerEpoch: "d".repeat(32),
      controlToken: "e".repeat(64),
      controlSocket: join(directory, "control.sock"),
      sessionFile: join(directory, "session.jsonl"),
      launchMode: "none",
      placement: {
        socketPath: "/tmp/tmux",
        serverEpoch: "1:2",
        sessionId: "$1",
        windowId: "@1",
        paneId: "%1",
        ownershipNonce: "f".repeat(64),
      },
    };
    store.writeManifest(manifest);
    await liveScope(manifest.workerEpoch, directory);
    const worker = new TuiWorkerServer(store, {
      isIdle: () => true,
      send() {},
      abort() {},
      shutdown() {},
    });
    const child: any = {
      childId: manifest.childId,
      taskId: manifest.taskId,
      attempt: 1,
      directory,
      spec: { cwd: root, task: "idle warning" },
      state: "running",
      started: true,
      notifiedSequence: 0,
    };
    const group: any = {
      id: manifest.groupId,
      owner: "parent",
      background: true,
      mode: "single",
      launchMode: "none",
      caller: manifest.placement,
      children: [child],
    };
    const notifications: any[] = [];
    manager.owner = "parent";
    manager.notify = (update: any) => (notifications.push(update), true);
    manager.groups.set(group.id, group);
    try {
      await worker.start();
      const names = new TaskNameStore(directory, manifest);
      await names.claim("Original Review");
      await names.rename("Renamed Review", 1, "pi");
      worker.notification({
        message: "Coordinator checklist changed.",
        requires_guidance: false,
        wake_parent: true,
      });
      const pending = worker.requestIdleDecision({
        model: "provider/model",
        idleMinutes: 31,
        contextPercent: 86,
      });
      void pending.catch(() => undefined);
      await manager.observe(group, child, true);
      assert.equal(
        notifications.length,
        0,
        "ancestor observation cannot route the parent's decision",
      );
      await manager.observe(group, child);
      await manager.observe(group, child);
      const guidance = notifications.filter((item) => item.requires_guidance === true);
      assert.equal(guidance.length, 1);
      const progress = notifications.filter((item) => item.wake_parent === true);
      assert.equal(progress.length, 1);
      assert.equal(progress[0].requires_guidance, false);
      assert.equal(progress[0].displayName, "Renamed Review");
      assert.equal(guidance[0].wake_parent, undefined);
      assert.equal(guidance[0].displayName, "Renamed Review");
      assert.equal(manager.publicGroup(group).children[0].displayName, "Renamed Review");
      assert.equal(manager.publicGroup(group).children[0].idle_decision.model, "provider/model");
      assert.equal(
        manager.publicGroup(group).children[0].idle_decision.workerEpoch,
        manifest.workerEpoch,
      );
      const result = await manager.operation(
        {
          operation: "idle_decision",
          child_id: child.childId,
          request_id: (worker as any).idleDecisions.keys().next().value,
          worker_epoch: manifest.workerEpoch,
          choice: "ignore",
        },
        "parent",
      );
      assert.equal(result.details.operation, "idle_decision");
      assert.equal(await pending, "ignore");
      assert.equal(manager.publicGroup(group).children[0].idle_decision, undefined);
      await assert.rejects(
        manager.operation(
          {
            operation: "idle_decision",
            child_id: child.childId,
            request_id: "idle:" + "0".repeat(32),
            choice: "cancel",
          },
          "parent",
        ),
        Error,
      );
    } finally {
      await worker.close();
      await manager.shutdown(false);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "selected result observes fresh worker status without global refresh and respects " + "abort",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-result-fast-"));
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
      taskId: "task",
      runtimeId: "runtime",
      groupId: `subagent-job-${"a".repeat(24)}`,
      childId: `subagent-child-${"b".repeat(24)}`,
      attempt: 1,
      workerEpoch: "c".repeat(32),
      controlToken: "d".repeat(64),
      controlSocket: join(directory, "control.sock"),
      sessionFile: join(directory, "session.jsonl"),
      launchMode: "none",
      placement: {
        socketPath: "/tmp/tmux",
        serverEpoch: "1:2",
        sessionId: "$1",
        windowId: "@1",
        paneId: "%1",
        ownershipNonce: "e".repeat(64),
      },
    };
    store.writeManifest(manifest);
    const oldReport = store.report(1, {
      assistant: { stopReason: "stop", content: [{ type: "text", text: "old answer" }] },
    });
    const child: any = {
      childId: manifest.childId,
      taskId: manifest.taskId,
      directory,
      report: oldReport,
      state: "completed",
      spec: { cwd: root, task: "work" },
      started: true,
      notifiedSequence: 0,
      operatorCapability: "f".repeat(64),
    };
    const group: any = {
      id: manifest.groupId,
      owner: "parent",
      background: true,
      mode: "parallel",
      launchMode: "none",
      caller: manifest.placement,
      children: [child],
    };
    manager.owner = "parent";
    manager.groups.set(group.id, group);
    // Worker protocol server provides real bounded status RPCs.
    let activeJobs = 0;
    const worker = new TuiWorkerServer(store, {
      isIdle: () => true,
      activeJobs: async () => activeJobs,
      send() {},
      abort() {},
      shutdown() {},
    });
    try {
      await worker.start();
      worker.running(true);
      // Default job_id child, numeric child selector, and explicit child_id all bypass a stuck
      // global refresh.
      manager.refreshFlight = new Promise(() => {});
      let result = await manager.operation({ operation: "result", job_id: group.id }, "parent");
      assert.equal(result.details.artifact, undefined);
      worker.running(false);
      worker.settled({
        error: "new failure",
        assistant: { stopReason: "error", content: [{ type: "text", text: "new answer" }] },
      });
      // The scheduler still knows only the old report; direct status must find the
      // new artifact without refreshing or mutating that shared snapshot.
      manager.refresh = async () => {
        throw new Error("result waited for global refresh");
      };
      result = await manager.operation(
        { operation: "result", job_id: group.id, child: 1 },
        "parent",
      );
      assert.match(result.content[0].text, /new answer/);
      assert.match(result.content[0].text, /new failure/);
      assert.equal(child.report, oldReport, "direct result mutated scheduler state");
      group.children.unshift({ ...child, childId: "other-child", taskId: "other-task" });
      result = await manager.operation(
        { operation: "result", job_id: group.id, child: 2 },
        "parent",
      );
      result = await manager.operation({ operation: "result", child_id: child.childId }, "parent");
      assert.match(result.content[0].text, /new answer/);
      const snapshot = (worker as any).snapshot.bind(worker);
      (worker as any).snapshot = async () => ({ ...(await snapshot()), lastReport: undefined });
      result = await manager.operation({ operation: "result", child_id: child.childId }, "parent");
      assert.equal(result.details.artifact, undefined);
      (worker as any).snapshot = snapshot;

      const pendingJobId = `job-${"f".repeat(24)}`;
      activeJobs = 1;
      worker.running(true);
      worker.awaitJobIds([pendingJobId]);
      await worker.outcome({
        version: 1,
        state: "checkpointed",
        summary: "Primary preserved summary",
        acceptance: [],
        artifacts: [],
        remaining: ["finish after job"],
        next_action: "Read the terminal job output",
      });
      worker.settled({
        activeJobs,
        assistant: { stopReason: "toolUse", content: [] },
      });
      // The finished run left a checkpoint report while its job still runs.
      result = await manager.operation({ operation: "result", child_id: child.childId }, "parent");
      assert.equal(result.details.checkpoint, true);
      assert.match(result.content[0].text, /Primary preserved summary/);

      activeJobs = 0;
      worker.consumeJobWake([{ kind: "job", id: pendingJobId }]);
      worker.running(true, true);
      worker.settled({
        assistant: {
          stopReason: "stop",
          content: [{ type: "text", text: "Late acknowledgement" }],
        },
      });
      result = await manager.operation({ operation: "result", child_id: child.childId }, "parent");
      const summaryIndex = result.content[0].text.indexOf("Primary preserved summary");
      const replyIndex = result.content[0].text.indexOf("Late acknowledgement");
      assert.ok(summaryIndex >= 0);
      assert.ok(replyIndex > summaryIndex);

      // Abort in-flight observation propagates to the worker RPC.
      manager.tmux.inspect = async () => ({ dead: false });
      const controller = new AbortController();
      const pending = manager.operation(
        { operation: "result", child_id: child.childId },
        "parent",
        controller.signal,
      );
      controller.abort();
      await assert.rejects(pending);
      await worker.close();
      result = await manager.operation({ operation: "result", child_id: child.childId }, "parent");
      assert.equal(result.details.retained, true);
      assert.match(result.content[0].text, /old answer/);
    } finally {
      manager.refreshFlight = undefined;
      await worker.close();
      await manager.shutdown(false);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("native no-report results preserve terminal failure status", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-native-no-report-result-"));
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  );
  const failedChild: any = {
    childId: `subagent-child-${"a".repeat(24)}`,
    taskId: `subagent-task-${"b".repeat(24)}`,
    directory: join(root, "workers", "c".repeat(24)),
    state: "failed",
    error: "startup failed before report",
    spec: { cwd: root, task: "failed launch" },
  };
  const pendingChild: any = {
    childId: `subagent-child-${"d".repeat(24)}`,
    taskId: `subagent-task-${"e".repeat(24)}`,
    directory: join(root, "workers", "f".repeat(24)),
    state: "pending",
    spec: { cwd: root, task: "not launched yet" },
  };
  const group: any = {
    id: `subagent-job-${"1".repeat(24)}`,
    owner: "parent",
    children: [failedChild, pendingChild],
  };
  manager.owner = "parent";
  manager.groups.set(group.id, group);
  try {
    const failed = await manager.operation(
      { operation: "result", job_id: group.id, child: 1 },
      "parent",
    );
    assert.equal(failed.details.failed, true);
    const pending = await manager.operation(
      { operation: "result", job_id: group.id, child: 2 },
      "parent",
    );
    assert.equal(pending.details.failed, false);
  } finally {
    await manager.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});

test("managed Goal prompts fence measured context with a compact receipt", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-goal-prompt-compact-"));
  const restoreGoals = goalStoreFixture(root);
  let authority = "native";
  const manager: any = new TuiNativeManager(
    root,
    () => authority as any,
    () => true,
    16,
  );
  const directory = join(root, "workers", "a".repeat(24));
  const store = new TuiWorkerStore(directory, true);
  const assignedGoal = {
    entryId: "11111111-1111-4111-8111-111111111111",
    policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
    goalTools: ["goal_complete", "goal_blocked", "goal_wait", "update_progress"],
  };
  const manifest: any = {
    protocol: 1,
    ownerSessionId: "parent",
    taskId: `subagent-task-${"9".repeat(24)}`,
    runtimeId: "runtime",
    groupId: `subagent-job-${"a".repeat(24)}`,
    childId: `subagent-child-${"b".repeat(24)}`,
    attempt: 1,
    workerEpoch: "c".repeat(32),
    controlToken: "d".repeat(64),
    controlSocket: join(directory, "control.sock"),
    sessionFile: join(directory, "session.jsonl"),
    launchMode: "none",
    assignedGoal,
    tools: assignedGoal.goalTools,
    placement: {
      socketPath: "/tmp/tmux",
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%1",
      ownershipNonce: "e".repeat(64),
    },
  };
  store.writeManifest(manifest);
  const history =
    JSON.stringify({ type: "session", id: "retained-goal" }) +
    "\n" +
    JSON.stringify({ type: "message", message: { role: "user", content: "Keep full history" } }) +
    "\n";
  await writeFile(manifest.sessionFile, history, { mode: 0o600 });
  const child: any = {
    childId: manifest.childId,
    taskId: manifest.taskId,
    attempt: 1,
    directory,
    state: "waiting",
    spec: { task: "retained Goal", cwd: root, model: "fixture/model", assignedGoal },
    started: true,
    notifiedSequence: 0,
    operatorCapability: "f".repeat(64),
  };
  const group: any = {
    id: manifest.groupId,
    owner: "parent",
    background: true,
    mode: "single",
    launchMode: "none",
    caller: manifest.placement,
    children: [child],
    version: 1,
  };
  const goal = {
    goalId: assignedGoal.entryId,
    status: "active",
    executionStopped: false,
    waiting: null,
    tokensUsed: 49_573_550,
    tokenBudget: null,
  };
  const calls: string[] = [];
  const messages: string[] = [];
  let compactMode: "success" | "failure" | "unknown" | "noop" = "success";
  let unreadableCleanup = false;
  const readState = TuiWorkerStore.prototype.readState;
  let compactStarted: (() => void) | undefined;
  let compactWait: Promise<void> | undefined;
  let onSend: (() => void) | undefined;
  const worker = new TuiWorkerServer(store, {
    isIdle: () => true,
    goalState: () => ({ entryId: assignedGoal.entryId, status: goal.status }),
    send(message) {
      messages.push(message);
      onSend?.();
    },
    abort() {},
    shutdown() {},
    async compact() {
      compactStarted?.();
      await compactWait;
      if (compactMode === "failure") throw new Error("Summary output was incomplete");
      if (compactMode === "noop") return { compaction: "not-needed", reason: "already-compacted" };
    },
  });
  const handle = worker.handle.bind(worker);
  worker.handle = async (request) => {
    calls.push(request.operation);
    const result = await handle(request);
    if (request.operation === "compact" && unreadableCleanup)
      TuiWorkerStore.prototype.readState = function () {
        TuiWorkerStore.prototype.readState = readState;
        throw new Error("Queued delivery evidence is temporarily unreadable");
      };
    return request.operation === "compact" && compactMode === "unknown" && result.ok
      ? { ...result, receipt: "accepted" as const }
      : result;
  };
  manager.owner = "parent";
  manager.groups.set(group.id, group);
  publishNativeGroupMembership(root, group);
  manager.tmux.inspect = async () => ({ dead: false });
  manager.goalRequest = async (owner: string, ref: any, entryId: string, request: any) => {
    assert.equal(owner, group.owner);
    assert.equal(ref.taskId, manifest.taskId);
    assert.equal(ref.childId, manifest.childId);
    assert.equal(ref.attempt, manifest.attempt);
    assert.equal(entryId, assignedGoal.entryId);
    assert.equal(request.operation, "observe");
    calls.push("goal-observe");
    return { ...goal };
  };
  manager.refresh = async () => manager.observe(group, child);
  const settle = (tokens = 310_048) => {
    worker.settled({
      contextTokens: tokens,
      contextWindow: 340_000,
      assistant: { stopReason: "stop", content: [{ type: "text", text: "Retained milestone" }] },
    });
  };
  const prompt = (message: string, signal?: AbortSignal) =>
    manager.operation({ operation: "prompt", child_id: child.childId, message }, "parent", signal);
  const gate = () => {
    let release!: () => void;
    const started = new Promise<void>((resolve) => (compactStarted = resolve));
    compactWait = new Promise<void>((resolve) => (release = resolve));
    return { started, release };
  };
  const sent = () => new Promise<void>((resolve) => (onSend = resolve));
  const identity = JSON.stringify({ manifest: store.readManifest(), spec: child.spec });
  try {
    await worker.start();
    settle();
    const first = gate();
    const firstSent = sent();
    const high = prompt("Measured high context");
    await first.started;
    assert.equal(child.requiresCompaction, true);
    assert.equal(messages.length, 0);
    assert.equal(calls.includes("prompt"), false);
    first.release();
    await Promise.all([high, firstSent]);
    assert.ok(calls.indexOf("compact") < calls.indexOf("prompt"));
    assert.equal(messages.length, 1);

    compactStarted = undefined;
    compactWait = undefined;
    calls.length = 0;
    settle(50_000);
    const lowSent = sent();
    await Promise.all([prompt("Low context"), lowSent]);
    assert.equal(calls.includes("compact"), false);
    assert.equal(calls.filter((call) => call === "goal-observe").length, 1);

    for (const mode of ["failure", "unknown"] as const) {
      settle();
      compactMode = mode;
      calls.length = 0;
      const count = messages.length;
      await assert.rejects(prompt(mode), Error);
      assert.equal(calls.filter((call) => call === "compact").length, 1);
      assert.equal(calls.includes("prompt"), false);
      assert.equal(messages.length, count);

      manager.holdPromptAfterStart(group, child, "prompt", `held-${mode}`, false);
      manager.holdPromptAfterStart(group, child, "prompt", `also-held-${mode}`, false);
      await assert.rejects(prompt(`replacement-${mode}`), Error);
      assert.equal(calls.filter((call) => call === "compact").length, 2);
      assert.equal(child.promptsAfterStart, undefined);
      assert.ok(child.observationError);
      const failedCalls = calls.length;
      await manager.observe(group, child);
      await manager.observe(group, child);
      assert.equal(calls.slice(failedCalls).includes("compact"), false);
      assert.equal(calls.includes("prompt"), false);
      assert.equal(messages.length, count);
    }

    // A failed compact without readable delivery evidence keeps its queue and
    // persists an admission block. Neither refresh nor Main restart retries it.
    settle();
    compactMode = "failure";
    unreadableCleanup = true;
    manager.holdPromptAfterStart(group, child, "prompt", "uncertain held delivery", false);
    await assert.rejects(prompt("blocked replacement"), Error);
    unreadableCleanup = false;
    const blockedQueue = structuredClone(child.promptsAfterStart);
    const blockedError = child.observationError;
    assert.equal(blockedQueue.length, 1);
    assert.ok(blockedError);
    calls.length = 0;
    await manager.observe(group, child);
    await manager.observe(group, child);
    await assert.rejects(prompt("still blocked"), Error);
    assert.equal(child.observationError, blockedError);
    assert.deepEqual(child.promptsAfterStart, blockedQueue);
    assert.equal(calls.includes("compact"), false);
    assert.equal(calls.includes("prompt"), false);

    const restored: any = new TuiNativeManager(
      root,
      () => "native",
      () => true,
      16,
    );
    restored.owner = "parent";
    restored.tmux.inspect = manager.tmux.inspect;
    restored.goalRequest = manager.goalRequest;
    restored.persistenceWriter = () => {};
    const retained = restored.loadRetainedGroup(group.id);
    assert.ok(retained);
    const retainedChild = retained.children[0];
    restored.refresh = async () => restored.observe(retained, retainedChild);
    try {
      calls.length = 0;
      await restored.observe(retained, retainedChild);
      await restored.observe(retained, retainedChild);
      await assert.rejects(
        restored.operation(
          { operation: "prompt", child_id: retainedChild.childId, message: "after restart" },
          "parent",
        ),
        Error,
      );
      assert.equal(calls.includes("compact"), false);
      assert.equal(calls.includes("prompt"), false);
      assert.deepEqual(retainedChild.promptsAfterStart, blockedQueue);
      assert.equal(retainedChild.observationError, blockedError);
    } finally {
      await restored.shutdown(false);
    }
    const successor = {
      ...child,
      childId: `subagent-child-${"8".repeat(24)}`,
      attempt: 2,
      promptsAfterStart: structuredClone(blockedQueue),
    };
    manager.recordObservationError(successor);
    assert.equal(successor.observationError, undefined);
    assert.deepEqual(successor.promptsAfterStart, blockedQueue);
    assert.equal(child.observationError, blockedError);

    // An explicit owner queue transition does not pass the old head's block to
    // new input. The original uncertain queue was not cleared by observation.
    manager.discardPromptsAfterStart(child);
    compactMode = "noop";
    settle();
    calls.length = 0;
    manager.holdPromptAfterStart(group, child, "prompt", "held after successful compact", false);
    const heldSent = sent();
    await manager.observe(group, child);
    await heldSent;
    assert.ok(calls.indexOf("compact") < calls.indexOf("prompt"));
    assert.equal(messages.at(-1), "held after successful compact");
    assert.equal(child.promptsAfterStart, undefined);

    compactMode = "success";
    for (const change of ["authority", "cancellation", "paused", "identity", "aborted"] as const) {
      settle();
      calls.length = 0;
      const count = messages.length;
      const controller = new AbortController();
      const pending = gate();
      const rejected = assert.rejects(prompt(change, controller.signal), Error);
      await pending.started;
      if (change === "authority") authority = "full";
      if (change === "cancellation")
        manager.observationEpochs.set(
          child.childId,
          (manager.observationEpochs.get(child.childId) ?? 0) + 1,
        );
      if (change === "paused") goal.status = "paused";
      if (change === "identity") store.writeManifest({ ...manifest, workerEpoch: "1".repeat(32) });
      if (change === "aborted") controller.abort();
      pending.release();
      await rejected;
      assert.equal(calls.includes("prompt"), false);
      assert.equal(messages.length, count);
      authority = "native";
      goal.status = "active";
      store.writeManifest(manifest);
      compactStarted = undefined;
      compactWait = undefined;
    }
    assert.equal(JSON.stringify({ manifest: store.readManifest(), spec: child.spec }), identity);
    assert.equal(await readFile(manifest.sessionFile, "utf8"), history);
    assert.equal(goal.tokensUsed, 49_573_550);
    assert.equal(goal.tokenBudget, null);
    assert.equal(child.attempt, 1);
    assert.equal(manager.groups.size, 1);
  } finally {
    TuiWorkerStore.prototype.readState = readState;
    await worker.close();
    await manager.shutdown(false);
    restoreGoals();
    await rm(root, { recursive: true, force: true });
  }
});

test("native resume compacts only measured high context or an explicit request", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-resume-compact-failure-"));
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
    taskId: "task",
    runtimeId: "runtime",
    groupId: `subagent-job-${"a".repeat(24)}`,
    childId: `subagent-child-${"b".repeat(24)}`,
    attempt: 1,
    workerEpoch: "c".repeat(32),
    controlToken: "d".repeat(64),
    controlSocket: join(directory, "control.sock"),
    sessionFile: join(directory, "session.jsonl"),
    launchMode: "none",
    placement: {
      socketPath: "/tmp/tmux",
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%1",
      ownershipNonce: "e".repeat(64),
    },
  };
  store.writeManifest(manifest);
  let failCompaction = true,
    compactions = 0,
    sends = 0;
  const worker = new TuiWorkerServer(store, {
    isIdle: () => true,
    send() {
      sends++;
    },
    abort() {},
    shutdown() {},
    async compact() {
      compactions++;
      if (failCompaction) throw new Error("Compaction provider temporarily unavailable");
    },
  });
  const child: any = {
    childId: manifest.childId,
    taskId: manifest.taskId,
    directory,
    state: "completed",
    spec: { cwd: root, task: "work" },
    started: true,
    notifiedSequence: 0,
    operatorCapability: "f".repeat(64),
  };
  const group: any = {
    id: manifest.groupId,
    owner: "parent",
    background: true,
    mode: "single",
    launchMode: "none",
    caller: manifest.placement,
    children: [child],
  };
  manager.owner = "parent";
  manager.groups.set(group.id, group);
  manager.tmux.inspect = async () => ({ dead: false });
  try {
    await worker.start();
    const settle = (tokens: number) => {
      worker.outcome({
        version: 1,
        state: "checkpointed",
        summary: "Saved milestone",
        acceptance: [],
        artifacts: [],
        remaining: ["continue"],
        next_action: "Continue",
      });
      worker.settled({
        contextTokens: tokens,
        contextWindow: 1_000_000,
        assistant: { stopReason: "stop", content: [{ type: "text", text: "Retained milestone" }] },
      });
    };
    settle(50_000);
    const originalReport = worker.state.lastReport;
    await assert.rejects(
      manager.operation(
        { operation: "resume", task_id: child.taskId, compact: true, message: "Continue" },
        "parent",
      ),
      Error,
    );
    assert.equal(compactions, 1);
    assert.equal(sends, 0, "failed compaction dispatched a continuation");
    assert.equal(worker.state.active, false);
    assert.equal(worker.state.lastReport, originalReport);
    const status = await manager.operation({ operation: "status", job_id: group.id }, "parent");
    assert.equal(
      status.details.group.children[0].status,
      "completed",
      "parent still sees idle child as running",
    );
    assert.equal(status.details.group.children[0].task_outcome.state, "checkpointed");
    await manager.operation(
      { operation: "resume", task_id: child.taskId, message: "Continue low-context milestone" },
      "parent",
    );
    assert.equal(compactions, 1, "checkpoint label forced compaction at 5% usage");
    assert.equal(sends, 1);
    settle(105_228);
    await manager.operation(
      { operation: "resume", task_id: child.taskId, compact: false },
      "parent",
    );
    assert.equal(compactions, 1, "low-context checkpoint could not opt out");
    assert.equal(sends, 2);
    settle(800_000);
    await assert.rejects(
      manager.operation({ operation: "resume", task_id: child.taskId, compact: false }, "parent"),
      Error,
    );
    failCompaction = false;
    await manager.operation(
      { operation: "resume", task_id: child.taskId, message: "Measured high-context continuation" },
      "parent",
    );
    assert.equal(compactions, 2);
    assert.equal(sends, 3);
    settle(50_000);
    await manager.operation(
      { operation: "resume", task_id: child.taskId, compact: true, message: "Explicit compaction" },
      "parent",
    );
    assert.equal(compactions, 3);
    assert.equal(sends, 4);
  } finally {
    await worker.close();
    await manager.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});

test("native resume reports an unsent prompt after the compact deadline", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-resume-slow-compact-"));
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
    taskId: "task",
    runtimeId: "runtime",
    groupId: `subagent-job-${"a".repeat(24)}`,
    childId: `subagent-child-${"b".repeat(24)}`,
    attempt: 1,
    workerEpoch: "c".repeat(32),
    controlToken: "d".repeat(64),
    controlSocket: join(directory, "control.sock"),
    sessionFile: join(directory, "session.jsonl"),
    launchMode: "none",
    placement: {
      socketPath: "/tmp/tmux",
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%1",
      ownershipNonce: "e".repeat(64),
    },
  };
  store.writeManifest(manifest);
  let compactions = 0;
  let sends = 0;
  const compactionGate = () => {
    let started!: () => void;
    let finished!: () => void;
    return {
      onStart: new Promise<void>((resolve) => (started = resolve)),
      onFinish: new Promise<void>((resolve) => (finished = resolve)),
      start: () => started(),
      finish: () => finished(),
    };
  };
  let gate = compactionGate();
  const worker = new TuiWorkerServer(store, {
    isIdle: () => true,
    send() {
      sends++;
    },
    abort() {},
    shutdown() {},
    async compact() {
      gate.start();
      await new Promise((resolve) => setTimeout(resolve, 300));
      compactions++;
      gate.finish();
    },
  });
  const child: any = {
    childId: manifest.childId,
    taskId: manifest.taskId,
    directory,
    state: "completed",
    spec: { cwd: root, task: "work" },
    started: true,
    notifiedSequence: 0,
    operatorCapability: "f".repeat(64),
  };
  const group: any = {
    id: manifest.groupId,
    owner: "parent",
    background: true,
    mode: "single",
    launchMode: "none",
    caller: manifest.placement,
    children: [child],
  };
  manager.owner = "parent";
  manager.groups.set(group.id, group);
  manager.tmux.inspect = async () => ({ dead: false });
  const originalSetTimeout = globalThis.setTimeout;
  (globalThis as any).setTimeout = (callback: unknown, delay: number, ...args: unknown[]) =>
    originalSetTimeout(callback as TimerHandler, delay === 300_000 ? 100 : delay, ...args);
  try {
    await worker.start();
    worker.outcome({
      version: 1,
      state: "checkpointed",
      summary: "Saved milestone",
      acceptance: [],
      artifacts: [],
      remaining: ["continue"],
      next_action: "Continue",
    });
    worker.settled({
      contextTokens: 50_000,
      contextWindow: 1_000_000,
      assistant: { stopReason: "stop", content: [{ type: "text", text: "Retained milestone" }] },
    });

    const resume = manager.operation(
      { operation: "resume", task_id: child.taskId, compact: true, message: "Continue" },
      "parent",
    );
    const notSent = assert.rejects(resume, (error: any) => {
      assert.equal(error.code, "RESUME_PROMPT_NOT_SENT");
      return true;
    });
    await gate.onFinish;
    await notSent;
    assert.equal(compactions, 1);
    assert.equal(sends, 0);

    gate = compactionGate();
    const controller = new AbortController();
    const abortedResume = manager.operation(
      { operation: "resume", task_id: child.taskId, compact: true, message: "Continue" },
      "parent",
      controller.signal,
    );
    const abortedNotSent = assert.rejects(abortedResume, (error: any) => {
      assert.equal(error.code, "RESUME_PROMPT_NOT_SENT");
      return true;
    });
    await gate.onStart;
    controller.abort();
    await gate.onFinish;
    await abortedNotSent;
    assert.equal(compactions, 2);
    assert.equal(sends, 0);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    await worker.close();
    await manager.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});

test("native refresh coalesces callers behind one slow scan", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-refresh-singleflight-"));
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  );
  const blocked = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let scans = 0;
  manager.groups.set("fixture", {
    owner: "parent",
    background: true,
    cancelled: true,
    children: [{ state: "running", directory: root, spec: { cwd: root } }],
  });
  manager.save = () => {};
  manager.observe = async () => {
    scans++;
    entered.resolve();
    await blocked.promise;
  };
  manager.exitFinishedWorker = async () => {};
  manager.observeDescendants = async () => [];
  manager.notifyTerminal = () => {};
  manager.goalAttemptReapsOnItsOwn = async () => false;
  manager.reapsOnItsOwn = () => false;
  try {
    const first = manager.refresh("parent"),
      second = manager.refresh("parent"),
      third = manager.refresh("parent");
    await entered.promise;
    assert.equal(scans, 1);
    blocked.resolve();
    await Promise.all([first, second, third]);
    assert.equal(scans, 1);
  } finally {
    blocked.resolve();
    await manager.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});

/** Rejects when work takes longer than ms. */
function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`No answer within ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

test("list, tasks and status answer from the last known state behind a slow worker", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-stale-read-"));
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  );
  const child: any = {
    childId: `subagent-child-${"b".repeat(24)}`,
    taskId: `subagent-task-${"c".repeat(24)}`,
    directory: join(root, "workers", "a".repeat(24)),
    state: "running",
    spec: { cwd: root, task: "work" },
    started: true,
    notifiedSequence: 0,
    operatorCapability: "f".repeat(64),
  };
  const group: any = {
    id: `subagent-job-${"a".repeat(24)}`,
    owner: "parent",
    background: true,
    mode: "single",
    launchMode: "none",
    children: [child],
  };
  manager.owner = "parent";
  manager.groups.set(group.id, group);
  // A slow worker holds the shared refresh and the observation of descendant workers.
  manager.refreshFlight = new Promise(() => {});
  const descendants = Promise.withResolvers<any[]>();
  manager.observeDescendants = () => descendants.promise;
  try {
    for (const params of [
      { operation: "list" },
      { operation: "tasks" },
      { operation: "status", job_id: group.id },
    ]) {
      const result = await within(manager.operation(params, "parent"), 2000);
      assert.equal(result.details.group?.job_id ?? result.details.groups[0].job_id, group.id);
      assert.equal(result.details.stale_view, true);
    }
  } finally {
    manager.refreshFlight = undefined;
    descendants.resolve([]);
    await manager.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});

test("a launch commits while other workers' refresh holds the shared queue", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-launch-queue-"));
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  );
  const priorLauncher = process.env.PI_TUI_WORKER_LAUNCHER;
  const priorMode = process.env.PI_TUI_WORKER_LAUNCH_MODE;
  process.env.PI_TUI_WORKER_LAUNCHER = "/nix/store/test/bin/pi";
  process.env.PI_TUI_WORKER_LAUNCH_MODE = "none";
  manager.refresh = async () => {}; // Never launch real workers.
  manager.activate("owner");
  manager.tmux.resolveCaller = async () => ({
    socketPath: "/unused",
    serverEpoch: "1:2",
    sessionId: "$1",
    windowId: "@1",
    paneId: "%1",
  });
  // A slow refresh of other workers holds the shared serial queue.
  const held = Promise.withResolvers<void>();
  manager.queue = held.promise;
  try {
    const result = await within(
      manager.launch({ background: true, task: "Independent work" }, "owner", root),
      2000,
    );
    assert.ok(manager.groups.get(result.details.job_id));
  } finally {
    held.resolve();
    if (priorLauncher === undefined) delete process.env.PI_TUI_WORKER_LAUNCHER;
    else process.env.PI_TUI_WORKER_LAUNCHER = priorLauncher;
    if (priorMode === undefined) delete process.env.PI_TUI_WORKER_LAUNCH_MODE;
    else process.env.PI_TUI_WORKER_LAUNCH_MODE = priorMode;
    await manager.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});

test("managed Goal completion cancel preserves delivery and refuses job exit wakes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-completed-goal-cancel-"));
  const directory = join(root, "workers", "a".repeat(24));
  const store = new TuiWorkerStore(directory, true);
  const assignedGoal = {
    entryId: "11111111-1111-1111-1111-111111111111",
    policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
    goalTools: ["goal_complete", "goal_blocked", "goal_wait", "update_progress"],
  };
  const manifest: any = {
    protocol: 1,
    ownerSessionId: "parent",
    taskId: "task",
    runtimeId: "runtime",
    groupId: `subagent-job-${"a".repeat(24)}`,
    childId: `subagent-child-${"b".repeat(24)}`,
    attempt: 1,
    workerEpoch: "c".repeat(32),
    controlToken: "d".repeat(64),
    controlSocket: join(directory, "control.sock"),
    sessionFile: join(directory, "session.jsonl"),
    launchMode: "none",
    assignedGoal,
    tools: assignedGoal.goalTools,
    placement: {
      socketPath: "/tmp/tmux",
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%1",
      ownershipNonce: "e".repeat(64),
    },
  };
  store.writeManifest(manifest);
  t.after(await liveScope(manifest.workerEpoch, directory));
  const worker = new TuiWorkerServer(store, {
    isIdle: () => true,
    goalState: () => ({ entryId: assignedGoal.entryId, status: "complete" }),
    send() {},
    abort() {},
    shutdown() {},
  });
  const child: any = {
    childId: manifest.childId,
    taskId: manifest.taskId,
    directory,
    spec: { cwd: root, task: "complete the Goal", assignedGoal },
    state: "running",
    started: true,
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
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  );
  manager.groups.set(group.id, group);
  try {
    await worker.start();
    worker.running(true);
    await worker.outcome({
      version: 1,
      state: "delivered",
      summary: "Completed the Goal",
      acceptance: [{ criterion: "complete the Goal", status: "passed", evidence: "done" }],
      artifacts: [],
      remaining: [],
    });
    worker.settled({ assistant: { stopReason: "toolUse", content: [] } });
    const stopped = await callTuiWorker(manifest, { operation: "cancel" });
    assert.equal(stopped.ok, true);
    await manager.observe(group, child);
    assert.equal(child.state, "completed");
    assert.equal(child.lastOutcome.state, "delivered");
    assert.equal(worker.running(true, true), false);
    await manager.observe(group, child);
    assert.equal(child.state, "completed");
  } finally {
    await worker.close();
    await manager.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});

test("temporary prompt admission does not fail tool-only native reports", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-failed-report-"));
  const lockDirectory = join(root, "workers", "a".repeat(24));
  await mkdir(lockDirectory, { recursive: true, mode: 0o700 });
  t.after(await liveScope("c".repeat(32), lockDirectory));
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
    taskId: "task",
    runtimeId: "runtime",
    groupId: `subagent-job-${"a".repeat(24)}`,
    childId: `subagent-child-${"b".repeat(24)}`,
    attempt: 1,
    workerEpoch: "c".repeat(32),
    controlToken: "d".repeat(64),
    controlSocket: join(directory, "control.sock"),
    sessionFile: join(directory, "session.jsonl"),
    launchMode: "none",
    placement: {
      socketPath: "/tmp/tmux",
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%1",
      ownershipNonce: "e".repeat(64),
    },
  };
  store.writeManifest(manifest);
  let available = false;
  const server = new TuiWorkerServer(store, {
    isIdle: () => true,
    canRun: () => available,
    send() {},
    abort() {},
    shutdown() {
      (server as any).server.close();
      void stopWorkerScope(manifest);
    },
  });
  const child: any = {
    childId: manifest.childId,
    taskId: manifest.taskId,
    directory,
    spec: { cwd: root, task: "work" },
    state: "running",
    started: true,
    notifiedSequence: 0,
  };
  const group: any = {
    id: manifest.groupId,
    owner: "parent",
    background: true,
    mode: "single",
    launchMode: "none",
    caller: manifest.placement,
    children: [child],
  };
  manager.groups.set(group.id, group);
  manager.owner = group.owner;
  const assistant = {
    role: "assistant",
    stopReason: "toolUse",
    content: [
      {
        type: "toolCall",
        name: "subagent",
        arguments: { operation: "yield", job_id: `subagent-job-${"f".repeat(24)}` },
      },
    ],
  };
  try {
    await server.start();
    server.running(true);
    server.settled({ assistant });
    await manager.observe(group, child);
    assert.notEqual(child.state, "failed", "temporary prompt admission is not a terminal failure");
    assert.equal(child.error, undefined);

    server.running(true);
    server.settled({ assistant, error: "Worker command authority unavailable at settlement" });
    await manager.observe(group, child);
    assert.equal(child.state, "failed");
    assert.equal(manager.publicGroup(group).status, "failed");
    const result = await manager.operation({ operation: "result", job_id: group.id }, "parent");

    // A recovered live authority must not erase a retained execution failure.
    available = true;
    await manager.observe(group, child);
    assert.equal(child.state, "failed");
    const notifications: any[] = [];
    manager.notify = (update: any) => {
      notifications.push(update);
      return true;
    };
    // A yielded tool-only turn while descendants run is idle, not completion.
    server.running(true);
    server.settled({ assistant });
    await manager.refresh("parent");
    assert.equal(child.state, "waiting");
    assert.equal(child.error, undefined);
    assert.equal(notifications.filter((u) => u.completion).length, 0);
    assert.equal(manager.publicGroup(group).status, "waiting");
    const idleResult = await manager.operation({ operation: "result", job_id: group.id }, "parent");
    assert.equal(idleResult.details.terminal_id, undefined);
    const snapshot = (server as any).snapshot.bind(server);
    (server as any).snapshot = async () => ({ ...(await snapshot()), workerEpoch: "f".repeat(32) });
    await manager.observe(group, child);
    assert.equal(notifications.filter((u) => u.completion).length, 0);
    (server as any).snapshot = snapshot;
    await manager.refresh("parent");
    const restored: any = new TuiNativeManager(
      root,
      () => "native",
      () => true,
      16,
    );
    restored.notify = manager.notify;
    await restored.refresh("parent");
    assert.equal(
      notifications.filter((u) => u.completion).length,
      0,
      "reload promoted idle toolUse to completion",
    );
    await restored.shutdown(false);
    // A later human followup clears old evidence; a tool-only delivered outcome
    // settles legitimately and has a useful report without assistant prose.
    server.running(true);
    await server.outcome({
      version: 1,
      state: "delivered",
      summary: "Validated the fix.",
      acceptance: [{ criterion: "fix", status: "passed", evidence: "test" }],
      artifacts: [],
      remaining: [],
    });
    server.settled({ assistant });
    await manager.refresh("parent");
    assert.equal(child.state, "completed");
    assert.equal(notifications.filter((u) => u.completion).length, 1);
    manager.owner = "parent";
    await manager.refresh("parent");
    const reloaded: any = new TuiNativeManager(
      root,
      () => "native",
      () => true,
      16,
    );
    reloaded.notify = manager.notify;
    await reloaded.refresh("parent");
    assert.equal(
      notifications.filter((u) => u.completion).length,
      1,
      "terminal receipt duplicated across reload",
    );
    await reloaded.shutdown(false);
  } finally {
    await server.close();
    await manager.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "worker observation failure preserves the original launch failure and exposes its own " +
    "diagnostic",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-observe-launch-failure-"));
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
      taskId: "task",
      runtimeId: "runtime",
      groupId: `subagent-job-${"a".repeat(24)}`,
      childId: `subagent-child-${"b".repeat(24)}`,
      attempt: 1,
      workerEpoch: "c".repeat(32),
      controlToken: "d".repeat(64),
      controlSocket: join(directory, "control.sock"),
      sessionFile: join(directory, "session.jsonl"),
      launchMode: "none",
      placement: {
        socketPath: "/tmp/tmux",
        serverEpoch: "1:2",
        sessionId: "$1",
        windowId: "@1",
        paneId: "%1",
        ownershipNonce: "e".repeat(64),
      },
    };
    store.writeManifest(manifest);
    const launchFailure = "Worker startup timeout: pane did not become ready";
    const child: any = {
      childId: manifest.childId,
      taskId: manifest.taskId,
      directory,
      spec: { cwd: root, task: "work" },
      state: "failed",
      error: launchFailure,
      started: false,
      notifiedSequence: 0,
    };
    const group: any = {
      id: manifest.groupId,
      owner: "parent",
      background: true,
      mode: "single",
      launchMode: "none",
      caller: manifest.placement,
      children: [child],
    };
    manager.groups.set(group.id, group);
    try {
      await manager.observe(group, child);
      const status = manager.publicGroup(group).children[0];
      assert.equal(
        child.state,
        "failed",
        "observer failure must not change the worker lifecycle state",
      );
      assert.equal(
        child.error,
        launchFailure,
        "observer failure must not replace the causal startup failure",
      );
    } finally {
      await manager.shutdown(false);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("a stopped unrecorded attempt does not supersede the Goal's recorded attempt", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-goal-orphan-attempt-"));
  const owner = "orphan-parent";
  const taskId = `subagent-task-${"a".repeat(24)}`;
  const recordedGroupId = `subagent-job-${"b".repeat(24)}`;
  const orphanGroupId = `subagent-job-${"c".repeat(24)}`;
  const child = (attempt: number, state: string, reaped: boolean): any => ({
    childId: `subagent-child-${String(attempt).repeat(24)}`,
    taskId,
    attempt,
    directory: join(root, "workers", String(attempt).repeat(24)),
    activityCwd: root,
    spec: { task: "goal coordinator", cwd: root },
    state,
    operatorCapability: "3".repeat(64),
    started: true,
    reaped,
    notifiedSequence: 0,
  });
  const group = (id: string, member: any) => ({
    version: 1,
    id,
    owner,
    createdAt: new Date().toISOString(),
    mode: "single",
    background: true,
    cancelled: true,
    children: [member],
    parentOwnerToken: `${process.pid}:1`,
    operatorEnabled: true,
    launcher: "/nix/store/fixture/bin/pi",
    launchMode: "none",
  });
  const recorded = group(recordedGroupId, child(1, "cancelled", false));
  const orphan = group(orphanGroupId, child(2, "lost", true));
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  );
  try {
    for (const g of [recorded, orphan]) {
      manager.groups.set(g.id, g);
      publishNativeGroupMembership(root, g);
    }
    const recordedChild = recorded.children[0];
    assert.equal(manager.isCurrentTaskAttempt(owner, recorded, recordedChild, true), true);
    assert.equal(manager.isCurrentTaskAttempt(owner, recorded, recordedChild), false);
    assert.equal(manager.nextTaskAttempt(owner, recordedChild), 3);
    orphan.children[0].reaped = false;
    orphan.children[0].state = "cancelled";
    assert.equal(manager.isCurrentTaskAttempt(owner, recorded, recordedChild, true), true);
    orphan.children[0].state = "running";
    assert.equal(manager.isCurrentTaskAttempt(owner, recorded, recordedChild, true), false);
  } finally {
    await manager.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});

test("a worker that settled before it ended counts as completed, not lost", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-settled-dead-"));
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => false,
    16,
  );
  const worker = (name: string, active: boolean) => ({
    childId: `subagent-child-${name.repeat(24)}`,
    taskId: `subagent-task-${name.repeat(24)}`,
    attempt: 1,
    directory: join(root, `worker-${name}`),
    state: "running",
    reaped: false,
    spec: { cwd: root, task: "fixture", acceptance: [] },
    active,
  });
  const settled: any = worker("a", false);
  const midTurn: any = worker("b", true);
  const group: any = { id: `subagent-job-${"c".repeat(24)}`, owner: "parent" };
  group.children = [settled, midTurn];
  for (const child of group.children) {
    await mkdir(child.directory, { recursive: true, mode: 0o700 });
    atomicPrivateJson(join(child.directory, "state.json"), {
      version: 1,
      sequence: 3,
      active: child.active,
      sealed: false,
      phase: child.active ? "running" : "settled",
      receipts: {},
      events: [],
      lastReport: { file: "report-2.json" },
    });
    delete child.active;
  }
  manager.manifest = (child: any) => ({
    sessionFile: join(child.directory, "session.jsonl"),
    controlSocket: join(child.directory, "control.sock"),
    workerEpoch: "e".repeat(32),
    placement: { paneId: "%1" },
  });
  manager.tmux.inspect = async () => ({ dead: true, gone: true });
  manager.retainedArtifact = () => ({ assistant: { stopReason: "stop" } });
  try {
    for (const child of group.children) await manager.observe(group, child);
    assert.equal(settled.state, "completed");
    assert.equal(settled.error, undefined);
    assert.equal(midTurn.state, "lost");
    // A coordinator's goal decides whether it is done, so a stopped one stays lost.
    const coordinator: any = worker("d", false);
    coordinator.spec = { ...coordinator.spec, assignedGoal: { entryId: "goal-entry" } };
    await mkdir(coordinator.directory, { recursive: true, mode: 0o700 });
    atomicPrivateJson(join(coordinator.directory, "state.json"), {
      version: 1,
      sequence: 3,
      active: false,
      sealed: false,
      phase: "settled",
      receipts: {},
      events: [],
      lastReport: { file: "report-2.json" },
    });
    delete coordinator.active;
    group.children.push(coordinator);
    await manager.observe(group, coordinator);
    assert.equal(coordinator.state, "lost");
  } finally {
    await manager.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});

test("an unresponsive worker whose run ended in an error wakes the parent as failed", async () => {
  // #895: the worker saved its settled error report, but its control socket never answered.
  const root = await mkdtemp(join(tmpdir(), "pi-error-settled-"));
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => false,
    16,
  );
  const updates: any[] = [];
  manager.notify = (update: any) => {
    updates.push(update);
    return true;
  };
  const child: any = {
    childId: `subagent-child-${"a".repeat(24)}`,
    taskId: `subagent-task-${"a".repeat(24)}`,
    attempt: 1,
    directory: join(root, "worker"),
    state: "running",
    reaped: false,
    spec: { cwd: root, task: "fixture", acceptance: [] },
  };
  const group: any = {
    id: `subagent-job-${"b".repeat(24)}`,
    owner: "parent",
    background: true,
    children: [child],
  };
  await mkdir(child.directory, { recursive: true, mode: 0o700 });
  const reportPath = join(child.directory, `report-3-${"c".repeat(16)}.json`);
  atomicPrivateJson(join(child.directory, "state.json"), {
    version: 1,
    sequence: 3,
    active: false,
    sealed: false,
    phase: "settled",
    receipts: {},
    events: [],
    lastReport: reportPath,
  });
  manager.manifest = () => ({
    sessionFile: join(child.directory, "session.jsonl"),
    controlSocket: join(child.directory, "control.sock"),
    workerEpoch: "e".repeat(32),
    placement: { paneId: "%1" },
  });
  // Pi is still alive and idle, so this is not a dead-worker observation.
  manager.tmux.inspect = async () => ({ dead: false, gone: false });
  const providerError = "Codex error: Request blocked.";
  manager.retainedArtifact = () => ({
    assistant: { role: "assistant", stopReason: "error", errorMessage: providerError, content: [] },
  });
  try {
    await manager.observe(group, child);
    assert.equal(child.state, "failed");
    assert.ok(child.error?.includes(providerError));
    manager.notifyTerminal(group, child);
    assert.equal(updates.length, 1);
    assert.equal(updates[0].completion, true);
    assert.equal(updates[0].state, "failed");
    assert.ok(updates[0].message?.includes(providerError));
  } finally {
    await manager.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});

test("notify_parent guidance survives active Goal and worker snapshots (#1143)", async (t) => {
  for (const backend of ["native", "pi-auto", undefined])
    await t.test(backend ?? "ordinary worker", async () => {
      const f = await stopFixture(1);
      if (f.manager.timer) clearInterval(f.manager.timer);
      await f.manager.refreshFlight;
      const child = f.group.children[0];
      child.notifiedSequence = 0;
      const parent = await parentWakes(f.manager, f.owner);
      const store = new TuiWorkerStore(child.directory);
      if (backend) {
        const assignedGoal = {
          backend,
          ...(backend === "pi-auto"
            ? {
                piAutoWorkerBin: "/nix/store/fixture/bin/pi-auto-worker",
                repos: [f.root],
              }
            : {}),
          entryId: "11111111-1111-4111-8111-111111111111",
          policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
          goalTools: ["goal_complete", "goal_blocked", "goal_wait", "update_progress"],
        };
        store.writeManifest({
          ...store.readManifest(),
          assignedGoal,
          tools: assignedGoal.goalTools,
        } as any);
        child.spec.assignedGoal = assignedGoal;
        (f.worker as any).adapter.goalState = () => ({
          entryId: assignedGoal.entryId,
          status: "active",
        });
      }
      try {
        f.worker.running();
        const message = "The PR is ready. May I merge it?";
        const id = f.worker.notification({
          message,
          requires_guidance: true,
          wake_parent: true,
        });
        // notify_parent does not pause the worker. Its next tool advances the snapshot.
        f.worker.conversationTool("end", {
          toolCallId: "next-tool",
          name: "update_progress",
          result: { steps: [] },
        });
        await f.manager.observe(f.group, child);
        assert.equal(child.observationError, undefined);
        assert.equal(child.state, "running");
        const receipts = parent.entries.filter((entry: any) => entry.data?.update?.id === id);
        assert.equal(receipts.length, 1);
        assert.equal(receipts[0].data.state, "queued");
        await parent.flush();
        assert.equal(parent.updates.length, 1);
        assert.equal(parent.updates[0].id, id);
        assert.equal(parent.updates[0].message, message);
        assert.equal(parent.updates[0].owner_steps !== undefined, backend === "pi-auto");
        assert.equal(parent.updates[0].requires_guidance, true);
        assert.equal(parent.updates[0].wake_parent, true);
        assert.equal(parent.updates[0].guidance, undefined);
        assert.equal(parent.messages[0].options.triggerTurn, true);
        await f.manager.observe(f.group, child);
        await parent.flush();
        assert.equal(parent.updates.length, 1);
      } finally {
        await parent.shutdown();
        await f.manager.shutdown(false);
        await f.worker.close();
        await rm(f.root, { recursive: true, force: true });
      }
    });
});

test("a Pi Auto coordinator's wait notice tells Main how to land its Goal", async (t) => {
  for (const backend of ["native", "pi-auto"] as const)
    await t.test(backend, async () => {
      const f = await stopFixture(1);
      if (f.manager.timer) clearInterval(f.manager.timer);
      await f.manager.refreshFlight;
      const child = f.group.children[0];
      child.notifiedSequence = 0;
      const parent = await parentWakes(f.manager, f.owner);
      const store = new TuiWorkerStore(child.directory);
      const assignedGoal = {
        backend,
        ...(backend === "pi-auto"
          ? { piAutoWorkerBin: "/nix/store/fixture/bin/pi-auto-worker", repos: [f.root] }
          : {}),
        entryId: "22222222-2222-4222-8222-222222222222",
        policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
        goalTools: ["goal_complete", "goal_blocked", "goal_wait", "update_progress"],
      };
      store.writeManifest({
        ...store.readManifest(),
        assignedGoal,
        tools: assignedGoal.goalTools,
      } as any);
      child.spec.assignedGoal = assignedGoal;
      (f.worker as any).adapter.goalState = () => ({
        entryId: assignedGoal.entryId,
        status: "active",
      });
      try {
        f.worker.running();
        // goal_wait with notify_parent wakes the parent without a guidance request.
        // A checklist change that wakes the parent is no ask: Pi must not land yet.
        f.worker.notification({
          message: "Coordinator checklist changed: Publish (blocked)",
          requires_guidance: false,
          wake_parent: true,
        });
        f.worker.conversationTool("end", {
          toolCallId: "checklist-tool",
          name: "update_progress",
          result: { steps: [] },
        });
        await f.manager.observe(f.group, child);
        await parent.flush();
        assert.equal(parent.updates.length, 1);
        assert.equal(parent.updates[0].owner_steps, undefined);
        const message = "Coordinator is waiting for you. Please publish the branch.";
        f.worker.notification({ message, requires_guidance: false, wake_parent: true, ask: true });
        f.worker.conversationTool("end", {
          toolCallId: "next-tool",
          name: "update_progress",
          result: { steps: [] },
        });
        await f.manager.observe(f.group, child);
        await parent.flush();
        assert.equal(parent.updates.length, 2);
        // The steps are Pi's own field, so the worker's text stays as it wrote it.
        assert.equal(parent.updates[1].message, message);
        assert.equal(
          parent.updates[1].owner_steps?.includes(assignedGoal.entryId) === true,
          backend === "pi-auto",
        );
      } finally {
        await parent.shutdown();
        await f.manager.shutdown(false);
        await f.worker.close();
        await rm(f.root, { recursive: true, force: true });
      }
    });
});

test("a coordinator wait notice survives later activity and routine notes (#1360)", async () => {
  const f = await stopFixture(1);
  if (f.manager.timer) clearInterval(f.manager.timer);
  await f.manager.refreshFlight;
  const child = f.group.children[0];
  child.notifiedSequence = 0;
  const parent = await parentWakes(f.manager, f.owner);
  try {
    f.worker.running();
    // The sequence from the evidence. A merge request note, a report change, the wake,
    // and later routine notes while the coordinator keeps working.
    f.worker.notification({ message: "Merge request.", requires_guidance: false });
    f.worker.notification({ message: "Coordinator report changed.", requires_guidance: false });
    const wake = f.worker.notification({
      message: "Coordinator is waiting for you. Please merge the PRs.",
      requires_guidance: false,
      wake_parent: true,
    });
    f.worker.conversationTool("end", {
      toolCallId: "next-tool",
      name: "update_progress",
      result: { steps: [] },
    });
    f.worker.notification({ message: "Coordinator checklist changed.", requires_guidance: false });
    f.worker.notification({ message: "Coordinator is waiting.", requires_guidance: false });
    await f.manager.observe(f.group, child);
    assert.equal(child.observationError, undefined);
    const receipts = parent.entries.filter((entry: any) => entry.data?.update?.id === wake);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].data.state, "queued");
    await parent.flush();
    assert.deepEqual(
      parent.updates.map((update: any) => update.id),
      [wake],
    );
    assert.equal(parent.updates[0].wake_parent, true);
    assert.equal(parent.messages[0].options.triggerTurn, true);
  } finally {
    await parent.shutdown();
    await f.manager.shutdown(false);
    await f.worker.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a resumable Goal worker reports its provider error instead of idle prose", async () => {
  const f = await stopFixture(1);
  const child = f.group.children[0];
  const parent = await parentWakes(f.manager, f.owner);
  const store = new TuiWorkerStore(child.directory);
  const assignedGoal = {
    entryId: "11111111-1111-4111-8111-111111111111",
    policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
    goalTools: ["goal_complete", "goal_blocked", "goal_wait", "update_progress"],
  };
  const manifest = { ...store.readManifest(), assignedGoal, tools: assignedGoal.goalTools };
  store.writeManifest(manifest as any);
  child.spec.assignedGoal = assignedGoal;
  (f.worker as any).adapter.goalState = () => ({
    entryId: assignedGoal.entryId,
    status: "active",
  });
  const providerError = "Codex error: Request blocked";
  try {
    f.worker.running();
    f.worker.settled({
      assistant: {
        role: "assistant",
        stopReason: "error",
        errorMessage: providerError,
        content: [],
      },
    });
    await f.manager.observe(f.group, child);
    assert.equal(child.state, "waiting");
    assert.ok(child.error.includes(providerError));
    f.manager.notifyTerminal(f.group, child);
    await parent.flush();
    assert.equal(parent.updates.length, 1);
    assert.equal(parent.updates[0].state, "waiting");
    assert.ok(parent.updates[0].message.includes(providerError));
    const result = await f.manager.operation(
      { operation: "result", child_id: child.childId },
      f.owner,
    );
    assert.ok(result.content[0].text.includes(providerError));
    assert.equal(child.state, "waiting");
  } finally {
    await parent.shutdown();
    await f.manager.shutdown(false);
    await f.worker.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

test(
  "a provider error waits only for live jobs and publishes each settlement once (#920)",
  {
    timeout: 5000,
  },
  async () => {
    const f = await stopFixture(1);
    const child = f.group.children[0];
    const parent = await parentWakes(f.manager, f.owner);
    let jobs = 1;
    (f.worker as any).adapter.activeJobs = async () => jobs;
    const assistant = { role: "assistant", stopReason: "error", errorMessage: "provider failure" };
    try {
      f.worker.running();
      f.worker.settled({ assistant, activeJobs: jobs });
      await f.manager.observe(f.group, child);
      assert.equal(child.state, "waiting");
      f.manager.notifyTerminal(f.group, child);
      f.manager.notifyTerminal(f.group, child);
      await parent.flush();
      assert.equal(parent.updates.length, 1);
      assert.equal(parent.updates[0].state, "waiting");
      assert.ok(parent.updates[0].message);
      const result = await f.manager.operation(
        { operation: "result", child_id: child.childId },
        f.owner,
      );
      assert.equal(result.details.checkpoint, true);
      assert.equal(result.details.failed, false);
      // The disk fallback must agree when the control socket cannot answer.
      child.state = "running";
      f.manager.failFromSettledError(f.group, child);
      assert.equal(child.state, "waiting");
      f.manager.notifyTerminal(f.group, child);
      await parent.flush();
      assert.equal(parent.updates.length, 1);

      jobs = 0;
      f.worker.consumeJobWake([]);
      f.worker.running();
      f.worker.settled({ assistant, activeJobs: jobs });
      // Unfinished acceptance must not hide an error when nothing can wake the worker.
      child.spec.acceptance = ["unfinished"];
      await f.manager.observe(f.group, child);
      assert.equal(child.state, "failed");
      f.manager.notifyTerminal(f.group, child);
      f.manager.notifyTerminal(f.group, child);
      await parent.flush();
      assert.equal(parent.updates.length, 2);
      assert.equal(parent.updates[1].state, "failed");
      child.state = "running";
      f.manager.failFromSettledError(f.group, child);
      assert.equal(child.state, "failed");
    } finally {
      await parent.shutdown();
      await f.manager.shutdown(false);
      await f.worker.close();
      await rm(f.root, { recursive: true, force: true });
    }
  },
);

test(
  "cancelling a reported waiting worker wakes its parent once (#931)",
  { timeout: 5000 },
  async (t) => {
    for (const scenario of ["responsive", "forced-stop", "already-dead"])
      await t.test(scenario, async () => {
        const f = await stopFixture(1, 100, scenario === "forced-stop");
        f.manager.cancelTimeoutMs = 200;
        const child = f.group.children[0];
        const parent = await parentWakes(f.manager, f.owner);
        try {
          f.worker.running();
          f.worker.settled({ assistant: { stopReason: "stop" }, activeJobs: 1 });
          await f.manager.observe(f.group, child);
          assert.equal(child.state, "waiting");
          f.manager.notifyTerminal(f.group, child);
          await parent.flush();
          assert.equal(parent.updates.length, 1);
          assert.equal(parent.updates[0].state, "waiting");

          f.manager.tmux.forceStop = async () => {
            f.releaseCancel();
            await f.worker.close();
            return { workerEpoch: "e".repeat(32), paneId: "%1" };
          };
          if (scenario === "already-dead") {
            await f.worker.close();
            f.manager.tmux.inspect = async () => ({ dead: true });
            f.manager.tmux.cancelDeadJobs = async () => {};
          }
          await f.manager.operation({ operation: "cancel", child_id: child.childId }, f.owner);
          assert.equal(child.state, "cancelled");
          if (scenario === "forced-stop") assert.equal(child.verifiedProcessStopped, true);
          f.manager.notifyTerminal(f.group, child);
          f.manager.notifyTerminal(f.group, child);
          await parent.flush();
          assert.equal(parent.updates.length, 2);
          assert.equal(parent.updates[1].state, "cancelled");
          assert.equal(
            parent.updates[1].through_sequence > parent.updates[0].through_sequence,
            scenario === "responsive",
          );
          await f.manager.observe(f.group, child);
          f.manager.notifyTerminal(f.group, child);
          await parent.flush();
          assert.equal(parent.updates.length, 2);
        } finally {
          await parent.shutdown();
          f.releaseCancel();
          await f.manager.shutdown(false);
          await f.worker.close();
          await rm(f.root, { recursive: true, force: true });
        }
      });
  },
);

test("resume restarts an attempt that failed before writing its manifest", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-unstarted-resume-"));
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  );
  const owner = "parent";
  const child: any = {
    childId: `subagent-child-${"a".repeat(24)}`,
    taskId: `subagent-task-${"b".repeat(24)}`,
    attempt: 1,
    directory: join(root, "workers", "c".repeat(24)),
    state: "failed",
    error: "Error: Invalid tmux server PID",
    launch: { rec: "failed", started: false, noEffect: true },
    started: false,
    reaped: false,
    spec: { task: "unstarted task", cwd: root, acceptance: ["done"] },
    operatorCapability: "d".repeat(64),
    notifiedSequence: 0,
  };
  const group: any = {
    id: `subagent-job-${"e".repeat(24)}`,
    owner,
    background: true,
    mode: "single",
    launchMode: "none",
    children: [child],
  };
  manager.owner = owner;
  manager.groups.set(group.id, group);
  publishNativeGroupMembership(root, group);
  manager.refresh = async () => {};
  const launches: any[] = [];
  manager.launch = async (...args: any[]) => {
    launches.push(args);
    return { content: [{ type: "text", text: "started" }], details: { job_id: "next" } };
  };
  // The launch failed after making the worker directory, before any manifest or gate.
  await mkdir(child.directory, { recursive: true, mode: 0o700 });
  try {
    await manager.operation({ operation: "resume", task_id: child.taskId }, owner);
    assert.equal(launches.length, 1);
    const [spec, launchOwner, , resume] = launches[0];
    assert.equal(launchOwner, owner);
    assert.equal(spec.task, "unstarted task");
    assert.equal(resume.child, child);
    assert.equal(resume.sessionFile, undefined, "no session existed to resume");

    // Files do not decide an unknown effect. Resume needs a decided record.
    child.launch = { rec: "failed", started: false, noEffect: false };
    await writeFile(join(child.directory, "launch-ready"), "", { mode: 0o600 });
    await assert.rejects(manager.operation({ operation: "resume", task_id: child.taskId }, owner));
    assert.equal(launches.length, 1);
  } finally {
    await manager.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});

test("a stopped Goal's dead coordinator attempt is reaped on its own", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-goal-attempt-reap-"));
  const restoreGoals = goalStoreFixture(root);
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  );
  const owner = "66666666-6666-4666-8666-666666666666";
  manager.owner = owner;
  const entryId = "55555555-5555-4555-8555-555555555555";
  const assignment = {
    entryId,
    policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
    goalTools: ["goal_complete", "goal_blocked", "goal_wait", "update_progress"],
  };
  const taskId = `subagent-task-${"a".repeat(24)}`;
  const attempt = (digit: string, number: number) => {
    const directory = join(root, "workers", digit.repeat(24));
    const store = new TuiWorkerStore(directory, true);
    const manifest: any = {
      protocol: 1,
      ownerSessionId: owner,
      taskId,
      runtimeId: `runtime-${digit}`,
      groupId: `subagent-job-${digit.repeat(24)}`,
      childId: `subagent-child-${digit.repeat(24)}`,
      attempt: number,
      workerEpoch: digit.repeat(32),
      controlToken: digit.repeat(64),
      controlSocket: join(directory, "control.sock"),
      sessionFile: join(directory, "session.jsonl"),
      launchMode: "none",
      placement: {
        socketPath: "/tmp/tmux",
        serverEpoch: "1:2",
        sessionId: "$1",
        windowId: "@1",
        paneId: `%${digit}`,
        ownershipNonce: digit.repeat(64),
      },
      assignedGoal: assignment,
      tools: assignment.goalTools,
    };
    store.writeManifest(manifest);
    const header = JSON.stringify({ type: "session", id: `coordinator-${digit}` });
    writeFileSync(manifest.sessionFile, header + "\n", { mode: 0o600 });
    const report = store.report(1, { assistant: { stopReason: "stop", content: "paused" } });
    const child: any = {
      childId: manifest.childId,
      taskId,
      attempt: number,
      directory,
      state: "cancelled",
      started: true,
      reaped: false,
      report,
      spec: { task: "goal", cwd: root, assignedGoal: assignment },
      operatorCapability: digit.repeat(64),
      notifiedSequence: 0,
    };
    const group: any = {
      version: 1,
      id: manifest.groupId,
      owner,
      background: true,
      cancelled: true,
      mode: "single",
      launchMode: "none",
      caller: manifest.placement,
      children: [child],
    };
    manager.groups.set(group.id, group);
    return { group, child, manifest };
  };
  const saveGoal = async (status: string, linked: any, intent = false) => {
    const store = await savedGoalStore(owner);
    const entry = {
      id: entryId,
      revision: 1,
      text: "goal",
      status,
      tasks: [],
      child: { taskId, childId: linked.childId, jobId: linked.group.id, attempt: linked.number },
      tokenBudget: null,
      tokensUsed: 0,
      automaticTurns: 0,
      noProgressTurns: 0,
      summary: null,
      waiting: null,
    };
    const registry = { version: 1, revision: 1, entries: [entry] };
    await store.save(registry as any);
    const pending = { requestId: "r", action: "goals.pause", entryId, expectedEntryRevision: 1 };
    await store.saveIntent(intent ? ([pending] as any) : null);
  };
  const first = attempt("1", 1);
  const dead = new Set<string>();
  manager.tmux.inspect = async (m: any) => ({ dead: dead.has(m.childId) });
  const reaped: string[] = [];
  manager.tmux.reap = async (m: any) => {
    reaped.push(m.childId);
  };
  const linked = { childId: first.child.childId, group: first.group, number: 1 };
  try {
    // An active Goal keeps its attempt, even when its process is gone.
    await saveGoal("active", linked);
    dead.add(first.child.childId);
    await manager.refresh(owner);
    assert.equal(first.child.reaped, false);
    // A paused Goal keeps an attempt whose process may still run, or while an action is in flight.
    await saveGoal("paused", linked);
    dead.clear();
    await manager.refresh(owner);
    assert.equal(first.child.reaped, false);
    dead.add(first.child.childId);
    await saveGoal("paused", linked, true);
    await manager.refresh(owner);
    assert.equal(first.child.reaped, false);
    // Paused and gone: the attempt is reaped, and its report and session stay for resume.
    await saveGoal("paused", linked);
    await manager.refresh(owner);
    assert.equal(first.child.reaped, true);
    assert.deepEqual(reaped, [first.child.childId]);
    assert.ok(readFileSync(first.child.report, "utf8").length > 0);
    assert.ok(existsSync(first.manifest.sessionFile));

    // A newer recorded attempt took over the Goal, so the older one goes once it is gone.
    const second = attempt("2", 2);
    const third = attempt("3", 3);
    second.child.state = "lost";
    second.group.cancelled = false;
    third.child.state = "waiting";
    third.group.cancelled = false;
    await saveGoal("active", { childId: third.child.childId, group: third.group, number: 3 });
    dead.add(second.child.childId);
    await manager.refresh(owner);
    assert.equal(second.child.reaped, true);
    assert.equal(third.child.reaped, false, "the running attempt of an active Goal stays");
  } finally {
    restoreGoals();
    await manager.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});

test("a launch stays tracked when its worker cannot be stopped", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-failed-startup-"));
  const previousLauncher = process.env.PI_TUI_WORKER_LAUNCHER;
  const previousMode = process.env.PI_TUI_WORKER_LAUNCH_MODE;
  process.env.PI_TUI_WORKER_LAUNCHER = process.env.PI_TUI_TEST_PI ?? "/nix/store/fixture/bin/pi";
  process.env.PI_TUI_WORKER_LAUNCH_MODE = "none";
  const owner = "parent";
  const directory = join(root, "workers", "a".repeat(24));
  const store = new TuiWorkerStore(directory, true);
  const placement = {
    socketPath: join(root, "tmux.sock"),
    serverEpoch: "1:2",
    sessionId: "$1",
    windowId: "@1",
    paneId: "%1",
    ownershipNonce: "e".repeat(64),
  };
  const child: any = {
    childId: `subagent-child-${"b".repeat(24)}`,
    taskId: `subagent-task-${"c".repeat(24)}`,
    attempt: 1,
    directory,
    spec: { task: "review", cwd: root, model: "fixture/model", worktree: false },
    state: "pending",
    operatorCapability: "3".repeat(64),
    reaped: false,
    notifiedSequence: 0,
  };
  const group: any = {
    version: 1,
    id: `subagent-job-${"d".repeat(24)}`,
    owner,
    createdAt: new Date().toISOString(),
    mode: "single",
    background: true,
    cancelled: false,
    children: [child],
    caller: placement,
    parentOwnerToken: `${process.pid}:1`,
    operatorEnabled: true,
    launcher: "/nix/store/fixture/bin/pi",
    launchMode: "none",
  };
  let server: TuiWorkerServer | undefined;
  const prompts: string[] = [];
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  );
  const notices: any[] = [];
  manager.activate(owner, (update: any) => {
    notices.push(update);
    return true;
  });
  manager.groups.set(group.id, group);
  manager.tmux.resolveCaller = async () => placement;
  manager.tmux.inspect = async () => ({ dead: false, panePid: 1, placement });
  // The worker comes up, but only after startup gave up on it, as on a loaded host.
  manager.tmux.launch = async (input: any) => {
    const manifest: any = {
      protocol: 1,
      ownerSessionId: owner,
      taskId: input.taskId,
      runtimeId: "runtime",
      groupId: input.groupId,
      childId: input.childId,
      attempt: input.attempt,
      workerEpoch: "4".repeat(32),
      controlToken: "5".repeat(64),
      controlSocket: join(directory, "control.sock"),
      sessionFile: join(directory, "session.jsonl"),
      launchMode: "none",
      placement,
      activityCwd: root,
    };
    store.writeManifest(manifest);
    return manifest;
  };
  manager.tmux.waitReady = async () => {
    server = new TuiWorkerServer(store, {
      isIdle: () => true,
      send(message: string) {
        prompts.push(message);
      },
      abort() {},
      shutdown() {},
    });
    await server.start();
    throw new Error("Worker startup timed out (status-unanswered).");
  };
  const stopped: string[] = [];
  manager.tmux.stopFailedStartup = async (manifest: any) => {
    stopped.push(manifest.childId);
    throw new Error("Worker did not exit after SIGKILL.");
  };
  try {
    await manager.refresh(owner);
    assert.deepEqual(stopped, [child.childId], "the failed launch stops its worker");
    assert.equal(child.state, "launching");
    assert.equal(child.launch.rec, "launching");
    await manager.refresh(owner);
    await manager.refresh(owner);
    assert.equal(child.state, "launching");
    assert.equal(child.started, false);
    assert.deepEqual(prompts, [], "the task never reaches the worker of a failed launch");
    const states = notices
      .filter((update) => update.child_id === child.childId && update.state)
      .map((update) => update.state);
    assert.deepEqual(states, []);
  } finally {
    if (previousLauncher === undefined) delete process.env.PI_TUI_WORKER_LAUNCHER;
    else process.env.PI_TUI_WORKER_LAUNCHER = previousLauncher;
    if (previousMode === undefined) delete process.env.PI_TUI_WORKER_LAUNCH_MODE;
    else process.env.PI_TUI_WORKER_LAUNCH_MODE = previousMode;
    await server?.close();
    await manager.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});

test("stalled-only job waits surface nonterminal evidence to the parent", async () => {
  const fixture = await stopFixture(3);
  const child = fixture.group.children[0];
  child.notifiedSequence = 0;
  const notices: any[] = [];
  fixture.manager.notify = (notice: any) => {
    notices.push(notice);
    return true;
  };
  const jobId = `job-${"1".repeat(24)}`;
  let jobs: any[] = [
    {
      job_id: jobId,
      status: "running",
      stall: {
        since: 0,
        observedAt: 300000,
        durationMs: 300000,
        identity: "unit:invocation",
        outputBytes: 10,
        cpuUsec: 42,
      },
    },
  ];
  (fixture.worker as any).adapter.jobProgress = async () => jobs;
  (fixture.worker as any).adapter.activeJobs = async () => jobs.length;
  fixture.worker.awaitJobIds([jobId]);
  fixture.worker.settled({ assistant: { stopReason: "toolUse", content: [] }, activeJobs: 1 });
  try {
    if (fixture.manager.timer) clearInterval(fixture.manager.timer);
    await fixture.manager.observe(fixture.group, child);
    assert.equal(child.state, "waiting");
    assert.equal(child.needsAttention, true);
    assert.equal(notices.length, 1);
    assert.equal(notices[0].state, "waiting-on-stalled-jobs");
    assert.equal(notices[0].wake_parent, undefined);
    assert.equal(notices[0].completion, undefined);
    assert.deepEqual(notices[0].stalled_jobs, jobs);
    assert.deepEqual(
      fixture.manager.publicGroup(fixture.group).children[0].stalled_jobs,
      jobs,
      child.observationError,
    );
    await fixture.manager.observe(fixture.group, child);
    assert.equal(notices.length, 1);
    jobs = [{ job_id: jobId, status: "running" }];
    await fixture.manager.observe(fixture.group, child);
    assert.equal(child.needsAttention, false);
    assert.deepEqual(child.stalledJobs, []);
    jobs = [
      {
        job_id: jobId,
        status: "running",
        stall: {
          since: 400000,
          observedAt: 700000,
          durationMs: 300000,
          identity: "unit:invocation",
          outputBytes: 20,
          cpuUsec: 42,
        },
      },
    ];
    await fixture.manager.observe(fixture.group, child);
    assert.equal(notices.length, 1, "a later quiet stretch of the same job does not wake again");
    (fixture.worker as any).adapter.jobProgress = async () => {
      throw new Error("unknown");
    };
    await fixture.manager.observe(fixture.group, child);
    assert.deepEqual(child.stalledJobs, []);
    assert.equal(child.state, "waiting");
    (fixture.worker as any).adapter.jobProgress = async () => jobs;
    jobs.push({ job_id: `job-${"2".repeat(24)}`, status: "unavailable" });
    await fixture.manager.observe(fixture.group, child);
    assert.equal(child.needsAttention, false);
    assert.equal(notices.length, 1);
  } finally {
    await fixture.worker.close();
    await fixture.manager.shutdown(false);
    await rm(fixture.root, { recursive: true, force: true });
  }
});
