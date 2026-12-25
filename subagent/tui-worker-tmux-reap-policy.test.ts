import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  prepareReapBudget,
  processIdentity,
  TuiWorkerTmux,
  verificationBudget,
} from "./tui-worker-tmux.ts";
import { TuiWorkerStore } from "./tui-worker-store.ts";
import { TuiWorkerServer } from "./tui-worker-server.ts";
import { BackgroundJobManager } from "../background-job/manager.ts";
import { JobStore } from "../background-job/store.ts";
import { WatchManager } from "../background-job/watch.ts";
import { step as watchStep } from "../background-job/watch-machine.mjs";
import { readWatch, saveWatch } from "../background-job/watch-runner.mjs";
import { TuiNativeManager } from "./tui-native.ts";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "worker-reap-policy-"));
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
    controlSocket: join(root, "control.sock"),
    sessionFile: join(root, "session.jsonl"),
    presentation: "background",
    placement: {
      socketPath: "/fixture/tmux",
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%1",
      ownershipNonce: "e".repeat(64),
    },
  };
  const store = new TuiWorkerStore(root, true);
  store.writeManifest(manifest);
  const state = store.readState();
  state.sealed = true;
  state.reapReservation = "reservation";
  state.jobCleanup = {
    workerEpoch: manifest.workerEpoch,
    artifact: store.artifact("job-cleanup", 1, {
      workerEpoch: manifest.workerEpoch,
      report: { jobs: [], subagents: { groups: [] } },
    }),
  };
  store.writeState(state);
  const tmux = new TuiWorkerTmux();
  const calls: string[] = [];
  let inspections = 0;
  (tmux as any).inspect = async () => {
    inspections++;
    return { dead: true, placement: manifest.placement, panePid: 123, processToken: "123:fixture" };
  };
  (tmux as any).run = async (_socket: string, args: string[]) => {
    calls.push(args[0] === "if-shell" ? "kill-pane" : args[0]);
    return "";
  };
  return {
    root,
    manifest,
    store,
    tmux,
    calls,
    resetInspections() {
      inspections = 0;
    },
  };
}

