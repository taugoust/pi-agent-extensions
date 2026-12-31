import assert from "node:assert/strict";
import { installAgentSH } from "../sandbox/api.ts";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { TuiWorkerTmux } from "./tui-worker-tmux.ts";
import { terminalFixture } from "../tests/terminal-fixture.ts";
import { TuiWorkerStore } from "./tui-worker-store.ts";
import { TuiWorkerServer } from "./tui-worker-server.ts";
import { BackgroundJobManager } from "../background-job/manager.ts";
import { JobStore } from "../background-job/store.ts";
import { WatchManager } from "../background-job/watch.ts";
import { step as watchStep } from "../background-job/watch-machine.mjs";
import { readWatch, saveWatch } from "../background-job/watch-runner.mjs";
import { TuiNativeManager } from "./tui-native.ts";

test("proven worker exit reaps only its brokered jobs and is idempotent", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "brokered-job-exit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new JobStore(join(root, "jobs"), join(root, "runtime"));
  await store.initialize();
  const ids = ["1", "2"].map((n) => `job-${n.repeat(24)}`);
  for (const [i, id] of ids.entries()) {
    await store.create(
      {
        schemaVersion: 1,
        id,
        command: ":",
        cwd: root,
        shell: "bash",
        createdAt: new Date(0).toISOString(),
        ownerPid: process.pid,
        sessionId: "parent",
        childId: `child-${i}`,
      },
      ":",
      Buffer.alloc(0),
    );
    await store.publishResult(id, {
      schemaVersion: 1,
      status: "completed",
      exitCode: 0,
      finishedAt: new Date(0).toISOString(),
    });
  }
  const launcher = new TuiWorkerTmux();
  t.mock.method(
    launcher as any,
    "jobManager",
    async () => new BackgroundJobManager(store, {} as any),
  );
  const manifest = {
    ownerSessionId: "parent",
    childId: "child-0",
    launchMode: "agentsh-child" as const,
    sessionFile: join(root, "missing-session.jsonl"),
  };
  await launcher.cancelDeadJobs(manifest);
  await launcher.cancelDeadJobs(manifest);
  assert.deepEqual(await store.listIds(), [ids[1]]);
});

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
  const calls: string[] = [];
  const tmux = new TuiWorkerTmux(
    "tmux",
    terminalFixture({
      closePane: async () => {
        calls.push("kill-pane");
      },
    }),
  );
  (tmux as any).inspect = async () => ({ dead: true });
  return { root, manifest, store, tmux, calls };
}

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
      await preserve({ jobs: [], subagents: { groups: [] } });
      return () => {};
    },
    shutdown() {
      shutdowns++;
      dead = true;
    },
  });
  const kills: string[] = [];
  const backend = new TuiWorkerTmux(
    "tmux",
    terminalFixture({
      closePane: async (_server, pane) => {
        kills.push(pane);
      },
    }),
  );
  (backend as any).inspect = async () => ({ dead });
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