test("reap retries server replies without accepting a different epoch", async () => {
  const f = await fixture();
  delete (f.tmux as any).inspect;
  f.manifest.placement.serverEpoch = await processIdentity(process.pid);
  let replies = ["", "not-a-pid", String(process.pid)];
  let queries = 0;
  let kills = 0;
  (f.tmux as any).run = async (_socket: string, args: string[]) => {
    if (args.at(-1) === "#{pid}") {
      queries++;
      return replies.length > 1 ? replies.shift() : replies[0];
    }
    if (args.at(-1)?.includes("#{pane_dead}"))
      return `${f.manifest.placement.ownershipNonce}|${f.manifest.groupId}|1|2147483647`;
    if (args.at(-1) === "#{session_id}|#{window_id}|#{pane_id}") return "$1|@1|%1";
    if (args[0] === "if-shell") {
      kills++;
      return "";
    }
    throw new Error("Unexpected tmux command");
  };
  try {
    await f.tmux.reap(f.manifest);
    assert.ok(queries >= 3);
    assert.equal(kills, 1);
    await rm(f.store.path("reaped.json"));
    await rm(f.store.path("reap-intent.json"));
    queries = 0;
    replies = ["", String(process.pid)];
    f.manifest.placement.serverEpoch = "1:different-server";
    await assert.rejects(f.tmux.reap(f.manifest), Error);
    assert.equal(queries, 2, "a valid mismatched epoch is refused without more retries");
    assert.equal(kills, 1);
    queries = 0;
    replies = ["not-a-pid"];
    await assert.rejects(f.tmux.reap(f.manifest), Error);
    assert.ok(queries > 1 && queries <= 4, "unanswered server retries are bounded");
    assert.equal(kills, 1);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("prepare-reap budget covers job cleanup while verification budget stays independent", () => {
  const manifest: any = { verification: undefined };
  assert.equal(verificationBudget(manifest), 10_000);
  assert.ok(prepareReapBudget(manifest) > 20_000);
  const gates = [{ command: "explicit", timeoutMs: 5_000 }, { command: "default" }];
  const gatedManifest: any = { verification: gates };
  const expectedVerification = 10_000 + 5_000 + 20_000 + 120_000 + 20_000;
  assert.equal(verificationBudget(gatedManifest), expectedVerification);
  assert.equal(prepareReapBudget(gatedManifest), expectedVerification + 20_000 + 10_000);
});

test(
  "verified dead-pane reap runs worktree callback before kill and retains pane on callback " +
    "failure",
  async () => {
    const f = await fixture();
    try {
      let cleanup = 0;
      await assert.rejects(
        f.tmux.reap(f.manifest, undefined, {
          beforeRemove: async () => {
            cleanup++;
            throw new Error("registry unavailable");
          },
        }),
        Error,
      );
      assert.equal(cleanup, 1);
      assert.equal(
        f.calls.includes("kill-pane"),
        false,
        "failed registry cleanup must preserve the dead coordinator pane",
      );
      f.calls.length = 0;
      f.resetInspections();
      await f.tmux.reap(f.manifest, undefined, {
        beforeRemove: async () => {
          f.calls.push("worktree-cleanup");
        },
      });
      assert.deepEqual(f.calls.slice(0, 2), ["worktree-cleanup", "kill-pane"]);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  },
);

async function liveReapFixture(
  options: {
    statusDelayMs?: number;
    cleanupDelayMs?: number;
    recursiveCleanup?: boolean;
    failPrepare?: boolean;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "worker-live-reap-"));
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
    controlSocket: join(root, "control.sock"),
    sessionFile: join(root, "session.jsonl"),
    presentation: "background",
    placement: {
      socketPath: "/fixture/tmux",
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%1",
      ownershipNonce: "e".repeat(64),
    },
  };
  const store = new TuiWorkerStore(root, true);
  store.writeManifest(manifest);
  let dead = false;
  let shutdowns = 0;
  let prepares = 0;
  const server = new TuiWorkerServer(store, {
    isIdle: () => true,
    send() {},
    abort() {},
    recursiveCleanup: options.recursiveCleanup ?? true,
    async prepareJobReap(preserve) {
      prepares++;
      if (options.failPrepare) throw new Error("busy cleanup fixture");
      await delay(options.cleanupDelayMs ?? 0);
      await preserve({ jobs: [], subagents: { groups: [] } });
      return () => {};
    },
    shutdown() {
      shutdowns++;
      dead = true;
    },
  });
  const originalHandle = server.handle.bind(server);
  server.handle = async (request) => {
    if (request.operation === "status") await delay(options.statusDelayMs ?? 0);
    return await originalHandle(request);
  };
  const backend = new TuiWorkerTmux();
  const kills: string[] = [];
  (backend as any).inspect = async () => ({
    dead,
    placement: manifest.placement,
    panePid: 123,
    processToken: "123:fixture",
  });
  (backend as any).run = async (_socket: string, args: string[]) => {
    kills.push(args[0]);
    return "";
  };
  await server.start();
  return {
    root,
    manifest,
    backend,
    server,
    kills,
    prepares: () => prepares,
    shutdowns: () => shutdowns,
    async close() {
      await server.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("reap accepts status after the previous one-second timeout", async () => {
  const f = await liveReapFixture({ statusDelayMs: 1_200 });
  try {
    await f.backend.reap(f.manifest);
    assert.ok(f.kills.includes("if-shell"));
    assert.equal(f.server.sealed, true);
  } finally {
    await f.close();
  }
});

test("prepare-reap RPC allows cleanup beyond ten seconds", async () => {
  const f = await liveReapFixture({ cleanupDelayMs: 10_200 });
  try {
    await f.backend.reap(f.manifest);
    assert.ok(f.kills.includes("if-shell"));
    assert.equal(f.server.sealed, true);
  } finally {
    await f.close();
  }
});

test("status capability and prepare refusals never authorize pane removal", async () => {
  for (const options of [{ recursiveCleanup: false }, { failPrepare: true }]) {
    const f = await liveReapFixture(options);
    try {
      await assert.rejects(f.backend.reap(f.manifest));
      assert.deepEqual(f.kills, []);
      assert.equal(f.shutdowns(), 0);
      assert.equal(f.server.sealed, false);
      assert.equal(f.prepares(), options.failPrepare ? 1 : 0);
    } finally {
      await f.close();
    }
  }
});

test(
  "force does not bypass required cleanup callback or the post-cleanup activity " + "recheck",
  async () => {
    const f = await fixture();
    try {
      let cleaned = 0;
      await assert.rejects(
        f.tmux.reap(f.manifest, undefined, {
          force: true,
          reason: "audit",
          beforeRemove: async () => {
            cleaned++;
            throw new Error("force cleanup blocked");
          },
        }),
        Error,
      );
      assert.equal(cleaned, 1);
      assert.equal(f.calls.includes("kill-pane"), false);

      f.calls.length = 0;
      f.resetInspections();
      // The pane is dead before cleanup but becomes live before the destructive boundary.
      (f.tmux as any).inspect = async () => ({
        dead: inspections++ === 0,
        placement: f.manifest.placement,
        panePid: 123,
        processToken: "123:fixture",
      });
      let inspections = 0;
      await assert.rejects(
        f.tmux.reap(f.manifest, undefined, {
          force: true,
          reason: "audit",
          beforeRemove: async () => {
            cleaned++;
          },
        }),
        Error,
      );
      assert.equal(cleaned, 2);
      assert.equal(f.calls.includes("kill-pane"), false);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  },
);

/** A worker that died before it could seal itself: no cleanup receipt. */
async function crashedWorker() {
  const f = await fixture();
  const state = f.store.readState();
  state.sealed = false;
  delete state.reapReservation;
  delete state.jobCleanup;
  f.store.writeState(state);
  const { writeFile } = await import("node:fs/promises");
  await writeFile(
    f.manifest.sessionFile,
    JSON.stringify({ type: "session", id: "worker-session" }) + "\n",
  );
  const agentDir = join(f.root, "agent");
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const job = async (id: string, finished: boolean) => {
    const jobs = new JobStore(join(agentDir, "state", "background-jobs-v1"));
    await jobs.initialize();
    await jobs.create(
      {
        schemaVersion: 1,
        id,
        sessionId: "worker-session",
        ownerPid: 2147483000,
        ownerToken: "2147483000:1",
        command: "fixture",
        cwd: f.root,
        shell: "/bin/sh",
        createdAt: new Date().toISOString(),
      },
      "fixture",
      "",
    );
    await writeFile(jobs.path(id, "output.log"), "", { mode: 0o600 });
    if (finished)
      await jobs.publishResult(id, {
        schemaVersion: 1,
        status: "completed",
        exitCode: 0,
        finishedAt: new Date().toISOString(),
      });
  };
  return { ...f, job };
}

async function deadJobFixture(finished: boolean) {
  const f = await crashedWorker();
  const store = new JobStore(join(f.root, "agent", "state", "background-jobs-v1"));
  await store.initialize();
  const id = `job-${"3".repeat(24)}`;
  const foreign = `job-${"4".repeat(24)}`;
  const launch = {
    schemaVersion: 1 as const,
    windowId: "@2",
    paneId: "%2",
    panePid: 2147483000,
    paneStartToken: "2147483000:1",
    launchedAt: new Date().toISOString(),
  };
  for (const [jobId, sessionId] of [
    [id, "worker-session"],
    [foreign, "parent"],
  ]) {
    await store.create(
      {
        schemaVersion: 1,
        id: jobId,
        sessionId,
        ownerPid: 2147483000,
        ownerToken: "2147483000:1",
        command: "fixture",
        cwd: f.root,
        shell: "/bin/sh",
        createdAt: new Date().toISOString(),
      },
      "fixture",
      "",
    );
    await store.writeLaunch(jobId, launch);
    const { writeFile } = await import("node:fs/promises");
    await writeFile(store.path(jobId, "output.log"), "retained output\n", { mode: 0o600 });
    if (finished)
      await store.publishResult(jobId, {
        schemaVersion: 1,
        status: "completed",
        exitCode: 0,
        finishedAt: new Date().toISOString(),
      });
  }
  const manager = new BackgroundJobManager(store, {
    async launch() {
      return launch;
    },
    async paneState() {
      return { exists: true, dead: finished };
    },
    async capture() {
      return "retained output\n";
    },
    async signal(jobId) {
      f.calls.push(`cancel:${jobId}`);
      await store.publishResult(jobId, {
        schemaVersion: 1,
        status: "cancelled",
        exitCode: null,
        finishedAt: new Date().toISOString(),
      });
    },
    async kill() {},
    async reap(jobId) {
      f.calls.push(`reap:${jobId}`);
    },
  });
  (f.tmux as any).jobManager = async () => manager;
  return { ...f, manager, jobs: store, id, foreign };
}

test("#436 dead worker reap removes finished jobs and panes and keeps their output", async () => {
  const f = await deadJobFixture(true);
  try {
    await f.tmux.reap(f.manifest);
    assert.equal(await f.jobs.exists(f.jobs.jobDir(f.id)), false);
    assert.ok(f.calls.indexOf(`reap:${f.id}`) < f.calls.indexOf("kill-pane"));
    assert.ok(f.calls.includes(`reap:${f.id}`));
    assert.equal(await f.jobs.exists(f.jobs.jobDir(f.foreign)), true);
    const cleanup = JSON.parse(await readFile(f.store.path("dead-job-cleanup.json"), "utf8"));
    const receipt: any = JSON.parse(await readFile(cleanup.artifact, "utf8"));
    assert.equal(receipt.report.jobs[0].output, "retained output\n");
  } finally {
    delete process.env.PI_CODING_AGENT_DIR;
    await rm(f.root, { recursive: true, force: true });
  }
});

test("automatic dead-worker cleanup keeps recorded verification evidence (#932)", async () => {
  const f = await deadJobFixture(true);
  f.manifest.verification = [{ command: "must not run again" }];
  const state = f.store.readState();
  (state as any).verification = {
    status: "failed",
    runs: [{ status: "failed", stdout: "recorded check output" }],
  };
  f.store.writeState(state);
  const evidence = JSON.stringify(f.store.readState().verification);
  try {
    await assert.rejects(f.tmux.reap(f.manifest), Error);
    await f.tmux.reap(f.manifest, undefined, { automatic: true });
    assert.ok(f.calls.includes("kill-pane"));
    assert.equal(JSON.stringify(f.store.readState().verification), evidence);
    assert.equal(f.store.readState().verificationBypasses, undefined);
  } finally {
    delete process.env.PI_CODING_AGENT_DIR;
    await rm(f.root, { recursive: true, force: true });
  }
});

test("#628 dead-owner reap settles watches without a shutdown hook or daemon record", async () => {
  const f = await deadJobFixture(true);
  try {
    const owner = "worker-session";
    const directory = join(
      f.jobs.root,
      "watches",
      createHash("sha256").update(owner).digest("hex").slice(0, 32),
    );
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const id = `watch-${"5".repeat(24)}`;
    const file = join(directory, `${id}.json`);
    const watch = watchStep(
      {},
      {
        type: "create-record",
        now: Date.now(),
        from: "start",
        info: { size: 0 },
        record: {
          version: 1,
          id,
          owner,
          path: join(f.root, "unread.log"),
          cwd: f.root,
          patterns: [{ name: "hit", match: "line" }],
          pollMs: 250,
          resultPath: f.jobs.path(f.id, "result.json"),
          jobOutput: { position: f.jobs.path(f.id, "output-position.json") },
        },
      },
    ).state;
    saveWatch(file, watch);
    const watchManager = new WatchManager(f.manager, owner);
    const retainedLog = join(f.jobs.root, "watch-output", f.id, "output.log");
    const reapDeadSession = f.manager.reapDeadSession.bind(f.manager);
    let outputPreservedAfterJobReap = false;
    f.manager.reapDeadSession = async (...args: any[]) => {
      await reapDeadSession(...args);
      outputPreservedAfterJobReap = await f.jobs.exists(retainedLog);
    };
    const listed = await watchManager.list();
    assert.equal(listed[0].job_id, f.id);
    assert.equal(listed[0].status, "running");
    await new JobStore(join(watchManager.root, "lock-state")).withLock(() =>
      watchManager.preserveOwnerOutputLocked(),
    );
    assert.equal(
      await readFile(join(f.jobs.root, "watch-output", f.id, "output.log"), "utf8"),
      "retained output\n",
    );
    await rm(join(f.jobs.root, "watch-output", f.id), { recursive: true, force: true });

    await f.tmux.reap(f.manifest);

    const settled = readWatch(file);
    assert.equal(outputPreservedAfterJobReap, true);
    assert.equal(settled.status, "stopped");
    assert.equal(settled.events.at(-1).kind, "stopped");
    assert.equal(settled.events.at(-1).reason, "dead-owner-reap");
    assert.equal(await f.jobs.exists(f.jobs.jobDir(f.id)), false);
    assert.equal(await f.jobs.exists(f.jobs.jobDir(f.foreign)), true);
    assert.equal(await readFile(retainedLog, "utf8"), "retained output\n");
    assert.equal(await f.jobs.exists(join(directory, "owner-settling")), false);
  } finally {
    delete process.env.PI_CODING_AGENT_DIR;
    await rm(f.root, { recursive: true, force: true });
  }
});

test("#378 dead worker observation cancels its jobs before reap removes them", async () => {
  const f = await deadJobFixture(false);
  const native: any = Object.create(TuiNativeManager.prototype);
  native.tmux = f.tmux;
  native.confirmLaunch = () => {};
  native.settleFromRetained = () => false;
  native.manifest = () => f.manifest;
  const child: any = { state: "running", spec: {} };
  try {
    await native.workerGone({}, child);
    assert.equal((await f.manager.get(f.id)).status, "cancelled");
    assert.equal((await f.manager.get(f.foreign)).status, "running");
    assert.equal(await f.jobs.exists(f.jobs.jobDir(f.id)), true);
    await f.tmux.reap(f.manifest);
    assert.equal(await f.jobs.exists(f.jobs.jobDir(f.id)), false);
    assert.equal(child.state, "lost");
  } finally {
    delete process.env.PI_CODING_AGENT_DIR;
    await rm(f.root, { recursive: true, force: true });
  }
});

test("dead worker cleanup refuses a live job owner before cancelling anything", async () => {
  const f = await deadJobFixture(false);
  try {
    const { processStartToken } = await import("../background-job/tmux.ts");
    const { writeFile } = await import("node:fs/promises");
    const metadata = await f.jobs.readMetadata(f.id);
    await writeFile(
      f.jobs.path(f.id, "metadata.json"),
      JSON.stringify({
        ...metadata,
        ownerPid: process.pid,
        ownerToken: await processStartToken(process.pid),
      }),
    );
    await assert.rejects(f.tmux.reap(f.manifest));
    assert.equal(
      f.calls.some((call) => call.startsWith("cancel:")),
      false,
    );
    assert.equal(f.calls.includes("kill-pane"), false);
    const watchRoot = join(
      f.jobs.root,
      "watches",
      createHash("sha256").update("worker-session").digest("hex").slice(0, 32),
    );
    assert.equal(await f.jobs.exists(join(watchRoot, "owner-settling")), false);
  } finally {
    delete process.env.PI_CODING_AGENT_DIR;
    await rm(f.root, { recursive: true, force: true });
  }
});

test("reap params cannot forge adopted-job confirmation even with force", async () => {
  const root = await mkdtemp(join(tmpdir(), "worker-reap-confirmation-"));
  const manager = new TuiNativeManager(
    root,
    () => "native",
    () => false,
    1,
  );
  const group: any = {
    id: `subagent-job-${"a".repeat(24)}`,
    owner: "parent",
    children: [],
    mode: "default",
    background: true,
    createdAt: new Date().toISOString(),
  };
  manager.groups.set(group.id, group);
  manager.loadRetainedTarget = () => {};
  manager.loadRetainedGroups = () => {};
  manager.observeDescendants = async () => [];
  manager.save = () => {};
  manager.text = () => "";
  manager.evictRetainedGroups = () => {};
  let captured: any;
  manager.reapGroup = async (_group, _owner, _descendants, params) => {
    captured = params;
  };
  const forged = async () => true;
  try {
    await manager.operation(
      {
        operation: "reap",
        job_id: group.id,
        force: true,
        reason: "authorized by user",
        confirmAdoptedCleanup: forged,
      },
      "parent",
    );
    assert.equal(captured.confirmAdoptedCleanup, undefined);
  } finally {
    await manager.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});

test("dead worker cleanup keeps adopted jobs for explicit cleanup", async () => {
  const f = await deadJobFixture(true);
  try {
    const { writeFile } = await import("node:fs/promises");
    const metadata = await f.jobs.readMetadata(f.id);
    await writeFile(
      f.jobs.path(f.id, "metadata.json"),
      JSON.stringify({
        ...metadata,
        observed: {
          pid: 2147483000,
          startToken: "2147483000:1",
          logPath: f.jobs.path(f.id, "output.log"),
          logDevice: 1,
          logInode: 1,
        },
      }),
    );
    await assert.rejects(f.tmux.reap(f.manifest));
    assert.equal(f.calls.includes("kill-pane"), false);
    assert.equal(await f.jobs.exists(f.jobs.jobDir(f.id)), true);
  } finally {
    delete process.env.PI_CODING_AGENT_DIR;
    await rm(f.root, { recursive: true, force: true });
  }
});

test("confirmed dead-worker reap drops records without owner actions", async () => {
  const f = await deadJobFixture(true);
  const paneId = `job-${"5".repeat(24)}`;
  try {
    const { processStartToken } = await import("../background-job/tmux.ts");
    const { writeFile } = await import("node:fs/promises");
    const observed = await f.jobs.readMetadata(f.id);
    await writeFile(
      f.jobs.path(f.id, "metadata.json"),
      JSON.stringify({
        ...observed,
        observed: {
          pid: process.pid,
          startToken: await processStartToken(process.pid),
          logPath: f.jobs.path(f.id, "output.log"),
          logDevice: 1,
          logInode: 1,
        },
      }),
    );
    const paneMetadata = {
      schemaVersion: 1 as const,
      id: paneId,
      sessionId: "worker-session",
      ownerPid: 2147483000,
      ownerToken: "2147483000:1",
      command: "fixture",
      cwd: f.root,
      shell: "/bin/sh",
      createdAt: new Date().toISOString(),
      pane: {
        paneId: "%8",
        socket: join(f.root, "pane.sock"),
        serverPid: process.pid,
        panePid: 2147483000,
        serverToken: "server-token",
        created: new Date().toISOString(),
      },
    };
    await f.jobs.create(paneMetadata, "fixture", "");
    const launch = {
      schemaVersion: 1 as const,
      windowId: "@8",
      paneId: "%8",
      panePid: 2147483000,
      paneStartToken: "2147483000:1",
      launchedAt: new Date().toISOString(),
    };
    await f.jobs.writeLaunch(paneId, launch);
    const paneResult = {
      schemaVersion: 1 as const,
      status: "completed" as const,
      exitCode: 0,
      finishedAt: new Date().toISOString(),
    };
    await f.jobs.publishResult(paneId, paneResult);
    const originalGet = f.manager.get.bind(f.manager);
    f.manager.get = async (id, ...args) =>
      id === paneId
        ? {
            metadata: await f.jobs.readMetadata(paneId),
            launch: await f.jobs.readLaunch(paneId),
            result: await f.jobs.readResult(paneId),
            status: "completed",
          }
        : await originalGet(id, ...args);

    let confirmed;
    await f.tmux.reap(f.manifest, undefined, {
      confirmAdoptedCleanup: async (records) => {
        confirmed = records;
        return true;
      },
    });
    assert.deepEqual(confirmed?.map((record) => record.kind).sort(), ["observed", "pane"]);
    assert.equal(await f.jobs.exists(f.jobs.jobDir(f.id)), false);
    assert.equal(await f.jobs.exists(f.jobs.jobDir(paneId)), false);
    assert.equal(
      f.calls.some((call) => call === `cancel:${f.id}` || call === `reap:${f.id}`),
      false,
    );
    assert.equal(f.calls.includes(`reap:${paneId}`), false);
    assert.ok(f.calls.includes("kill-pane"), "worker pane cleanup should still complete");
  } finally {
    delete process.env.PI_CODING_AGENT_DIR;
    await rm(f.root, { recursive: true, force: true });
  }
});

test("dead worker reap retains jobs when saving their output fails", async () => {
  const f = await deadJobFixture(true);
  try {
    const reap = f.manager.reapDeadSession.bind(f.manager);
    f.manager.reapDeadSession = async (sessionId) =>
      reap(sessionId, async () => {
        throw new Error("output unavailable");
      });
    await assert.rejects(f.tmux.reap(f.manifest));
    assert.equal(f.calls.includes("kill-pane"), false);
    assert.equal(await f.jobs.exists(f.jobs.jobDir(f.id)), true);
  } finally {
    delete process.env.PI_CODING_AGENT_DIR;
    await rm(f.root, { recursive: true, force: true });
  }
});

test("dead owned pane reaps empty or missing sessions without force and with force", async () => {
  for (const [name, removeSession] of [
    ["empty", false],
    ["missing", true],
  ] as const) {
    for (const force of [false, true]) {
      const f = await crashedWorker();
      try {
        const { rm: remove, writeFile } = await import("node:fs/promises");
        if (removeSession) await remove(f.manifest.sessionFile);
        else await writeFile(f.manifest.sessionFile, "");
        await f.tmux.reap(
          f.manifest,
          undefined,
          force ? { force: true, reason: "startup failure" } : undefined,
        );
        assert.ok(f.calls.includes("kill-pane"), `${name} session force=${force}`);
      } finally {
        delete process.env.PI_CODING_AGENT_DIR;
        await rm(f.root, { recursive: true, force: true });
      }
    }
  }
});

test("vanished server reaps empty or missing sessions without force and with force", async () => {
  for (const [name, removeSession] of [
    ["empty", false],
    ["missing", true],
  ] as const) {
    for (const force of [false, true]) {
      const f = await afterTmuxRestart([]);
      try {
        const { rm: remove, writeFile } = await import("node:fs/promises");
        if (removeSession) await remove(f.manifest.sessionFile);
        else await writeFile(f.manifest.sessionFile, "");
        await f.tmux.reap(
          f.manifest,
          undefined,
          force ? { force: true, reason: "startup failure" } : undefined,
        );
        const { readFile } = await import("node:fs/promises");
        const tombstone = JSON.parse(await readFile(f.store.path("reaped.json"), "utf8"));
        assert.equal(tombstone.placementGone, true, `${name} session force=${force}`);
        assert.equal(tombstone.forced, force || undefined);
        assert.equal(f.calls.includes("kill-pane"), false);
      } finally {
        delete process.env.PI_CODING_AGENT_DIR;
        await rm(f.root, { recursive: true, force: true });
      }
    }
  }
});

test("malformed readable session refuses reap", async () => {
  const f = await crashedWorker();
  try {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(f.manifest.sessionFile, "{ malformed\n");
    await assert.rejects(f.tmux.reap(f.manifest), (error) => {
      assert.ok(error instanceof Error);
      assert.equal(error instanceof SyntaxError, false);
      return true;
    });
    assert.equal(f.calls.includes("kill-pane"), false);
    await writeFile(
      f.manifest.sessionFile,
      `\n${JSON.stringify({ type: "session", id: "hidden-session" })}\n`,
    );
    await assert.rejects(f.tmux.reap(f.manifest));
    assert.equal(f.calls.includes("kill-pane"), false);
  } finally {
    delete process.env.PI_CODING_AGENT_DIR;
    await rm(f.root, { recursive: true, force: true });
  }
});

test("unreadable session refuses dead worker reap", async () => {
  const f = await crashedWorker();
  try {
    const { mkdir } = await import("node:fs/promises");
    await rm(f.manifest.sessionFile);
    await mkdir(f.manifest.sessionFile);
    await assert.rejects(f.tmux.reap(f.manifest), (error) => {
      assert.ok(error instanceof Error);
      assert.equal(error instanceof SyntaxError, false);
      return true;
    });
    assert.equal(f.calls.includes("kill-pane"), false);
    await assert.rejects(readFile(f.store.path("reaped.json")));
  } finally {
    delete process.env.PI_CODING_AGENT_DIR;
    await rm(f.root, { recursive: true, force: true });
  }
});

test("empty session cannot override a live or uncertain worker", async () => {
  const f = await crashedWorker();
  try {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(f.manifest.sessionFile, "");
    (f.tmux as any).inspect = async () => {
      throw new Error("Worker identity is uncertain");
    };
    await assert.rejects(f.tmux.reap(f.manifest));
    (f.tmux as any).inspect = async () => ({
      dead: false,
      placement: f.manifest.placement,
      panePid: 123,
      processToken: "123:fixture",
    });
    await assert.rejects(f.tmux.reap(f.manifest));
    assert.equal(f.calls.includes("kill-pane"), false);
    await assert.rejects(readFile(f.store.path("reaped.json")));
  } finally {
    delete process.env.PI_CODING_AGENT_DIR;
    await rm(f.root, { recursive: true, force: true });
  }
});

test("empty dead session still honors the before-remove callback", async () => {
  const f = await crashedWorker();
  try {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(f.manifest.sessionFile, "");
    let callbacks = 0;
    await assert.rejects(
      f.tmux.reap(f.manifest, undefined, {
        beforeRemove: async () => {
          callbacks++;
          throw new Error("cleanup blocked");
        },
      }),
    );
    assert.equal(callbacks, 1);
    assert.equal(f.calls.includes("kill-pane"), false);
    await assert.rejects(readFile(f.store.path("reaped.json")));
  } finally {
    delete process.env.PI_CODING_AGENT_DIR;
    await rm(f.root, { recursive: true, force: true });
  }
});

test(
  "a crashed worker whose pane was closed by hand reports the real error, and force finishes " +
    "it",
  async () => {
    const f = await crashedWorker();
    try {
      (f.tmux as any).inspect = async () => {
        throw new Error("can't find pane: %1");
      };
      (f.tmux as any).epoch = async () => "1:2";
      (f.tmux as any).run = async (_socket: string, args: string[]) =>
        args[0] === "list-panes" ? "%2\n%3" : "";
      await assert.rejects(f.tmux.reap(f.manifest), Error, "not ENOENT reap-intent.json");
      await f.tmux.reap(f.manifest, undefined, { force: true, reason: "pane closed by hand" });
      const { readFile } = await import("node:fs/promises");
      const tombstone = JSON.parse(await readFile(f.store.path("reaped.json"), "utf8"));
      assert.equal(tombstone.forced, true);
      assert.equal(tombstone.reason, "pane closed by hand");
      await f.tmux.reap(f.manifest);
    } finally {
      delete process.env.PI_CODING_AGENT_DIR;
      await rm(f.root, { recursive: true, force: true });
    }
  },
);

/** The tmux server restarted after the worker crashed. The old server's
 * processes are faked as gone or alive by identity. */
async function afterTmuxRestart(alive: string[]) {
  const f = await crashedWorker();
  f.manifest.panePid = 123;
  f.manifest.paneProcessToken = "123:4";
  (f.tmux as any).inspect = async () => {
    if (await (f.tmux as any).proveRestartedWorkerGone(f.manifest, true))
      return { dead: true, gone: true, placement: f.manifest.placement, panePid: 123 };
    throw new Error("Tmux server identity changed");
  };
  (f.tmux as any).epoch = async () => "9:9";
  (f.tmux as any).run = async (_socket: string, args: string[]) =>
    args[0] === "list-panes" ? "%1" : "";
  (f.tmux as any).proveRestartedWorkerGone = async (manifest: any, socketReplaced: boolean) => {
    const token = manifest.paneProcessToken;
    if (!manifest.panePid || typeof token !== "string") return false;
    if (Number(token.split(":", 1)[0]) !== manifest.panePid) return false;
    return (
      !alive.includes(token) && (socketReplaced || !alive.includes(manifest.placement.serverEpoch))
    );
  };
  return f;
}

test("normal reap preserves the replacement server", async () => {
  const f = await afterTmuxRestart([]);
  try {
    await f.tmux.reap(f.manifest);
    assert.equal(
      f.calls.includes("kill-pane"),
      false,
      "a pane ID on the new server is never touched",
    );
    const { readFile } = await import("node:fs/promises");
    const tombstone = JSON.parse(await readFile(f.store.path("reaped.json"), "utf8"));
    assert.equal(tombstone.placementGone, true);
    assert.notEqual(tombstone.forced, true);
    await f.tmux.reap(f.manifest);
  } finally {
    delete process.env.PI_CODING_AGENT_DIR;
    await rm(f.root, { recursive: true, force: true });
  }
});

test("no-force reap cancels a vanished coordinator's unlaunched child jobs", async () => {
  const f = await afterTmuxRestart([]);
  try {
    await f.job(`job-${"1".repeat(24)}`, false);
    await f.tmux.reap(f.manifest);
    assert.equal(f.calls.includes("kill-pane"), false);
    const cleanup = JSON.parse(await readFile(f.store.path("dead-job-cleanup.json"), "utf8"));
    const receipt = JSON.parse(await readFile(cleanup.artifact, "utf8"));
    assert.equal(receipt.report.jobs[0].status, "cancelled");
  } finally {
    delete process.env.PI_CODING_AGENT_DIR;
    await rm(f.root, { recursive: true, force: true });
  }
});

test("normal reap refuses an initialized store without its job inventory", async () => {
  const f = await afterTmuxRestart([]);
  try {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(f.root, "agent", "state", "background-jobs-v1"), { recursive: true });
    await assert.rejects(f.tmux.reap(f.manifest));
    assert.equal(f.calls.includes("kill-pane"), false);
  } finally {
    delete process.env.PI_CODING_AGENT_DIR;
    await rm(f.root, { recursive: true, force: true });
  }
});

test("normal reap refuses unreadable job metadata", async () => {
  const f = await afterTmuxRestart([]);
  try {
    await f.job(`job-${"2".repeat(24)}`, true);
    const { writeFile } = await import("node:fs/promises");
    await writeFile(
      join(
        f.root,
        "agent",
        "state",
        "background-jobs-v1",
        "jobs",
        `job-${"2".repeat(24)}`,
        "metadata.json",
      ),
      "not-json",
    );
    await assert.rejects(f.tmux.reap(f.manifest));
    assert.equal(f.calls.includes("kill-pane"), false);
  } finally {
    delete process.env.PI_CODING_AGENT_DIR;
    await rm(f.root, { recursive: true, force: true });
  }
});

test("restart recovery refuses reap while the recorded pane process is still alive", async () => {
  for (const alive of [["123:4"]]) {
    const f = await afterTmuxRestart(alive);
    try {
      await assert.rejects(
        f.tmux.reap(f.manifest, undefined, { force: true, reason: "tmux restarted" }),
      );
    } finally {
      delete process.env.PI_CODING_AGENT_DIR;
      await rm(f.root, { recursive: true, force: true });
    }
  }
});

test(
  "force refuses a worker from before a tmux restart without a recorded Pi " + "identity",
  async () => {
    const f = await afterTmuxRestart([]);
    try {
      delete f.manifest.panePid;
      delete f.manifest.paneProcessToken;
      await assert.rejects(
        f.tmux.reap(f.manifest, undefined, { force: true, reason: "tmux restarted" }),
      );
    } finally {
      delete process.env.PI_CODING_AGENT_DIR;
      await rm(f.root, { recursive: true, force: true });
    }
  },
);

test("force reaps when no tmux server answers on the socket anymore", async () => {
  const f = await afterTmuxRestart([]);
  try {
    (f.tmux as any).epoch = async () => {
      throw new Error("no server running");
    };
    await f.tmux.reap(f.manifest, undefined, { force: true, reason: "tmux gone" });
  } finally {
    delete process.env.PI_CODING_AGENT_DIR;
    await rm(f.root, { recursive: true, force: true });
  }
});