test("force does not bypass the required cleanup callback", async () => {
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
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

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
    unit: `pi-job-${id}.service`,
    outputPath: store.path(id, "output.log"),
    viewerSocketPath: join(f.root, "tmux.sock"),
    paneId: "%2",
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

test("#378 dead worker reap revokes its child once after cancelling its jobs", async () => {
  const f = await deadJobFixture(false);
  f.manifest.agentSHChildEnvironment = {
    AGENTSH_CHILD_CAPABILITY: "child",
    AGENTSH_SESSION_ID: "old",
  };
  let revoked = 0;
  const release = installAgentSH({
    getSupervisorState: () => ({ sessionId: "old" }),
    revokeNativeChild: async () => {
      revoked++;
    },
  } as any);
  const native: any = Object.create(TuiNativeManager.prototype);
  native.tmux = f.tmux;
  native.confirmLaunch = () => {};
  native.readRetainedSettlement = () => null;
  native.manifest = () => f.manifest;
  const child: any = { state: "running", spec: {} };
  try {
    await native.workerGone({}, child);
    assert.equal(revoked, 1);
    assert.equal((await f.manager.get(f.id)).status, "cancelled");
    assert.equal((await f.manager.get(f.foreign)).status, "running");
    assert.equal(await f.jobs.exists(f.jobs.jobDir(f.id)), true);
    await f.tmux.reap(f.manifest);
    assert.equal(await f.jobs.exists(f.jobs.jobDir(f.id)), false);
    assert.equal(child.state, "lost");
    assert.equal(revoked, 2);
    assert.ok(f.calls.includes("kill-pane"));
  } finally {
    release();
    delete process.env.PI_CODING_AGENT_DIR;
    await rm(f.root, { recursive: true, force: true });
  }
});

test("an archive refuses a dead unsealed worker without cancelling its jobs", async () => {
  const f = await deadJobFixture(false);
  try {
    await assert.rejects(f.tmux.reap(f.manifest, undefined, { requireSeal: true }));
    assert.equal((await f.manager.get(f.id)).status, "running");
    assert.deepEqual(f.calls, []);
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

test("dead worker cleanup keeps running adopted jobs for explicit cleanup", async () => {
  // No result is published, so the adopted job is still running.
  const f = await deadJobFixture(false);
  try {
    const { processStartToken } = await import("../background-job/tmux.ts");
    const { stat, writeFile } = await import("node:fs/promises");
    const metadata = await f.jobs.readMetadata(f.id);
    const log = f.jobs.path(f.id, "output.log");
    await writeFile(log, "", { flag: "a" });
    const logStat = await stat(log);
    // The observed process is this test, so the adopted job is still running.
    await writeFile(
      f.jobs.path(f.id, "metadata.json"),
      JSON.stringify({
        ...metadata,
        observed: {
          pid: process.pid,
          startToken: await processStartToken(process.pid),
          logPath: log,
          logDevice: logStat.dev,
          logInode: logStat.ino,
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

test("dead worker cleanup drops a finished adopted record without owner actions", async () => {
  const f = await deadJobFixture(true);
  try {
    const { stat, writeFile } = await import("node:fs/promises");
    const metadata = await f.jobs.readMetadata(f.id);
    const log = f.jobs.path(f.id, "output.log");
    const logStat = await stat(log);
    // The observed process is gone, so the adopted job has ended and watches nothing.
    await writeFile(
      f.jobs.path(f.id, "metadata.json"),
      JSON.stringify({
        ...metadata,
        observed: {
          pid: 2147483000,
          startToken: "2147483000:1",
          logPath: log,
          logDevice: logStat.dev,
          logInode: logStat.ino,
        },
      }),
    );
    await f.tmux.reap(f.manifest);
    // The worker's own pane goes; the adopted job's pane and process are never acted on.
    assert.equal(f.calls.includes(`reap:${f.id}`), false);
    assert.equal(f.calls.includes(`cancel:${f.id}`), false);
    assert.equal(await f.jobs.exists(f.jobs.jobDir(f.id)), false);
    // Its output is preserved with the reap evidence before its record goes.
    const cleanup = JSON.parse(await readFile(f.store.path("dead-job-cleanup.json"), "utf8"));
    const receipt: any = JSON.parse(await readFile(cleanup.artifact, "utf8"));
    assert.equal(receipt.report.jobs[0].output, "retained output\n");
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
        sessionId: "$1",
        windowId: "@1",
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
      unit: `pi-job-${paneId}.service`,
      outputPath: f.jobs.path(paneId, "output.log"),
      viewerSocketPath: join(f.root, "tmux.sock"),
      paneId: "%8",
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
    (f.tmux as any).inspect = async () => ({ dead: false });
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

test("normal reap removes only the pane carrying its nonce", async () => {
  for (const state of ["owned", "replacement", "removed"]) {
    const f = await crashedWorker();
    const tmux = (...args: string[]) =>
      execFileSync("tmux", ["-S", join(f.root, "tmux"), ...args], {
        env: { PATH: process.env.PATH, HOME: f.root, TERM: "xterm" },
        encoding: "utf8",
      }).trim();
    try {
      tmux("-f", "/dev/null", "new-session", "-d", "-s", "test", "sleep 60");
      const pane = tmux("split-window", "-d", "-P", "-F", "#{pane_id}", "sleep 60");
      const nonce = f.manifest.placement.ownershipNonce;
      tmux(
        "set-option",
        "-p",
        "-t",
        pane,
        "@pi_tui_worker_nonce",
        state === "owned" ? nonce : "other",
      );
      if (state === "removed") tmux("kill-pane", "-t", pane);
      Object.assign(f.manifest.placement, { socketPath: join(f.root, "tmux"), paneId: pane });
      const calls = join(f.root, "tmux-calls");
      const wrapper = join(f.root, "count-tmux");
      await writeFile(wrapper, `#!/bin/sh\necho call >> '${calls}'\nexec tmux "$@"\n`, {
        mode: 0o700,
      });
      f.tmux = new TuiWorkerTmux(wrapper);
      await f.tmux.reap(f.manifest);
      assert.equal((await readFile(calls, "utf8")).trim().split("\n").length, 1);
      assert.equal(
        tmux("list-panes", "-F", "#{pane_id}").split("\n").includes(pane),
        state === "replacement",
      );
      const tombstone = JSON.parse(await readFile(f.store.path("reaped.json"), "utf8"));
      assert.notEqual(tombstone.forced, true);
      await f.tmux.reap(f.manifest);
    } finally {
      tmux("kill-server");
      delete process.env.PI_CODING_AGENT_DIR;
      await rm(f.root, { recursive: true, force: true });
    }
  }
});

test("no-force reap cancels a vanished coordinator's unlaunched child jobs", async () => {
  const f = await crashedWorker();
  try {
    await f.job(`job-${"1".repeat(24)}`, false);
    await f.tmux.reap(f.manifest);
    const cleanup = JSON.parse(await readFile(f.store.path("dead-job-cleanup.json"), "utf8"));
    const receipt = JSON.parse(await readFile(cleanup.artifact, "utf8"));
    assert.equal(receipt.report.jobs[0].status, "cancelled");
  } finally {
    delete process.env.PI_CODING_AGENT_DIR;
    await rm(f.root, { recursive: true, force: true });
  }
});

test("normal reap refuses an initialized store without its job inventory", async () => {
  const f = await crashedWorker();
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
  const f = await crashedWorker();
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
