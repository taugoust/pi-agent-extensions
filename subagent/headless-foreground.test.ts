import {
  extractToolPresentation,
  extractToolPresentationArguments,
} from "../shared/tool-presentation.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  chmod,
  rm,
  lstat,
  realpath,
  stat,
  statfs,
  symlink,
  unlink,
} from "node:fs/promises";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TuiWorkerStore, atomicPrivateJson, validateWorkerManifest } from "./tui-worker-store.ts";
import { saveOwnedWorktree } from "../shared/subagent-worktrees.ts";
import { HARNESS_READONLY_KEY } from "../shared/harness-readonly.ts";
import { HeadlessForegroundManager } from "./headless-foreground.ts";
import {
  canReuseStopControlRequest,
  resolveStopControlRequest,
} from "./headless-control-machine.ts";
import { BackgroundJobManager } from "../background-job/manager.ts";
import { JobStore } from "../background-job/store.ts";
import { TuiWorkerServer } from "./tui-worker-server.ts";
import { callTuiWorker, workerRequest } from "./tui-worker-client.ts";
import { processIdentity, processIsAlive } from "./tui-worker-tmux.ts";
import { pageHeadlessHistory } from "./headless-foreground.ts";
import { parseTuiWorkerRequest, publicTuiWorkerManifest } from "../shared/tui-worker-protocol.ts";

const identity = {
  protocol: 1,
  requestId: "request-1",
  token: "a".repeat(64),
  ownerSessionId: "owner-session",
  taskId: "subagent-task-" + "1".repeat(24),
  runtimeId: "rpc-" + "2".repeat(24),
  groupId: "subagent-job-" + "3".repeat(24),
  childId: "subagent-child-" + "4".repeat(24),
  attempt: 1,
  workerEpoch: "5".repeat(32),
};

async function scaleLongTimeouts(run: () => Promise<void>) {
  const original = globalThis.setTimeout;
  const delays: number[] = [];
  (globalThis as any).setTimeout = (
    callback: (...args: any[]) => void,
    ms?: number,
    ...args: any[]
  ) => {
    if (typeof ms === "number" && ms >= 30_000) {
      delays.push(ms);
      // Short enough for the suite, long enough that load can't outrun a real cleanup (#580).
      ms /= 10;
    }
    return original(callback, ms, ...args);
  };
  try {
    await run();
  } finally {
    globalThis.setTimeout = original;
  }
  return delays;
}

async function headlessWorktreeFixture(
  upstream: "merged" | "unmerged",
  action: (fixture: {
    root: string;
    checkout: string;
    repo: string;
    branch: string;
    baseCommit: string;
    head: string;
    manager: any;
    child: any;
    group: any;
    manifest: any;
  }) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "headless-root-reap-"));
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  const oldRegistry = (globalThis as any)[HARNESS_READONLY_KEY];
  let manager: any;
  const agentDir = join(root, "agent");
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const repo = join(root, "repo");
    const checkout = join(root, "checkout");
    const branch = "pi/headless-root-reap";
    await mkdir(repo);
    const git = (args: string[], cwd = repo) =>
      execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    git(["init", "-b", "main"]);
    git(["config", "user.name", "Headless fixture"]);
    git(["config", "user.email", "headless-fixture@example.invalid"]);
    await writeFile(join(repo, "tracked.txt"), "base\n");
    git(["add", "."]);
    git(["commit", "-m", "base"]);
    const baseCommit = git(["rev-parse", "HEAD"]).trim();
    git(["worktree", "add", "-b", branch, checkout]);
    await writeFile(join(checkout, "worker.txt"), "worker result\n");
    git(["add", "worker.txt"], checkout);
    git(["commit", "-m", "worker result"], checkout);
    const head = git(["rev-parse", "HEAD"], checkout).trim();
    git(["update-ref", "refs/remotes/origin/main", upstream === "merged" ? head : baseCommit]);
    git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    const commonDir = git(["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim();
    const gitDir = await realpath(
      git(["rev-parse", "--path-format=absolute", "--git-dir"], checkout).trim(),
    );
    const gitStat = await stat(gitDir);
    const gitFs = await statfs(gitDir);
    const checkoutStat = await lstat(checkout);
    const checkoutFs = await statfs(checkout);
    const record = {
      version: 1 as const,
      ownerSessionId: identity.ownerSessionId,
      taskId: identity.taskId,
      childId: identity.childId,
      title: "Headless root fixture",
      repo,
      commonDir,
      path: checkout,
      cwd: checkout,
      branch,
      baseCommit,
      includedChanges: false,
      createdAt: new Date().toISOString(),
      released: false,
      state: "ready" as const,
      physicalIdentity: {
        dev: String(gitStat.dev),
        ino: String(gitStat.ino),
        birthtimeMs: String(gitStat.birthtimeMs),
        fsType: String(gitFs.type),
        gitDir,
      },
      checkoutIdentity: {
        dev: String(checkoutStat.dev),
        ino: String(checkoutStat.ino),
        birthtimeMs: String(checkoutStat.birthtimeMs),
        fsType: String(checkoutFs.type),
      },
    };
    await saveOwnedWorktree(record);
    (globalThis as any)[HARNESS_READONLY_KEY] = {
      protocol: 1,
      subagents: {
        protocol: 1,
        sessionId: identity.ownerSessionId,
        list: async () => ({
          protocol: 1,
          state: "available",
          sessionId: identity.ownerSessionId,
          items: [
            {
              taskId: identity.taskId,
              childId: identity.childId,
              groupId: identity.groupId,
              runtimeId: identity.runtimeId,
              attempt: 1,
              status: "completed",
              reaped: true,
              title: "Headless root fixture",
              lastUpdated: new Date().toISOString(),
              stale: false,
            },
          ],
          lastUpdated: new Date().toISOString(),
          stale: false,
        }),
        sessionSource: async () => ({
          taskId: identity.taskId,
          childId: identity.childId,
          groupId: identity.groupId,
          attempt: 1,
          runtimeId: identity.runtimeId,
          sessionFile: join(root, "session.jsonl"),
          status: "completed",
          reaped: true,
          cwd: checkout,
        }),
      },
    };
    const directory = join(root, "worker");
    new TuiWorkerStore(directory, true);
    manager = new HeadlessForegroundManager(
      root,
      () => "native",
      () => true,
    );
    manager.ensureRuntimeIdentity = async (_manifest: any) => manifest;
    manager.runtimeState = async () => "dead";
    manager.verifyDeadCleanup = async () => {};
    manager.worktreeReapActivity = async () => false;
    manager.observe = async () => {};
    manager.persist = () => {};
    const child: any = {
      taskId: identity.taskId,
      childId: identity.childId,
      attempt: 1,
      directory,
      spec: { task: "Headless root fixture", cwd: checkout, worktreeInfo: { path: checkout } },
      status: "completed",
      started: true,
      reaped: false,
    };
    const group: any = {
      id: identity.groupId,
      owner: identity.ownerSessionId,
      children: [child],
    };
    manager.owner = identity.ownerSessionId;
    manager.groups.set(group.id, group);
    const manifest: any = {
      ...identity,
      processPid: process.pid,
      processToken: "fixture-process",
      runtimePid: process.pid,
      runtimeProcessToken: "fixture-runtime",
    };
    await action({
      root,
      checkout,
      repo,
      branch,
      baseCommit,
      head,
      manager,
      child,
      group,
      manifest,
    });
  } finally {
    await manager?.shutdown(false);
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    if (oldRegistry === undefined) delete (globalThis as any)[HARNESS_READONLY_KEY];
    else (globalThis as any)[HARNESS_READONLY_KEY] = oldRegistry;
    await rm(root, { recursive: true, force: true });
  }
}

test("launchWorker writes intent before reservation and process creation", async () => {
  const root = await mkdtemp(join(tmpdir(), "headless-launch-intent-order-"));
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  const oldLauncher = process.env.PI_TUI_WORKER_LAUNCHER;
  const oldMode = process.env.PI_TUI_WORKER_LAUNCH_MODE;
  const oldMkfifo = process.env.TEST_MKFIFO;
  process.env.TEST_MKFIFO = execFileSync("/bin/sh", ["-c", "command -v mkfifo"], {
    encoding: "utf8",
  }).trim();
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.PI_TUI_WORKER_LAUNCHER = process.execPath;
  process.env.PI_TUI_WORKER_LAUNCH_MODE = "none";
  try {
    for (const boundary of ["unreserved", "reserved"] as const) {
      const reserve = boundary !== "unreserved";
      const directory = join(root, boundary);
      const manager: any = new HeadlessForegroundManager(
        root,
        () => "native",
        () => true,
      );
      const owner = `intent-owner-${boundary}`;
      manager.activate(owner);
      manager.persist = () => {};
      manager.failLaunch = async () => {};
      const child: any = {
        directory,
        taskId: identity.taskId,
        childId: identity.childId,
        attempt: 1,
        spec: { task: "launch intent order", cwd: root },
        status: "queued",
      };
      const group: any = {
        id: identity.groupId,
        owner,
        launchMode: "none",
        children: [child],
      };
      manager.groups.set(group.id, group);
      const originalReserve = manager.reserveLaunchStderr.bind(manager);
      let reservedStderr = false;
      manager.reserveLaunchStderr = (target: any) => {
        const store = new TuiWorkerStore(target.directory);
        assert.doesNotThrow(() => readFileSync(store.path("launch-intent.json")));
        if (!reserve) throw new Error("fixture crash before process reservation");
        const fd = originalReserve(target);
        reservedStderr = true;
        return fd;
      };
      manager.spawnProcess = () => {
        const store = new TuiWorkerStore(directory);
        assert.doesNotThrow(() => readFileSync(store.path("launch-intent.json")));
        assert.doesNotThrow(() => readFileSync(store.path("rpc.stderr.log")));
        throw new Error("fixture crash after process reservation");
      };
      try {
        let launchError: unknown;
        await assert.rejects(manager.launchWorker(group, child), (error) => {
          launchError = error;
          return true;
        });
        const store = new TuiWorkerStore(directory);
        const intent = JSON.parse(await readFile(store.path("launch-intent.json"), "utf8"));
        assert.deepEqual(Object.keys(intent).sort(), [
          "childId",
          "fifoPath",
          "groupId",
          "runtimeId",
          "workerEpoch",
        ]);
        assert.equal(intent.groupId, group.id);
        assert.equal(intent.childId, child.childId);
        assert.match(intent.runtimeId, /^rpc-[a-f0-9]{24}$/);
        assert.match(intent.workerEpoch, /^[a-f0-9]{32}$/);
        assert.equal(intent.fifoPath, new TuiWorkerStore(directory).path("stdin.fifo"));
        assert.equal(
          reservedStderr,
          reserve,
          `${boundary} launch failed at ${String(launchError)}`,
        );
        if (reserve) await readFile(store.path("rpc.stderr.log"));
        manager.reserveLaunchStderr = originalReserve;
        assert.equal(
          manager.fenceUnspawnedLaunch(child),
          boundary === "unreserved",
          boundary === "unreserved"
            ? "intent without a reservation proves spawn was not requested"
            : "reservation without identity remains ambiguous",
        );
      } finally {
        await manager.shutdown(false);
      }
    }
  } finally {
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    if (oldLauncher === undefined) delete process.env.PI_TUI_WORKER_LAUNCHER;
    else process.env.PI_TUI_WORKER_LAUNCHER = oldLauncher;
    if (oldMode === undefined) delete process.env.PI_TUI_WORKER_LAUNCH_MODE;
    else process.env.PI_TUI_WORKER_LAUNCH_MODE = oldMode;
    if (oldMkfifo === undefined) delete process.env.TEST_MKFIFO;
    else process.env.TEST_MKFIFO = oldMkfifo;
    await rm(root, { recursive: true, force: true });
  }
});

test("headless recovery uses saved identity and refuses an ambiguous reservation", async () => {
  const root = await mkdtemp(join(tmpdir(), "headless-launch-intent-recovery-"));
  const manager: any = new HeadlessForegroundManager(
    root,
    () => "native",
    () => true,
  );
  const directory = join(root, "worker");
  await mkdir(directory, { mode: 0o700 });
  const store = new TuiWorkerStore(directory);
  atomicPrivateJson(store.path("launch-intent.json"), {
    groupId: identity.groupId,
    childId: identity.childId,
    runtimeId: identity.runtimeId,
    workerEpoch: "5".repeat(32),
    fifoPath: store.path("stdin.fifo"),
  });
  const child: any = {
    directory,
    taskId: identity.taskId,
    childId: identity.childId,
    attempt: 1,
    spec: { task: "fixture", cwd: root },
  };
  const group: any = { id: identity.groupId, owner: identity.ownerSessionId, children: [child] };
  manager.groups.set(group.id, group);
  try {
    assert.equal(manager.fenceUnspawnedLaunch(child), true);
    assert.equal(manager.fenceUnspawnedLaunch(child), false);
    child.launcherPid = process.pid;
    child.launcherToken = await processIdentity(process.pid);
    assert.equal(await processIsAlive(child.launcherPid, child.launcherToken), true);
    assert.equal(manager.fenceUnspawnedLaunch(child), false);
  } finally {
    await manager.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});

test("launch flights reserve reap until their reducer-owned lifetime settles", async () => {
  const root = await mkdtemp(join(tmpdir(), "headless-launch-flight-"));
  const manager: any = new HeadlessForegroundManager(
    root,
    () => "native",
    () => true,
  );
  manager.owner = identity.ownerSessionId;
  let finish!: (value: unknown) => void;
  const held = new Promise((resolve) => {
    finish = resolve;
  });
  manager.launchImpl = () => held;
  const launched = manager.launch({}, identity.ownerSessionId, root);
  try {
    assert.equal(manager.activeLaunches.size, 1);
    await assert.rejects(manager.prepareReap(identity.ownerSessionId, async () => {}));
    assert.equal(manager.reapReserved, false);
    finish({});
    await launched;
    assert.equal(manager.activeLaunches.size, 0);
    const release = await manager.prepareReap(identity.ownerSessionId, async () => {});
    assert.equal(manager.reapReserved, true);
    release();
    assert.equal(manager.reapReserved, false);
  } finally {
    finish({});
    await launched;
    await rm(root, { recursive: true, force: true });
  }
});

test("headless gated interim turns wait for guidance without failed delivery", async () => {
  const root = await mkdtemp(join(tmpdir(), "headless-interim-gates-"));
  const owner = identity.ownerSessionId;
  const store = new TuiWorkerStore(root, true);
  const manifest: any = {
    ...identity,
    controlSocket: store.path("control.sock"),
    controlToken: identity.token,
    sessionFile: store.path("session.jsonl"),
    execution: "rpc-headless",
    presentation: "headless-foreground",
    processPid: process.pid,
    processToken: `${process.pid}:fixture`,
    fifoPath: store.path("stdin.fifo"),
    foregroundOwner: { pid: process.pid + 1, token: `${process.pid + 1}:fixture` },
    verification: [{ command: "check" }],
    acceptance: ["done"],
  };
  store.writeManifest(manifest);
  const sent: string[] = [];
  const worker = new TuiWorkerServer(store, {
    isIdle: () => true,
    verificationCwd: () => root,
    send(message) {
      sent.push(message);
    },
    abort() {},
    shutdown() {},
  });
  const manager: any = new HeadlessForegroundManager(
    root,
    () => "native",
    () => true,
  );
  manager.activate(owner);
  manifest.foregroundOwner.token = manager.ownerToken;
  const child: any = {
    directory: root,
    taskId: identity.taskId,
    childId: identity.childId,
    attempt: 1,
    spec: { task: "fixture", cwd: root, verification: manifest.verification },
    status: "running",
    started: true,
    workerAlive: true,
  };
  const group: any = { id: identity.groupId, owner, mode: "single", children: [child] };
  manager.groups.set(group.id, group);
  manager.manifest = () => manifest;
  manager.ensureRuntimeIdentity = async () => manifest;
  manager.runtimeState = async () => "alive";
  manager.confirmLaunch = () => {};
  manager.expireLaunch = async () => false;
  manager.recordRuntimeIdentity = async () => manifest;
  manager.deliverEvents = async () => {};
  manager.persist = () => {};
  try {
    await worker.start();
    for (const state of [undefined, "partial", "blocked", "checkpointed", "delivered"]) {
      worker.running(true);
      if (state)
        await worker.outcome({
          version: 1,
          state,
          summary: "fixture outcome",
          acceptance: [{ criterion: "done", status: "passed", evidence: "fixture" }],
          artifacts: [],
          remaining: state === "delivered" ? [] : ["unfinished work"],
          ...(state === "delivered" ? {} : { next_action: "continue with guidance" }),
        });
      worker.settled({ assistant: { content: "turn ended" } });
      await manager.observe(group, child);
      assert.equal(child.status, state === "delivered" ? "failed" : "waiting-input");
      const task = manager.task(group, child);
      if (state === "delivered") {
        assert.equal(typeof child.error, "string");
        assert.equal(store.readState().verification?.status, "unavailable");
      } else {
        assert.equal(task.canPrompt, true);
        assert.equal(child.error, undefined);
        const receipt = await manager.operation(
          {
            operation: "prompt",
            child_id: child.childId,
            message: "continue",
            wait_for_response: false,
          },
          owner,
        );
        assert.equal(receipt.details.accepted, true);
      }
    }
    assert.equal(sent.length, 4);
    for (const stopReason of ["error", "aborted"]) {
      worker.running(true);
      worker.settled({ assistant: { content: "stopped", stopReason } });
      await manager.observe(group, child);
      assert.equal(child.status, stopReason === "error" ? "failed" : "cancelled");
    }
  } finally {
    await worker.close();
    await manager.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});

for (const stopReason of ["stop", "aborted", "error"]) {
  for (const phase of ["active", "queued", "dispatching"]) {
    test(`dead ${phase} run ignores its earlier ${stopReason} report`, async () => {
      const root = await mkdtemp(join(tmpdir(), "headless-crashed-run-"));
      const store = new TuiWorkerStore(root, true);
      const manager: any = new HeadlessForegroundManager(
        root,
        () => "native",
        () => true,
      );
      const manifest: any = {
        ...identity,
        sessionFile: store.path("session.jsonl"),
        controlSocket: store.path("absent.sock"),
        controlToken: identity.token,
        runtimePid: 99999999,
        runtimeProcessToken: "99999999:fixture",
      };
      const report = store.report(1, { assistant: { stopReason } });
      const state = store.readState();
      state.lastReport = report;
      state.active = phase === "active";
      if (phase !== "active")
        state.receipts["model:next-prompt"] = {
          digest: "fixture",
          response: {
            protocol: 1,
            requestId: "next-prompt",
            ok: true,
            receipt: "queued",
            data: { operation: "prompt", status: "queued" },
          },
        };
      if (phase === "dispatching") {
        delete state.receipts["model:next-prompt"].response;
        state.events.push({
          protocol: 1,
          workerEpoch: identity.workerEpoch,
          sequence: 2,
          timestamp: new Date().toISOString(),
          kind: "prompt_queued",
          data: { requestId: "next-prompt" },
        });
      }
      store.writeState(state);
      const child: any = {
        directory: root,
        taskId: identity.taskId,
        childId: identity.childId,
        attempt: 1,
        spec: { task: "fixture", cwd: root },
        status: "running",
        started: true,
        report,
        outcome: { state: "delivered" },
      };
      const group: any = { id: identity.groupId, children: [child] };
      manager.manifest = () => manifest;
      manager.runtimeState = async () => "dead";
      manager.persist = () => {};
      try {
        await manager.observe(group, child);
        assert.equal(child.status, "lost");
        assert.equal(child.workerAlive, false);
        assert.equal(child.report, undefined);
        assert.equal(child.outcome, undefined);
        assert.equal(
          await readFile(report, "utf8")
            .then(JSON.parse)
            .then((value) => value.assistant.stopReason),
          stopReason,
        );
        state.active = false;
        state.receipts = { "model:unrelated-mutation": { digest: "fixture" } };
        store.writeState(state);
        await manager.observe(group, child);
        const expected =
          stopReason === "stop" ? "completed" : stopReason === "aborted" ? "cancelled" : "failed";
        assert.equal(child.status, expected);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }
}

test("crashed headless reap kills leftovers and waits for its job inventory", async () => {
  const root = await mkdtemp(join(tmpdir(), "headless-crash-reap-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  const store = new TuiWorkerStore(root, true);
  const manifest: any = { ...identity, sessionFile: store.path("session.jsonl") };
  await writeFile(manifest.sessionFile, JSON.stringify({ type: "session", id: "crashed" }) + "\n");
  const job = join(root, "agent", "state", "background-jobs-v1", "jobs", `job-${"7".repeat(24)}`);
  await mkdir(job, { recursive: true });
  await writeFile(join(job, "metadata.json"), JSON.stringify({ sessionId: "crashed" }));
  const leftover = spawn(
    process.execPath,
    ["-e", 'process.stdout.write("ready"); setInterval(() => {}, 1000)'],
    {
      env: { ...process.env, PI_SUBAGENT_ID: identity.childId },
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  const exited = once(leftover, "exit");
  await once(leftover.stdout!, "data");
  const manager: any = new HeadlessForegroundManager(
    root,
    () => "native",
    () => true,
  );
  const child: any = {
    directory: root,
    taskId: identity.taskId,
    childId: identity.childId,
    spec: { task: "fixture", cwd: root },
    status: "lost",
    started: true,
  };
  const group: any = { id: identity.groupId, children: [child] };
  manager.ensureRuntimeIdentity = async () => manifest;
  manager.runtimeState = async () => "dead";
  manager.persist = () => {};
  try {
    await assert.rejects(manager.sealAndReap(group, child, manifest));
    const [code, signal] = await Promise.race([
      exited,
      new Promise<never>((_, reject) => {
        const timer = setTimeout(() => reject(new Error("Leftover process survived reap")), 2000);
        timer.unref();
      }),
    ]);
    assert.equal(code, null);
    assert.equal(signal, "SIGKILL");
    await assert.rejects(readFile(store.path("reaped.json")), { code: "ENOENT" });
    await assert.rejects(
      manager.sealAndReap(group, child, manifest, {
        force: true,
        reason: "fixture audit",
      }),
    );
    const jobs = new JobStore(join(root, "agent", "state", "background-jobs-v1"));
    for (const path of [jobs.root, join(jobs.root, "jobs"), job]) await chmod(path, 0o700);
    await writeFile(
      join(job, "metadata.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: `job-${"7".repeat(24)}`,
        sessionId: "crashed",
        ownerPid: 2147483000,
        ownerToken: "2147483000:1",
        command: "fixture",
        cwd: root,
        shell: "/bin/sh",
        createdAt: new Date().toISOString(),
      }),
    );
    await chmod(join(job, "metadata.json"), 0o600);
    await jobs.publishResult(`job-${"7".repeat(24)}`, {
      schemaVersion: 1,
      status: "completed",
      exitCode: 0,
      finishedAt: new Date().toISOString(),
    });
    const state = store.readState();
    state.sealed = true;
    store.writeState(state);
    await assert.rejects(manager.sealAndReap(group, child, manifest));
    state.sealed = false;
    store.writeState(state);
    await manager.sealAndReap(group, child, manifest);
    assert.equal(child.status, "reaped");
    assert.equal(child.reaped, true);
    assert.equal(child.workerAlive, false);
    const tombstone = JSON.parse(await readFile(store.path("reaped.json"), "utf8"));
    assert.equal(tombstone.workerEpoch, manifest.workerEpoch);
  } finally {
    leftover.kill("SIGKILL");
    await exited;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  }
});

test("#469 dead headless reap cancels owned jobs and retains their output", async () => {
  const root = await mkdtemp(join(tmpdir(), "headless-dead-jobs-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  const store = new TuiWorkerStore(root, true);
  const manifest: any = { ...identity, sessionFile: store.path("session.jsonl") };
  await writeFile(manifest.sessionFile, JSON.stringify({ type: "session", id: "dead" }) + "\n");
  const jobs = new JobStore(join(root, "agent", "state", "background-jobs-v1"));
  await jobs.initialize();
  const id = `job-${"7".repeat(24)}`;
  const foreign = `job-${"8".repeat(24)}`;
  const launch = {
    schemaVersion: 1 as const,
    windowId: "@2",
    paneId: "%2",
    panePid: 2147483000,
    paneStartToken: "2147483000:1",
    launchedAt: new Date().toISOString(),
  };
  for (const [jobId, sessionId] of [
    [id, "dead"],
    [foreign, "parent"],
  ]) {
    await jobs.create(
      {
        schemaVersion: 1,
        id: jobId,
        sessionId,
        ownerPid: 2147483000,
        ownerToken: "2147483000:1",
        command: "fixture",
        cwd: root,
        shell: "/bin/sh",
        createdAt: new Date().toISOString(),
      },
      "fixture",
      "",
    );
    await jobs.writeLaunch(jobId, launch);
    await writeFile(jobs.path(jobId, "output.log"), "retained output\n");
  }
  const cancelled: string[] = [];
  const jobManager = new BackgroundJobManager(jobs, {
    async launch() {
      return launch;
    },
    async paneState() {
      return { exists: true, dead: false };
    },
    async capture() {
      return "retained output\n";
    },
    async signal(jobId) {
      cancelled.push(jobId);
      await jobs.publishResult(jobId, {
        schemaVersion: 1,
        status: "cancelled",
        exitCode: null,
        finishedAt: new Date().toISOString(),
      });
    },
    async kill() {},
    async reap() {
      assert.fail("Dead headless cleanup must retain job output");
    },
  });
  const manager: any = new HeadlessForegroundManager(
    root,
    () => "native",
    () => true,
  );
  // Use the real cancellation and ownership logic without a host tmux server.
  const { TuiWorkerTmux } = await import("./tui-worker-tmux.ts");
  const original = (TuiWorkerTmux.prototype as any).jobManager;
  (TuiWorkerTmux.prototype as any).jobManager = async () => jobManager;
  const child: any = {
    directory: root,
    taskId: identity.taskId,
    childId: identity.childId,
    spec: { task: "fixture", cwd: root },
    status: "lost",
    started: true,
  };
  const group: any = { id: identity.groupId, children: [child] };
  manager.ensureRuntimeIdentity = async () => manifest;
  manager.runtimeState = async () => "dead";
  manager.persist = () => {};
  try {
    await manager.sealAndReap(group, child, manifest);
    assert.equal(child.status, "reaped");
    assert.deepEqual(cancelled, [id]);
    assert.equal((await jobManager.get(id)).status, "cancelled");
    assert.equal((await jobManager.get(foreign)).status, "running");
    assert.equal(await readFile(jobs.path(id, "output.log"), "utf8"), "retained output\n");
  } finally {
    (TuiWorkerTmux.prototype as any).jobManager = original;
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("headless owner waits for reload and rejects concurrent owners", async () => {
  const root = await mkdtemp(join(tmpdir(), "headless-owner-reload-"));
  const make = () =>
    new HeadlessForegroundManager(
      root,
      () => "native",
      () => true,
    );
  const previous: any = make();
  const replacement: any = make();
  let release!: () => void;
  try {
    await previous.activate("owner");
    await assert.rejects(async () => replacement.activate("owner"));
    previous.concurrencyTransition({
      type: "serial-enqueued",
      handle: new Promise<void>((resolve) => {
        release = resolve;
      }),
    });
    const closing = previous.shutdown(false);
    let activated = false;
    const takingOver = Promise.resolve(replacement.activate("owner")).then(() => {
      activated = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(activated, false);
    release();
    await closing;
    await takingOver;
    assert.equal(activated, true);
    assert.equal(JSON.parse(await readFile(replacement.ownerLock, "utf8")).pid, process.pid);
    await previous.shutdown(false);
    assert.equal(JSON.parse(await readFile(replacement.ownerLock, "utf8")).pid, process.pid);
  } finally {
    release?.();
    await previous.shutdown(false);
    await replacement.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});

test("headless owner handover times out without stealing the closing owner's lock", async () => {
  const root = await mkdtemp(join(tmpdir(), "headless-owner-timeout-"));
  const previous: any = new HeadlessForegroundManager(
    root,
    () => "native",
    () => true,
  );
  const replacement: any = new HeadlessForegroundManager(
    root,
    () => "native",
    () => true,
  );
  let release!: () => void;
  try {
    await previous.activate("owner");
    previous.concurrencyTransition({
      type: "serial-enqueued",
      handle: new Promise<void>((resolve) => {
        release = resolve;
      }),
    });
    const closing = previous.shutdown(false);
    replacement.ownerHandoverTimeoutMs = 10;
    await assert.rejects(async () => replacement.activate("owner"));
    assert.equal(replacement.ownerLock, undefined);
    assert.equal(JSON.parse(await readFile(previous.ownerLock, "utf8")).pid, process.pid);
    release();
    await closing;
    await replacement.activate("owner");
  } finally {
    release?.();
    await previous.shutdown(false);
    await replacement.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});

test("headless stop retries reuse only the exact logical operation identity", () => {
  const existing = {
    sourceDigest: "a".repeat(64),
    requestId: "cleanup-cancel-1:" + "b".repeat(24),
    workerEpoch: "c".repeat(32),
    attempt: 2,
  };
  assert.equal(
    canReuseStopControlRequest(
      existing,
      existing.sourceDigest,
      existing.workerEpoch,
      existing.attempt,
    ),
    true,
  );
  assert.equal(
    canReuseStopControlRequest(existing, "d".repeat(64), existing.workerEpoch, existing.attempt),
    false,
    "a later stop with no stable user request must not replay a prior cancellation",
  );
  assert.equal(
    canReuseStopControlRequest(existing, existing.sourceDigest, "e".repeat(32), existing.attempt),
    false,
  );
  assert.equal(
    canReuseStopControlRequest(existing, existing.sourceDigest, existing.workerEpoch, 3),
    false,
  );
  const settled = { ...existing, settled: true };
  assert.equal(
    canReuseStopControlRequest(settled, settled.sourceDigest, settled.workerEpoch, settled.attempt),
    false,
    "a new no-ID stop after the prior stop settles gets a fresh logical request",
  );
  assert.equal(
    canReuseStopControlRequest(
      settled,
      settled.sourceDigest,
      settled.workerEpoch,
      settled.attempt,
      true,
    ),
    true,
    "an explicit stable parent request ID still replays after settlement",
  );
  const retry = resolveStopControlRequest({
    existing,
    childId: "child",
    workerEpoch: existing.workerEpoch,
    attempt: existing.attempt,
    freshRequestDigest: "d".repeat(64),
  });
  assert.equal(retry.reused, true, "uncertain retries retain the original logical stop identity");
  assert.equal(retry.requestId, existing.requestId);
  const nextStop = resolveStopControlRequest({
    existing: settled,
    childId: "child",
    workerEpoch: settled.workerEpoch,
    attempt: settled.attempt,
    freshRequestDigest: "e".repeat(64),
  });
  assert.equal(nextStop.reused, false);
  assert.equal(nextStop.sourceDigest, "e".repeat(64));
  assert.notEqual(nextStop.requestId, settled.requestId);
});

test("headless stop identity survives parent restart and advances after a new prompt", async () => {
  const root = await mkdtemp(join(tmpdir(), "hs-"));
  const owner = "headless-stop-owner";
  const directory = join(root, "workers", "a".repeat(24));
  const store = new TuiWorkerStore(directory, true);
  const token = (await processIdentity(process.pid))!;
  const foregroundOwnerToken = `${process.pid + 1}:fixture`;
  const manifest: any = {
    protocol: 1,
    ownerSessionId: owner,
    taskId: identity.taskId,
    runtimeId: identity.runtimeId,
    groupId: identity.groupId,
    childId: identity.childId,
    attempt: 1,
    workerEpoch: "5".repeat(32),
    controlToken: "a".repeat(64),
    controlSocket: store.path("control.sock"),
    sessionFile: store.path("session.jsonl"),
    execution: "rpc-headless",
    presentation: "headless-foreground",
    processPid: process.pid,
    processToken: token,
    runtimePid: process.pid,
    runtimeProcessToken: token,
    fifoPath: store.path("stdin.fifo"),
    foregroundOwner: { pid: process.pid + 1, token: foregroundOwnerToken },
  };
  store.writeManifest(manifest);
  let worker: TuiWorkerServer;
  let aborts = 0;
  const adapter = {
    isIdle: () => true,
    send() {},
    abort() {
      aborts++;
      worker?.settled({ assistant: { stopReason: "aborted" } });
    },
    shutdown() {},
  };
  worker = new TuiWorkerServer(store, adapter);
  const makeManager = async () => {
    const manager: any = new HeadlessForegroundManager(
      root,
      () => "native",
      () => true,
      16,
    );
    manager.observe = async (_group: any, child: any) => {
      child.status = "cancelled";
      child.workerAlive = true;
    };
    manager.refresh = async () => {};
    await manager.activate(owner);
    return manager;
  };
  const child: any = {
    taskId: identity.taskId,
    childId: identity.childId,
    attempt: 1,
    directory,
    spec: { task: "stop identity fixture", cwd: root },
    status: "running",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    started: true,
    reaped: false,
    ownerToken: token,
    operatorCapability: "f".repeat(64),
    workerAlive: true,
  };
  const group: any = {
    version: 1,
    id: identity.groupId,
    owner,
    ownerToken: foregroundOwnerToken,
    createdAt: new Date().toISOString(),
    mode: "single",
    cancelled: false,
    children: [child],
  };
  let firstRequestId: string | undefined;
  let secondRequestId: string | undefined;
  let manager: any;
  try {
    await worker.start();
    const originalHandle = worker.handle.bind(worker);
    let loseFirstCancelResponse = true;
    worker.handle = async (request: any) => {
      const response = await originalHandle(request);
      if (request.operation === "cancel" && loseFirstCancelResponse) {
        loseFirstCancelResponse = false;
        for (const socket of (worker as any).sockets as Set<any>) socket.destroy();
      }
      return response;
    };
    manager = await makeManager();
    manager.groups.set(group.id, group);
    manager.persist(group);
    await assert.rejects(manager.stopGroup(group));
    firstRequestId = group.children[0].stopControlRequest?.requestId;
    assert.match(firstRequestId ?? "", /^cleanup-cancel-1:[a-f0-9]{24}$/);
    assert.equal(group.children[0].stopControlRequest?.settled, false);
    await manager.shutdown(false);

    manager = await makeManager();
    let resumedGroup = manager.groups.get(group.id);
    assert.ok(resumedGroup, "parent reload restores the pending stop ID");
    assert.equal(resumedGroup.children[0].stopControlRequest.requestId, firstRequestId);
    await manager.stopGroup(resumedGroup);
    assert.equal(resumedGroup.children[0].stopControlRequest.requestId, firstRequestId);
    assert.equal(
      resumedGroup.children[0].stopControlRequest.settled,
      true,
      JSON.stringify({
        childStatus: resumedGroup.children[0].status,
        stop: resumedGroup.children[0].stopControlRequest,
        aborts,
        cleanup: store.readState(false).cleanupSequences,
        receipts: store.readState(false).cleanupReceipts,
      }),
    );
    assert.equal(aborts, 1, "the parent retry replays the original cancellation receipt");

    assert.equal(worker.explicitInput(true), true, "a deliberate new turn is admitted");
    resumedGroup.cancelled = false;
    resumedGroup.children[0].status = "running";
    await manager.stopGroup(resumedGroup);
    secondRequestId = resumedGroup.children[0].stopControlRequest.requestId;
    assert.notEqual(secondRequestId, firstRequestId);
    assert.equal(secondRequestId?.match(/-([0-9]+):/)?.[1], "2");
    assert.equal(aborts, 2, "the later stop cancels the later worker turn");
  } finally {
    await manager?.shutdown(false);
    await worker.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("headless stale stop ID stays fenced after another client advances cleanup", async () => {
  const root = await mkdtemp(join(tmpdir(), "headless-stop-stale-id-"));
  const owner = "headless-stop-owner";
  const directory = join(root, "workers", "b".repeat(24));
  const store = new TuiWorkerStore(directory, true);
  const token = (await processIdentity(process.pid))!;
  const foregroundOwnerToken = `${process.pid + 1}:fixture`;
  const manifest: any = {
    protocol: 1,
    ownerSessionId: owner,
    taskId: identity.taskId,
    runtimeId: identity.runtimeId,
    groupId: identity.groupId,
    childId: identity.childId,
    attempt: 1,
    workerEpoch: "6".repeat(32),
    controlToken: "a".repeat(64),
    controlSocket: store.path("control.sock"),
    sessionFile: store.path("session.jsonl"),
    execution: "rpc-headless",
    presentation: "headless-foreground",
    processPid: process.pid,
    processToken: token,
    runtimePid: process.pid,
    runtimeProcessToken: token,
    fifoPath: store.path("stdin.fifo"),
    foregroundOwner: { pid: process.pid + 1, token: foregroundOwnerToken },
  };
  store.writeManifest(manifest);
  let worker: TuiWorkerServer;
  let aborts = 0;
  worker = new TuiWorkerServer(store, {
    isIdle: () => true,
    send() {},
    abort() {
      aborts++;
      worker.settled({ assistant: { stopReason: "aborted" } });
    },
    shutdown() {},
  });
  const manager: any = new HeadlessForegroundManager(
    root,
    () => "native",
    () => true,
    16,
  );
  const child: any = {
    taskId: identity.taskId,
    childId: identity.childId,
    attempt: 1,
    directory,
    spec: { task: "stale stop identity fixture", cwd: root },
    status: "running",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    started: true,
    reaped: false,
    ownerToken: foregroundOwnerToken,
    operatorCapability: "f".repeat(64),
    workerAlive: true,
    stopControlRequest: {
      sourceDigest: "c".repeat(64),
      requestId: workerRequest(manifest, { operation: "cancel" }, "parent-stop-before-other-client")
        .requestId,
      workerEpoch: manifest.workerEpoch,
      attempt: 1,
      settled: false,
    },
  };
  const group: any = {
    version: 1,
    id: identity.groupId,
    owner,
    ownerToken: foregroundOwnerToken,
    createdAt: new Date().toISOString(),
    mode: "single",
    cancelled: false,
    children: [child],
  };
  try {
    await worker.start();
    const external = await callTuiWorker(
      manifest,
      { operation: "cancel" },
      {
        requestId: "other-authenticated-client",
      },
    );
    assert.equal(external.ok, true, JSON.stringify(external));
    assert.equal(worker.state.cleanupSequences?.cancel, 1);
    assert.equal(aborts, 1);
    assert.equal(worker.explicitInput(true), true);
    const staleRequestId = child.stopControlRequest.requestId;
    manager.groups.set(group.id, group);
    manager.owner = owner;
    manager.persist(group);
    for (let retry = 0; retry < 2; retry++) {
      child.status = "running";
      await assert.rejects(manager.stopGroup(group));
      assert.equal(child.stopControlRequest.requestId, staleRequestId);
      assert.equal(child.stopControlRequest.settled, false);
      assert.equal(worker.state.active, true, "stale retry must not cancel the later turn");
      assert.equal(aborts, 1, "stale retry must not repeat cancellation");
    }
  } finally {
    await manager.shutdown(false);
    await worker.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("headless owner root is shared across linked harness and worker worktrees", async () => {
  const base = await mkdtemp(join(tmpdir(), "headless-linked-worktrees-"));
  const repository = join(base, "repository");
  const harness = join(base, "harness");
  const worker = join(base, "worker");
  const root = join(base, "external-state");
  await mkdir(repository);
  const git = (...args: string[]) => execFileSync("git", ["-C", repository, ...args]);
  git("init", "--quiet");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--quiet",
    "--allow-empty",
    "-m",
    "initial",
  );
  git("worktree", "add", "--quiet", "--detach", harness);
  git("worktree", "add", "--quiet", "--detach", worker);
  const cwd = process.cwd();
  let first: HeadlessForegroundManager | undefined;
  let next: HeadlessForegroundManager | undefined;
  try {
    process.chdir(harness);
    first = new HeadlessForegroundManager(
      root,
      () => "cancel",
      () => true,
    );
    await first.activate("linked-owner");
    const lock = (first as any).ownerLock;
    process.chdir(worker);
    next = new HeadlessForegroundManager(
      root,
      () => "cancel",
      () => true,
    );
    await assert.rejects(async () => next!.activate("linked-owner"));
    await first.shutdown(false);
    await next.activate("linked-owner");
    assert.equal((next as any).ownerLock, lock);
    assert.equal(JSON.parse(await readFile(lock, "utf8")).pid, process.pid);
  } finally {
    process.chdir(cwd);
    await first?.shutdown(false);
    await next?.shutdown(false);
    await rm(base, { recursive: true, force: true });
  }
});

test("headless owner activation is idempotent for the same manager", async () => {
  const root = await mkdtemp(join(tmpdir(), "headless-owner-idempotent-"));
  const manager: any = new HeadlessForegroundManager(
    root,
    () => "native",
    () => true,
  );
  try {
    await manager.activate("owner");
    const timer = manager.observerTimer;
    await manager.activate("owner");
    assert.equal(manager.observerTimer, timer);
  } finally {
    await manager.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});

test("headless owner reclaims a stale self-lock", async () => {
  const root = await mkdtemp(join(tmpdir(), "headless-owner-stale-self-"));
  const manager: any = new HeadlessForegroundManager(
    root,
    () => "native",
    () => true,
  );
  const { createHash } = await import("node:crypto");
  const lock = join(
    root,
    `headless-owner-${createHash("sha256").update("owner").digest("hex").slice(0, 32)}.lock`,
  );
  await writeFile(
    lock,
    JSON.stringify({ pid: process.pid, token: manager.processToken(process.pid) }),
    { mode: 0o600 },
  );
  try {
    await manager.activate("owner");
    assert.equal(manager.ownerLock, lock);
  } finally {
    await manager.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});

test("headless owner refuses another live process identity", async () => {
  const root = await mkdtemp(join(tmpdir(), "headless-owner-foreign-"));
  const manager: any = new HeadlessForegroundManager(
    root,
    () => "native",
    () => true,
  );
  manager.processToken = () => "fixture-token";
  const { createHash } = await import("node:crypto");
  const lock = join(
    root,
    `headless-owner-${createHash("sha256").update("owner").digest("hex").slice(0, 32)}.lock`,
  );
  const record = JSON.stringify({ pid: process.pid + 1, token: "fixture-token" });
  await writeFile(lock, record, { mode: 0o600 });
  try {
    await assert.rejects(async () => manager.activate("owner"));
    assert.equal(await readFile(lock, "utf8"), record);
  } finally {
    await manager.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});

test("headless shutdown survives a child reap failure and releases its lock", async () => {
  const root = await mkdtemp(join(tmpdir(), "headless-shutdown-reap-"));
  const manager: any = new HeadlessForegroundManager(
    root,
    () => "native",
    () => true,
  );
  const owner = "shutdown-owner";
  manager.activate(owner);
  const lock = manager.ownerLock;
  const children: any[] = [1, 2].map((number) => ({
    childId: `subagent-child-${String(number).repeat(24)}`,
    status: "completed",
    started: true,
  }));
  const group: any = { id: identity.groupId, owner, children };
  manager.groups.set(group.id, group);
  manager.manifest = () => ({});
  manager.persist = () => {};
  const reaps: string[] = [];
  manager.sealAndReap = async (_group: any, child: any) => {
    reaps.push(child.childId);
    if (child === children[0]) throw new Error("fixture cleanup refusal");
    child.reaped = true;
  };
  try {
    await manager.shutdown(true);
    assert.deepEqual(
      reaps,
      children.map((child) => child.childId),
    );
    assert.equal(typeof children[0].error, "string");
    assert.equal(children[1].reaped, true);
    await assert.rejects(readFile(lock), { code: "ENOENT" });
    manager.activate(owner);
    await manager.shutdown(false);
  } finally {
    await manager.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});

test("headless reap RPC budget includes configured verification and job cleanup", async () => {
  const root = await mkdtemp(join(tmpdir(), "headless-reap-budget-"));
  const cwd = join(root, "workspace");
  await mkdir(cwd);
  const store = new TuiWorkerStore(root, true);
  const manifest: any = {
    ...identity,
    controlSocket: store.path("control.sock"),
    controlToken: identity.token,
    sessionFile: store.path("session.jsonl"),
    execution: "rpc-headless",
    presentation: "headless-foreground",
    processPid: process.pid,
    processToken: `${process.pid}:fixture`,
    runtimePid: process.pid,
    runtimeProcessToken: `${process.pid}:fixture`,
    fifoPath: store.path("stdin.fifo"),
    foregroundOwner: { pid: process.pid + 1, token: `${process.pid + 1}:fixture` },
    verification: [
      { command: "first gate", timeoutMs: 5_000 },
      { command: "second gate", timeoutMs: 5_000 },
    ],
  };
  store.writeManifest(manifest);
  let stopped = false;
  let verificationStarts = 0;
  let cleanupFinished = false;
  const jobId = `job-${"6".repeat(24)}`;
  const verificationJobs = {
    async start() {
      verificationStarts++;
      return { details: { job_id: jobId } };
    },
    async resolve() {
      return jobId;
    },
    async attest() {
      return true;
    },
    async execute() {
      return {
        details: {
          job_id: jobId,
          status: "completed",
          exit_code: 0,
          streams: { available: true, stdout: "passed\\n", stderr: "" },
        },
      };
    },
  };
  const server = new TuiWorkerServer(store, {
    isIdle: () => true,
    verificationCwd: () => cwd,
    verificationJobs: () => verificationJobs,
    send() {},
    abort() {},
    recursiveCleanup: true,
    async prepareJobReap(preserve) {
      await new Promise((resolve) => setTimeout(resolve, 350));
      cleanupFinished = true;
      await preserve({ jobs: [], subagents: { groups: [] } });
      return () => {};
    },
    shutdown() {
      stopped = true;
    },
  });
  const manager: any = new HeadlessForegroundManager(
    root,
    () => "native",
    () => true,
  );
  const child: any = {
    directory: root,
    taskId: identity.taskId,
    childId: identity.childId,
    attempt: 1,
    spec: { task: "fixture" },
    status: "completed",
    reaped: false,
    workerAlive: true,
  };
  const group: any = { owner: identity.ownerSessionId, children: [child] };
  manager.ensureRuntimeIdentity = async () => manifest;
  manager.runtimeState = async () => (stopped ? "dead" : "alive");
  manager.verifyCleanupProof = () => {};
  manager.persist = () => {};
  try {
    await server.start();
    const delays = await scaleLongTimeouts(async () => {
      await manager.sealAndReap(group, child, manifest);
    });
    const expectedBudget = 90_000;
    // Capability inspection and cleanup use the same configured RPC budget.
    assert.deepEqual(new Set(delays), new Set([expectedBudget]));
    assert.equal(cleanupFinished, true);
    assert.equal(verificationStarts, manifest.verification.length);
    assert.equal(child.reaped, true);
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "foreground retained tool pairing preserves canonical typed metadata and raw " + "text",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "foreground-presentation-"));
    const manager: any = new HeadlessForegroundManager(
      root,
      () => "native",
      () => true,
    );
    const command =
      "cd /home/theo/.worktrees/paseo/web-plugin-surface-focus && " +
      "node .dev/verify-accounts.cjs > .dev/repaired-browser.log 2>&1";
    const args = {
      action: "start",
      command,
      name: "Ready repaired Accounts repeat proof",
      token: "PRIVATE",
    };
    const result = {
      content: [
        {
          type: "text",
          text: "job-2083c71f9e35e537555f2506  Running  0s  Ready repaired Accounts repeat proof",
        },
      ],
      details: {
        job_id: "job-2083c71f9e35e537555f2506",
        status: "running",
        action: "start",
        command,
        name: args.name,
        sessionFile: "/private/session",
      },
    };
    const child = { directory: root, updatedAt: "2026-01-01T00:00:00.000Z" };
    const rows = [
      {
        id: "call",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "call-safe", name: "background_job", arguments: args }],
        },
      },
      {
        id: "result",
        message: {
          role: "toolResult",
          toolCallId: "call-safe",
          toolName: "background_job",
          ...result,
        },
      },
      {
        id: "unpaired",
        message: {
          role: "toolResult",
          toolCallId: "different-id",
          toolName: "background_job",
          ...result,
          isError: true,
        },
      },
      {
        id: "unknown",
        message: {
          role: "toolResult",
          toolCallId: "unknown-id",
          toolName: "unknown",
          content: JSON.stringify(result),
        },
      },
    ];
    try {
      await chmod(root, 0o700);
      await writeFile(
        join(root, "session.jsonl"),
        rows.map((row) => JSON.stringify({ type: "message", ...row })).join("\n") + "\n",
        { mode: 0o600 },
      );
      const history = manager.readHistory(child).messages;
      assert.deepEqual(
        manager.readMessages(child, true),
        manager.readMessages(child, false),
        "foreground live/history projection differs",
      );
      const call = history.find((m: any) => m.toolPhase === "call");
      const completed = history.find((m: any) => m.id === "result");
      assert.equal(call.status, "completed");
      assert.equal(call.toolCallId, "call-safe");
      assert.deepEqual(call.arguments, extractToolPresentationArguments("background_job", args));
      assert.deepEqual(completed.arguments, call.arguments);
      assert.equal(completed.toolPhase, "result");
      assert.deepEqual(
        completed.toolPresentation,
        extractToolPresentation("background_job", result),
      );
      assert.equal(completed.resultFormat, "text");
      assert.equal(completed.text, result.content[0].text);
      assert.equal(history.find((m: any) => m.id === "unpaired").arguments, undefined);
      assert.equal(history.find((m: any) => m.id === "unpaired").status, "failed");
      assert.equal(history.find((m: any) => m.id === "unknown").toolPresentation, undefined);
      assert.equal(history.find((m: any) => m.id === "unknown").text, JSON.stringify(result));
      // The exact same call id in another child cannot inherit this child's arguments.
      const other = join(root, "other");
      await mkdir(other, { mode: 0o700 });
      await writeFile(
        join(other, "session.jsonl"),
        JSON.stringify({ type: "message", ...rows[1] }) + "\n",
        { mode: 0o600 },
      );
      assert.equal(
        manager.readHistory({ ...child, directory: other }).messages[0].arguments,
        undefined,
      );
      // Old snapshots lack authoritative call IDs; no phase/status is guessed from prose.
      await writeFile(
        join(root, "session.jsonl"),
        JSON.stringify({
          type: "message",
          message: { role: "toolResult", toolName: "background_job", content: "running" },
        }) + "\n",
      );
      const old = manager.readHistory(child).messages[0];
      assert.equal(old.text, "running");
      assert.equal(old.toolPhase, undefined);
      assert.equal(old.status, undefined);
      assert.equal(old.resultFormat, undefined);
      assert.equal(old.toolPresentation, undefined);
    } finally {
      await manager.shutdown(false);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "headless optional cleanup runs after verified job sealing and retains blocked workers for " +
    "retry",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "headless-optional-worktree-"));
    const directory = join(root, "worker");
    new TuiWorkerStore(directory, true);
    const manager: any = new HeadlessForegroundManager(
      root,
      () => "native",
      () => true,
    );
    const child: any = {
      directory,
      spec: { task: "fixture", cwd: root, worktreeInfo: { path: root } },
      status: "completed",
      reaped: false,
      cleanupWorktreeRequested: true,
      attempt: 1,
    };
    const manifest: any = {
      ...identity,
      processPid: 123,
      processToken: "fixture:123",
      runtimePid: 124,
      runtimeProcessToken: "fixture:124",
    };
    const group: any = { owner: "fixture", children: [child] };
    let sealed = false,
      blocked = true,
      cleanups = 0,
      mergedRootPolicy = false;
    manager.ensureRuntimeIdentity = async () => manifest;
    manager.runtimeState = async () => "dead";
    manager.verifyCleanupProof = () => {
      sealed = true;
    };
    manager.reconcileWorktrees = async (_group: any, _child: any, options: any) => {
      assert.equal(sealed, true);
      mergedRootPolicy = options.mergedRootPolicy;
      cleanups++;
      if (blocked) throw new Error("Worker cleanup metadata persistence failed");
    };
    manager.persist = () => {};
    try {
      await assert.rejects(manager.sealAndReap(group, child, manifest));
      assert.equal(child.reaped, false);
      assert.equal(mergedRootPolicy, true);
      await assert.rejects(readFile(join(directory, "reaped.json")), { code: "ENOENT" });
      blocked = false;
      await manager.sealAndReap(group, child, manifest);
      assert.equal(child.reaped, true);
      assert.equal(cleanups, 2);
      await manager.sealAndReap(group, child, manifest);
      assert.equal(cleanups, 3, "closed records still reconcile retained cleanup intent on retry");
    } finally {
      await manager.shutdown(false);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("plain headless reap keeps dirty files and retires the worker", async () => {
  await headlessWorktreeFixture("unmerged", async (fixture) => {
    const changed = join(fixture.checkout, "partial-change.txt");
    await writeFile(changed, "keep this change\n");
    fixture.manager.manifest = () => fixture.manifest;
    const result = await fixture.manager.operation(
      { operation: "reap", job_id: fixture.group.id },
      identity.ownerSessionId,
    );
    assert.equal(result.details.worktree_cleanup[0].retainedWorktrees[0].path, fixture.checkout);
    assert.ok(result.content[0].text.includes("partial-change.txt"));
    assert.equal(await readFile(changed, "utf8"), "keep this change\n");
    assert.equal((await lstat(fixture.checkout)).isDirectory(), true);
    assert.equal(
      execFileSync("git", ["rev-parse", `refs/heads/${fixture.branch}`], {
        cwd: fixture.repo,
        encoding: "utf8",
      }).trim(),
      fixture.head,
    );
    assert.equal(fixture.child.reaped, true);
  });
});

test("#699 a long headless reap returns after its wait and notifies when done", async () => {
  await headlessWorktreeFixture("merged", async (fixture) => {
    fixture.child.spec.cleanupWorktreesOnReap = true;
    let releaseCleanup!: () => void;
    let cleanupStarted!: () => void;
    const started = new Promise<void>((resolve) => (cleanupStarted = resolve));
    const blocked = new Promise<void>((resolve) => (releaseCleanup = resolve));
    const notices: any[] = [];
    let noticeReceived!: () => void;
    const noticed = new Promise<void>((resolve) => (noticeReceived = resolve));
    fixture.manager.notify = (notice: any) => {
      notices.push(notice);
      noticeReceived();
      return true;
    };
    fixture.manager.manifest = () => fixture.manifest;
    fixture.manager.sealAndReap = async () => {
      cleanupStarted();
      await blocked;
      fixture.child.reaped = true;
    };
    try {
      fixture.manager.reapWaitMs = 20;
      const pending = fixture.manager.operation(
        { operation: "reap", job_id: fixture.group.id, cleanup_worktree: true },
        identity.ownerSessionId,
      );
      await Promise.race([
        started,
        pending.then((result: any) => {
          throw new Error(`Cleanup did not reach its gate. ${JSON.stringify(result)}`);
        }),
      ]);
      // The cleanup stays blocked, yet the reap call returns after its wait.
      const response = await Promise.race([
        pending,
        new Promise((resolve) => setTimeout(() => resolve(undefined), 5_000)),
      ]);
      assert.equal(response?.details.reap_running, true);
      const attempt = fixture.child.attempt;
      await assert.rejects(
        fixture.manager.operation(
          { operation: "resume", task_id: fixture.child.taskId },
          identity.ownerSessionId,
        ),
      );
      await assert.rejects(
        fixture.manager.operation(
          { operation: "prompt", task_id: fixture.child.taskId },
          identity.ownerSessionId,
        ),
      );
      assert.equal(fixture.child.attempt, attempt);
      const listed = await fixture.manager.operation(
        { operation: "list" },
        identity.ownerSessionId,
      );
      assert.equal(listed.details.tasks[0].status, "completed");
      releaseCleanup();
      await Promise.allSettled([...fixture.manager.reapFlights.values()]);
      await noticed;
      assert.equal(notices.length, 1);
      assert.equal(notices[0].job_id, fixture.group.id);
      assert.equal(notices[0].wake_parent, true);
    } finally {
      releaseCleanup();
    }
  });
});
test("headless owned-root reap removes a clean merged checkout and branch", async () => {
  await headlessWorktreeFixture("merged", async (fixture) => {
    await fixture.manager.sealAndReap(fixture.group, fixture.child, fixture.manifest);
    assert.ok(fixture.child.worktreeCleanup.removed.includes(fixture.checkout));
    await assert.rejects(lstat(fixture.checkout), { code: "ENOENT" });
    assert.throws(() =>
      execFileSync("git", ["show-ref", "--verify", `refs/heads/${fixture.branch}`], {
        cwd: fixture.repo,
        encoding: "utf8",
      }),
    );
    assert.equal(fixture.child.reaped, true);
  });
});

test("headless owned-root reap retains and reports a clean unmerged checkout", async () => {
  await headlessWorktreeFixture("unmerged", async (fixture) => {
    await fixture.manager.sealAndReap(fixture.group, fixture.child, fixture.manifest);
    const retained = fixture.child.worktreeCleanup.retainedWorktrees.find(
      (row: any) => row.path === fixture.checkout,
    );
    assert.ok(retained?.reason);
    assert.equal((await lstat(fixture.checkout)).isDirectory(), true);
    assert.equal(
      execFileSync("git", ["rev-parse", `refs/heads/${fixture.branch}`], {
        cwd: fixture.repo,
        encoding: "utf8",
      }).trim(),
      fixture.head,
    );
    assert.equal(fixture.child.reaped, true);
    const release = await fixture.manager.prepareReap(identity.ownerSessionId, async () => {});
    release();
    assert.ok(
      fixture.child.worktreeCleanup.retainedWorktrees.some(
        (row: any) => row.path === fixture.checkout && row.reason,
      ),
    );
  });
});

test("headless retained-root force retry audits dirty work without deleting it", async () => {
  await headlessWorktreeFixture("unmerged", async (fixture) => {
    await fixture.manager.sealAndReap(fixture.group, fixture.child, fixture.manifest);
    const changed = join(fixture.checkout, "late-dirty-change.txt");
    await writeFile(changed, "preserve retained work\n");
    const release = await fixture.manager.prepareReap(identity.ownerSessionId, async () => {}, {
      force: true,
      reason: "Preserve retained fixture work",
    });
    release();
    assert.equal(fixture.child.worktreeCleanup.audited, true);
    assert.deepEqual(fixture.child.worktreeCleanup.removed, []);
    assert.ok(fixture.child.worktreeCleanup.remaining.includes(fixture.checkout));
    assert.equal(await readFile(changed, "utf8"), "preserve retained work\n");
  });
});

test("headless superseded attempt does not clean the task's shared checkout", async () => {
  await headlessWorktreeFixture("merged", async (fixture) => {
    const newer = {
      ...fixture.group,
      id: `${fixture.group.id}-newer`,
      children: [{ ...fixture.child, attempt: fixture.child.attempt + 1 }],
    };
    fixture.manager.groups.set(newer.id, newer);
    await fixture.manager.sealAndReap(fixture.group, fixture.child, fixture.manifest);
    assert.equal(fixture.child.reaped, true);
    assert.equal((await lstat(fixture.checkout)).isDirectory(), true);
    assert.equal(
      execFileSync("git", ["rev-parse", `refs/heads/${fixture.branch}`], {
        cwd: fixture.repo,
        encoding: "utf8",
      }).trim(),
      fixture.head,
    );
    assert.equal(fixture.child.worktreeCleanup, undefined);
  });
});

test("headless routing callbacks preserve trusted environment and rebind legacy role model", () => {
  const root = "/tmp/headless-routing-fixture";
  const manager: any = new HeadlessForegroundManager(
    root,
    () => "native",
    () => true,
    16,
    undefined,
    () => ({
      PI_SESSION_ROUTING_FILE: "/trusted/profile.json",
      PI_SESSION_ROUTING_OWNER_SESSION: "trusted-owner",
    }),
    (model) => (model ? `routed-provider/${model.split("/").at(-1)}` : undefined),
  );
  assert.deepEqual(manager.routingEnvironment(), {
    PI_SESSION_ROUTING_FILE: "/trusted/profile.json",
    PI_SESSION_ROUTING_OWNER_SESSION: "trusted-owner",
  });
  assert.equal(manager.resolveRoleModel("old-provider/role-model"), "routed-provider/role-model");
  assert.equal(manager.resolveRoleModel(undefined), undefined);
  assert.deepEqual(Object.keys(manager.routingEnvironment()), [
    "PI_SESSION_ROUTING_FILE",
    "PI_SESSION_ROUTING_OWNER_SESSION",
  ]);
});

test("parallel launch failure preserves an authenticated settled sibling result", async () => {
  const root = await mkdtemp(join(tmpdir(), "headless-parallel-settlement-"));
  const manager: any = new HeadlessForegroundManager(
    root,
    () => "native",
    () => true,
  );
  const owner = "parallel-settlement-owner";
  let worker: TuiWorkerServer | undefined;
  try {
    // The fixture worker must have a runtime PID distinct from the committed
    // foreground-owner PID while remaining a real authenticated local server.
    manager.processToken = (pid: number) =>
      pid === process.pid ? `${pid}:owner-fixture` : undefined;
    manager.activate(owner);
    manager.sealAndReap = async (_group: any, child: any) => {
      child.status = "reaped";
      child.workerAlive = false;
    };
    let aSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      aSettled = resolve;
    });
    let promptCount = 0;
    manager.launchWorker = async (group: any, child: any) => {
      if (child.spec.task === "already settled") {
        await mkdir(child.directory, { mode: 0o700 });
        const store = new TuiWorkerStore(child.directory, true);
        const sessionFile = store.path("session.jsonl");
        await writeFile(sessionFile, "", { mode: 0o600 });
        const runtimeToken = await processIdentity(process.pid);
        const manifest = {
          ...identity,
          ownerSessionId: group.owner,
          taskId: child.taskId,
          runtimeId: "rpc-settled-fixture",
          groupId: group.id,
          childId: child.childId,
          attempt: child.attempt,
          workerEpoch: "a".repeat(32),
          controlSocket: store.path("control.sock"),
          controlToken: "b".repeat(64),
          sessionFile,
          execution: "rpc-headless",
          presentation: "headless-foreground",
          launchMode: "none",
          acceptance: child.spec.acceptance ?? [],
          processPid: process.pid,
          processToken: runtimeToken,
          fifoPath: store.path("stdin.fifo"),
          foregroundOwner: { pid: process.pid + 1, token: group.ownerToken },
        } as any;
        store.writeManifest(manifest);
        await writeFile(store.path("stdin.fifo"), "", { mode: 0o600 });
        worker = new TuiWorkerServer(store, {
          isIdle: () => true,
          send() {
            promptCount++;
            setImmediate(async () => {
              await worker!.outcome({
                version: 1,
                state: "delivered",
                summary: "Completed before sibling startup failed.",
                acceptance: (manifest.acceptance ?? []).map((criterion: string) => ({
                  criterion,
                  status: "passed",
                  evidence: "authenticated settled fixture",
                })),
                artifacts: [],
                remaining: [],
              });
              worker!.settled({
                assistant: {
                  role: "assistant",
                  content: [{ type: "text", text: "settled fixture" }],
                  stopReason: "stop",
                },
              });
              aSettled();
            });
          },
          abort() {},
          shutdown() {},
        });
        await worker.start();
        const readyManifest = await manager.waitReady(manifest, 1000);
        const accepted = await callTuiWorker(
          readyManifest,
          { operation: "prompt", mode: "steer", message: "fixture initial prompt" },
          { requestId: `initial:${child.childId}` },
        );
        assert.equal(accepted.ok, true);
        child.started = true;
        child.workerAlive = true;
        child.status = "running";
        return readyManifest;
      }
      await settled;
      const store = new TuiWorkerStore(child.directory, true);
      const manifest = {
        ...identity,
        ownerSessionId: group.owner,
        taskId: child.taskId,
        runtimeId: "rpc-timeout-fixture",
        groupId: group.id,
        childId: child.childId,
        attempt: child.attempt,
        workerEpoch: "c".repeat(32),
        controlSocket: store.path("control.sock"),
        controlToken: "d".repeat(64),
        sessionFile: store.path("session.jsonl"),
        execution: "rpc-headless",
        presentation: "headless-foreground",
        launchMode: "none",
        processPid: process.pid + 1,
        processToken: `${process.pid + 1}:fixture`,
        fifoPath: store.path("stdin.fifo"),
        foregroundOwner: { pid: process.pid + 2, token: group.ownerToken },
      } as any;
      await manager.waitReady(manifest, 25);
      throw new Error("Fixture readiness unexpectedly succeeded");
    };
    manager.result = (group: any) => ({
      content: [{ type: "text", text: "fixture result" }],
      details: { job_id: group.id },
    });
    const priorLauncher = process.env.PI_TUI_WORKER_LAUNCHER;
    const priorMode = process.env.PI_TUI_WORKER_LAUNCH_MODE;
    process.env.PI_TUI_WORKER_LAUNCHER = "/nix/store/headless-test-launcher";
    process.env.PI_TUI_WORKER_LAUNCH_MODE = "none";
    try {
      await assert.rejects(
        (manager as any).launchImpl(
          {
            tasks: [
              { task: "already settled", acceptance: ["fixture"] },
              { task: "startup timeout", acceptance: ["fixture"] },
            ],
          },
          owner,
          process.cwd(),
        ),
        Error,
      );
    } finally {
      if (priorLauncher === undefined) delete process.env.PI_TUI_WORKER_LAUNCHER;
      else process.env.PI_TUI_WORKER_LAUNCHER = priorLauncher;
      if (priorMode === undefined) delete process.env.PI_TUI_WORKER_LAUNCH_MODE;
      else process.env.PI_TUI_WORKER_LAUNCH_MODE = priorMode;
    }

    const group = [...manager.groups.values()][0] as any;
    assert.equal(promptCount, 1, "authenticated initial prompt must dispatch exactly once");
    assert.equal(
      group.children[0].status,
      "reaped",
      "cleanup must reach its mocked destructive boundary",
    );
    assert.match(group.children[0].report, /report-\d+-[a-f0-9]{16}\.json$/);
    const retainedReport = JSON.parse(await readFile(group.children[0].report, "utf8"));
    assert.equal(retainedReport.assistant.content[0].text, "settled fixture");
    assert.equal(group.children[0].outcome.state, "delivered");
    assert.equal(group.children[0].error, undefined);
    const readonlyA = manager
      .readonlyTaskList(owner)
      .find((task: any) => task.childId === group.children[0].childId);
    assert.equal(
      readonlyA?.status,
      "completed",
      "retained task list must project the authenticated settled report",
    );
    assert.equal(
      group.children[1].status,
      "failed",
      "failing startup child should retain its error",
    );
    assert.equal(group.cancelled, true, "existing group cancellation fence remains active");
  } finally {
    await worker?.close();
    await manager.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "headless group waits honor validated durations above 60 seconds, early completion and " +
    "observation cancellation",
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "headless-wait-"));
    const manager: any = new HeadlessForegroundManager(
      root,
      () => "native",
      () => true,
    );
    manager.owner = "wait-owner";
    const child: any = { status: "running" },
      group: any = { id: "wait-group", owner: "wait-owner", children: [child] };
    manager.groups.set(group.id, group);
    manager.manifest = () => undefined;
    manager.result = () => ({ status: child.status });
    let now = 0,
      observations = 0;
    t.mock.method(Date, "now", () => now);
    const wait = (wait_ms: number, signal?: AbortSignal) =>
      manager.operation(
        { operation: "wait_group", job_id: group.id, wait_ms },
        group.owner,
        signal,
      );
    try {
      // Accelerate only the clock, not the manager's completion/cancel predicates.
      manager.observe = async () => {
        observations++;
        now += 61_000;
      };
      assert.equal((await wait(120_000)).status, "running");
      assert.equal(observations, 2, "requested duration was silently capped at 60 seconds");
      now = 0;
      observations = 0;
      manager.observe = async () => {
        now += 61_000;
        if (++observations === 2) child.status = "completed";
      };
      assert.equal((await wait(86_400_000)).status, "completed");
      assert.equal(observations, 2, "24h wait failed to return on early completion");
      child.status = "running";
      observations = 0;
      await wait(0);
      assert.equal(observations, 0);
      for (const value of [-1, 86_400_001, 1.5, NaN, Infinity]) await assert.rejects(wait(value));
      const cancel = new AbortController();
      manager.observe = async () => {
        cancel.abort();
      };
      await assert.rejects(wait(86_400_000, cancel.signal), { name: "Error" });
      assert.equal(child.status, "running", "cancelling observation stopped work");
    } finally {
      t.mock.restoreAll();
      await manager.shutdown(false);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("headless manifest is placement-free and public discovery omits FIFO path", async () => {
  const root = await mkdtemp(join(tmpdir(), "headless-manifest-"));
  try {
    await chmod(root, 0o700);
    const store = new TuiWorkerStore(root, true);
    const manifest = {
      ...identity,
      controlSocket: store.path("control.sock"),
      controlToken: identity.token,
      sessionFile: store.path("session.jsonl"),
      execution: "rpc-headless",
      presentation: "headless-foreground",
      processPid: process.pid,
      processToken: `${process.pid}:start`,
      fifoPath: store.path("stdin.fifo"),
      foregroundOwner: { pid: process.pid + 1, token: `${process.pid + 1}:start` },
      launchMode: "none",
    } as any;
    assert.equal(validateWorkerManifest(manifest).placement, undefined);
    const exposed = publicTuiWorkerManifest(manifest);
    assert.equal((exposed as any).placement, undefined);
    assert.equal((exposed as any).fifoPath, undefined);
    await assert.rejects(
      async () => validateWorkerManifest({ ...manifest, placement: { paneId: "%1" } }),
      Error,
    );
    await assert.rejects(
      async () => validateWorkerManifest({ ...manifest, fifoPath: join(root, "..", "escape") }),
      Error,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "history pages default to newest, use stable entry cursors and report " + "expiration/truncation",
  () => {
    const history = Array.from({ length: 101 }, (_, index) => ({
      id: `entry-${index}`,
      role: "assistant" as const,
      text: `message-${index}`,
      timestamp: new Date(1_000 + index).toISOString(),
    }));
    const latest = pageHeadlessHistory(history.slice(-100), "epoch-1");
    assert.equal(latest.messages.length, 50);
    assert.equal(latest.messages[0]!.id, "entry-51");
    assert.equal(latest.messages.at(-1)!.id, "entry-100");
    assert.equal(latest.truncated, true);
    const older = pageHeadlessHistory(history.slice(-100), "epoch-1", latest.nextCursor);
    assert.equal(older.messages.length, 50);
    assert.equal(older.messages[0]!.id, "entry-1");
    assert.equal(older.nextCursor, undefined);
    assert.throws(
      () => pageHeadlessHistory(history.slice(-49), "epoch-1", latest.nextCursor),
      Error,
    );
    assert.throws(() => pageHeadlessHistory(history, "epoch-2", latest.nextCursor), Error);
    assert.equal(
      pageHeadlessHistory([{ ...history[0]!, truncated: true }], "epoch-1").truncated,
      true,
    );
  },
);

test(
  "idle decision request is identity-bound, visible in status, one-shot, and " + "abortable",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "idle-decision-worker-"));
    const store = new TuiWorkerStore(root, true);
    const manifest = {
      ...identity,
      controlSocket: store.path("control.sock"),
      controlToken: identity.token,
      sessionFile: store.path("session.jsonl"),
      execution: "rpc-headless",
      presentation: "headless-foreground",
      processPid: process.pid,
      processToken: `${process.pid}:start`,
      fifoPath: store.path("stdin.fifo"),
      foregroundOwner: { pid: process.pid + 1, token: `${process.pid + 1}:start` },
    } as any;
    store.writeManifest(manifest);
    const { TuiWorkerServer } = await import("./tui-worker-server.ts");
    const server = new TuiWorkerServer(store, {
      isIdle: () => true,
      send() {},
      abort() {},
      shutdown() {},
    });
    const controller = new AbortController();
    try {
      const pending = server.requestIdleDecision(
        { model: "provider/model", idleMinutes: 31, contextPercent: 186 },
        controller.signal,
      );
      const status = await server.handle(
        parseTuiWorkerRequest({ ...identity, operation: "status" }),
      );
      assert.deepEqual((status as any).data.idleDecision, {
        requestId: (server as any).idleDecisions.keys().next().value,
        workerEpoch: identity.workerEpoch,
        model: "provider/model",
        idleMinutes: 31,
        contextPercent: 186,
      });
      const requestId = (status as any).data.idleDecision.requestId;
      const decision = await server.handle(
        parseTuiWorkerRequest({
          ...identity,
          requestId: "parent-response",
          operation: "idle_decision",
          decisionRequestId: requestId,
          choice: "ignore",
        }),
      );
      assert.equal(decision.ok, true);
      assert.equal(await pending, "ignore");
      const stale = await server.handle(
        parseTuiWorkerRequest({
          ...identity,
          requestId: "duplicate",
          operation: "idle_decision",
          decisionRequestId: requestId,
          choice: "cancel",
        }),
      );
      assert.equal((stale as any).code, "stale");
      const aborted = server.requestIdleDecision(
        { model: "provider/model", idleMinutes: 31, contextPercent: 86 },
        controller.signal,
      );
      controller.abort(new Error("test cancellation"));
      await assert.rejects(aborted);
    } finally {
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("interaction socket DTOs are epoch-bound and reject malformed/oversized input", () => {
  const answer = {
    ...identity,
    operation: "respond_interaction",
    interactionId: "interaction:abc",
    answer: {
      kind: "questionnaire",
      cancelled: false,
      answers: [{ id: "q1", value: "yes", wasCustom: false }],
    },
  };
  assert.equal(parseTuiWorkerRequest(answer as any).operation, "respond_interaction");
  assert.throws(
    () =>
      parseTuiWorkerRequest({
        ...identity,
        operation: "pending_interaction",
        interaction: {},
      } as any),
    Error,
  );
  assert.throws(() =>
    parseTuiWorkerRequest({
      ...identity,
      operation: "respond_interaction",
      interactionId: "../../state",
      answer: { kind: "permission", cancelled: false, value: "allow" },
    } as any),
  );
});

test("durable timeline ignores a torn final frame and repairs before appending", async () => {
  const root = await mkdtemp(join(tmpdir(), "headless-timeline-"));
  try {
    await chmod(root, 0o700);
    const store = new TuiWorkerStore(root, true);
    const manifest = {
      ...identity,
      controlSocket: store.path("control.sock"),
      controlToken: identity.token,
      sessionFile: store.path("session.jsonl"),
      execution: "rpc-headless",
      presentation: "headless-foreground",
      processPid: 100,
      processToken: "100:1",
      fifoPath: store.path("stdin.fifo"),
      foregroundOwner: { pid: 101, token: "101:1" },
      launchMode: "none",
    } as any;
    store.writeManifest(manifest);
    store.appendTimeline({
      protocol: 1,
      workerEpoch: identity.workerEpoch,
      sequence: 1,
      timestamp: new Date().toISOString(),
      kind: "ready",
    });
    await writeFile(store.path("timeline.jsonl"), "{incomplete", { flag: "a" });
    assert.deepEqual(
      store.readTimeline().map((event) => event.sequence),
      [1],
    );
    store.appendTimeline({
      protocol: 1,
      workerEpoch: identity.workerEpoch,
      sequence: 2,
      timestamp: new Date().toISOString(),
      kind: "running",
    });
    assert.deepEqual(
      store.readTimeline().map((event) => event.sequence),
      [1, 2],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("RPC stdout/stderr are retained in private byte-bounded files", async () => {
  const root = await mkdtemp(join(tmpdir(), "headless-rpc-logs-"));
  try {
    await chmod(root, 0o700);
    const store = new TuiWorkerStore(root, true);
    await writeFile(store.path("rpc.stdout.log"), "x".repeat(8192), { mode: 0o600 });
    await writeFile(store.path("rpc.stderr.log"), "diagnostic\\n", { mode: 0o600 });
    store.trimRpcLogs(4096);
    const out = await lstat(store.path("rpc.stdout.log"));
    const err = await lstat(store.path("rpc.stderr.log"));
    assert.equal(out.size, 4096);
    assert.ok((out.mode & 0o077) === 0 && (err.mode & 0o077) === 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "dead launcher identity cannot authorize resume or reap while authenticated Pi identity is " +
    "still alive",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "headless-wrapper-death-"));
    const manager = new HeadlessForegroundManager(
      root,
      () => "native",
      () => true,
    );
    const owner = "owner-runtime-identity";
    const ownerToken = await processIdentity(process.pid);
    let runtime: ReturnType<typeof spawn> | undefined;
    let wrapper: ReturnType<typeof spawn> | undefined;
    let recovered: HeadlessForegroundManager | undefined;
    let runtimeToken: string | undefined;
    try {
      manager.activate(owner);
      runtime = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      runtime.unref();
      assert.ok(runtime.pid);
      runtimeToken = await processIdentity(runtime.pid!);
      wrapper = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 100)"], {
        stdio: "ignore",
      });
      assert.ok(wrapper.pid);
      const wrapperExit = once(wrapper, "exit");
      const wrapperToken = await processIdentity(wrapper.pid!);
      await wrapperExit;
      assert.equal(await processIsAlive(wrapper.pid!, wrapperToken), false);
      assert.equal(await processIsAlive(runtime.pid!, runtimeToken), true);

      const groupId = `subagent-job-${"6".repeat(24)}`,
        taskId = `subagent-task-${"7".repeat(24)}`,
        childId = `subagent-child-${"8".repeat(24)}`;
      const directory = join(root, "workers", "5".repeat(24));
      await mkdir(directory, { mode: 0o700 });
      const store = new TuiWorkerStore(directory);
      await writeFile(store.path("session.jsonl"), "", { mode: 0o600 });
      const manifest = {
        protocol: 1,
        ownerSessionId: owner,
        taskId,
        runtimeId: "rpc-runtime-death",
        groupId,
        childId,
        attempt: 1,
        workerEpoch: "9".repeat(32),
        controlSocket: store.path("control.sock"),
        controlToken: "a".repeat(64),
        sessionFile: store.path("session.jsonl"),
        execution: "rpc-headless",
        presentation: "headless-foreground",
        launchMode: "none",
        processPid: wrapper.pid,
        processToken: wrapperToken,
        runtimePid: runtime.pid,
        runtimeProcessToken: runtimeToken,
        fifoPath: store.path("stdin.fifo"),
        foregroundOwner: { pid: process.pid, token: ownerToken },
      };
      store.writeManifest(manifest as any);
      const createdAt = new Date().toISOString();
      atomicPrivateJson(join(root, "headless-groups", `${groupId}.json`), {
        version: 1,
        id: groupId,
        owner,
        ownerToken,
        createdAt,
        mode: "single",
        cancelled: false,
        launchMode: "none",
        launcher: "/nix/store/not-used",
        children: [
          {
            taskId,
            childId,
            attempt: 1,
            directory,
            spec: { task: "retained", cwd: process.cwd() },
            status: "completed",
            createdAt,
            updatedAt: createdAt,
            started: true,
            ownerToken,
            operatorCapability: "b".repeat(64),
            workerAlive: true,
          },
        ],
      });
      // Reconstruct a new parent manager, as after reload. The wrapper is dead,
      // the authenticated runtime PID is alive, and its socket is unavailable.
      await manager.shutdown(false);
      recovered = new HeadlessForegroundManager(
        root,
        () => "native",
        () => true,
      );
      recovered.activate(owner);
      await assert.rejects(
        recovered.operation({ operation: "resume", task_id: taskId }, owner),
        Error,
      );
      await assert.rejects(
        recovered.operation({ operation: "reap", job_id: groupId }, owner),
        Error,
      );
      await assert.rejects(readFile(store.path("reaped.json")), { code: "ENOENT" });
      await recovered.shutdown(false);
    } finally {
      if (recovered) await recovered.shutdown(false).catch(() => undefined);
      if (runtime?.pid && runtimeToken && (await processIsAlive(runtime.pid, runtimeToken))) {
        try {
          process.kill(runtime.pid, "SIGKILL");
        } catch {}
      }
      if (wrapper?.pid) {
        try {
          process.kill(wrapper.pid, "SIGKILL");
        } catch {}
      }
      await manager.shutdown(false).catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "managed foreground reap resolves physical checkout aliases and skips only fully reaped " +
    "records",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "headless-managed-activity-"));
    const manager: any = new HeadlessForegroundManager(
      root,
      () => "native",
      () => true,
    );
    const checkout = join(root, "checkout"),
      alias = join(root, "checkout-alias"),
      retarget = join(root, "retargeted");
    const unrelated = join(root, "unrelated"),
      loop = join(checkout, "loop");
    await mkdir(checkout);
    await mkdir(retarget);
    await mkdir(unrelated);
    await symlink(checkout, alias);
    await symlink(loop, loop);
    const owner = "managed-activity-owner",
      groupId = `subagent-job-${"1".repeat(24)}`;
    const child: any = {
      taskId: `subagent-task-${"2".repeat(24)}`,
      childId: `subagent-child-${"3".repeat(24)}`,
      attempt: 1,
      directory: join(root, "workers", "4".repeat(24)),
      activityCwd: checkout,
      spec: {
        task: "managed fixture",
        cwd: alias,
        worktreeInfo: {
          path: checkout,
          branch: "pi/worker",
          baseCommit: "a".repeat(40),
          includedChanges: false,
        },
      },
      status: "running",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      started: true,
      reaped: false,
      ownerToken: "owner-token",
      operatorCapability: "5".repeat(64),
      workerAlive: true,
    };
    const group: any = {
      version: 1,
      id: groupId,
      owner,
      ownerToken: "owner-token",
      createdAt: new Date().toISOString(),
      mode: "single",
      cancelled: false,
      launchMode: "none",
      launcher: "fixture",
      children: [child],
    };
    manager.owner = "activity-caller";
    manager.concurrencyTransition({ type: "reap-admit", ownerMatches: true, closed: false });
    const prototype = HeadlessForegroundManager.prototype as any;
    const originalObserve = prototype.observe,
      originalManifest = prototype.manifest,
      originalRuntimeState = prototype.runtimeState;
    let legacyManifest = false,
      legacyRuntime = "unknown";
    prototype.runtimeState = async () => legacyRuntime;
    prototype.observe = async () => {};
    prototype.manifest = function (observed: any) {
      const found = [...this.groups.values()].find((candidate: any) =>
        candidate.children.includes(observed),
      );
      if (legacyManifest) return { tools: ["read", "bash"] };
      return observed.activityCwd
        ? {
            execution: "rpc-headless",
            ownerSessionId: found.owner,
            groupId: found.id,
            taskId: observed.taskId,
            childId: observed.childId,
            attempt: observed.attempt,
            activityCwd: observed.activityCwd,
          }
        : undefined;
    };
    try {
      manager.persist(group);
      assert.equal(
        await manager.worktreeReapActivity("activity-caller", checkout),
        true,
        "stable symlink alias blocks cleanup",
      );
      await unlink(alias);
      await symlink(retarget, alias);
      assert.equal(
        await manager.worktreeReapActivity("activity-caller", checkout),
        true,
        "retargeting cannot hide launch-time checkout activity",
      );
      assert.equal(
        await manager.worktreeReapActivity("activity-caller", retarget),
        false,
        "retargeting does not move the authenticated worker identity",
      );
      child.activityCwd = loop;
      manager.persist(group);
      await assert.rejects(manager.worktreeReapActivity("activity-caller", checkout), Error);
      child.activityCwd = undefined;
      manager.persist(group);
      await assert.rejects(manager.worktreeReapActivity("activity-caller", checkout), Error);
      child.activityCwd = unrelated;
      child.spec.cwd = unrelated;
      manager.persist(group);
      assert.equal(
        await manager.worktreeReapActivity("activity-caller", checkout),
        false,
        "unrelated active inventory permits cleanup",
      );
      child.activityCwd = join(root, "removed-foreign-checkout");
      manager.persist(group);
      assert.equal(
        await manager.worktreeReapActivity("activity-caller", checkout),
        false,
        "missing foreign checkout does not block cleanup",
      );
      child.activityCwd = join(checkout, "removed-in-target-checkout");
      manager.persist(group);
      await assert.rejects(
        manager.worktreeReapActivity("activity-caller", checkout),
        undefined,
        "missing checkout inside target blocks cleanup",
      );
      child.status = "completed";
      child.workerAlive = false;
      for (const runtime of ["alive", "unknown", "dead"]) {
        legacyRuntime = runtime;
        manager.persist(group);
        if (runtime === "dead")
          assert.equal(await manager.worktreeReapActivity("activity-caller", checkout), false);
        else await assert.rejects(manager.worktreeReapActivity("activity-caller", checkout), Error);
      }
      child.status = "running";
      manager.persist(group);
      await assert.rejects(manager.worktreeReapActivity("activity-caller", checkout), Error);
      child.status = "completed";
      const missingCheckout = child.activityCwd;
      await symlink(retarget, missingCheckout);
      manager.persist(group);
      await assert.rejects(manager.worktreeReapActivity("activity-caller", checkout), Error);
      await unlink(missingCheckout);
      await symlink(join(root, "absent"), missingCheckout);
      await assert.rejects(manager.worktreeReapActivity("activity-caller", checkout), Error);
      await unlink(missingCheckout);
      legacyRuntime = "unknown";
      child.spec.cwd = join(root, "removed-worktree");
      child.status = "reaped";
      child.reaped = true;
      child.workerAlive = false;
      manager.persist(group);
      assert.equal(
        await manager.worktreeReapActivity("activity-caller", checkout),
        false,
        "fully reaped removed-worktree records do not block cleanup",
      );
      delete child.reaped;
      delete child.activityCwd;
      manager.persist(group);
      assert.equal(
        await manager.worktreeReapActivity("activity-caller", checkout),
        false,
        "legacy terminal reaped/dead record needs neither redundant flag nor launch identity",
      );
      child.workerAlive = undefined;
      manager.persist(group);
      await assert.rejects(
        manager.worktreeReapActivity("activity-caller", checkout),
        Error,
        "unknown worker liveness still fails closed",
      );
      child.workerAlive = true;
      manager.persist(group);
      await assert.rejects(
        manager.worktreeReapActivity("activity-caller", checkout),
        Error,
        "live worker cannot use legacy terminal exemption",
      );
      child.status = "cancelled";
      child.workerAlive = false;
      manager.persist(group);
      legacyManifest = true;
      await assert.rejects(
        manager.worktreeReapActivity("activity-caller", checkout),
        Error,
        "unknown actual runtime cannot use cached death",
      );
      legacyRuntime = "alive";
      await assert.rejects(
        manager.worktreeReapActivity("activity-caller", checkout),
        Error,
        "live actual runtime cannot use cached death",
      );
      legacyRuntime = "dead";
      assert.equal(
        await manager.worktreeReapActivity("activity-caller", checkout),
        false,
        "confirmed dead legacy flat helper does not block unrelated cleanup",
      );
    } finally {
      prototype.observe = originalObserve;
      prototype.manifest = originalManifest;
      prototype.runtimeState = originalRuntimeState;
      manager.concurrencyTransition({ type: "reap-released" });
      await manager.shutdown(false);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("headless nonwaiting prompt reports acceptance instead of a missing result", async () => {
  const root = await mkdtemp(join(tmpdir(), "headless-prompt-receipt-"));
  const owner = "prompt-receipt-owner";
  const store = new TuiWorkerStore(root, true);
  const manifest: any = {
    ...identity,
    ownerSessionId: owner,
    controlSocket: store.path("control.sock"),
    controlToken: identity.token,
    sessionFile: store.path("session.jsonl"),
    execution: "rpc-headless",
    presentation: "headless-foreground",
    processPid: process.pid,
    processToken: `${process.pid}:fixture`,
    fifoPath: store.path("stdin.fifo"),
    foregroundOwner: { pid: process.pid + 1, token: `${process.pid + 1}:fixture` },
    launchMode: "none",
  };
  await writeFile(manifest.sessionFile, "", { mode: 0o600 });
  await writeFile(manifest.fifoPath, "", { mode: 0o600 });
  store.writeManifest(manifest);
  const previousReport = store.report(1, { assistant: { stopReason: "stop" } });
  const initialState = store.readState();
  initialState.lastReport = previousReport;
  store.writeState(initialState);
  let workerIdle = false;
  let rejectNextInterrupt = false;
  const sentPrompts: Array<{ message: string; mode: string; origin: string }> = [];
  const worker = new TuiWorkerServer(store, {
    isIdle: () => workerIdle,
    send(message, mode, origin) {
      sentPrompts.push({ message, mode, origin });
    },
    abort() {
      if (rejectNextInterrupt) {
        rejectNextInterrupt = false;
        return Promise.reject(new Error("fixture abort rejected"));
      }
      workerIdle = true;
    },
    shutdown() {},
  });
  const notifications: any[] = [];
  let acceptNotification = false;
  const manager: any = new HeadlessForegroundManager(
    root,
    () => "native",
    () => true,
    16,
    (update) => {
      notifications.push(update);
      return acceptNotification;
    },
  );
  manager.activate(owner);
  manifest.foregroundOwner.token = manager.ownerToken;
  const child: any = {
    directory: root,
    taskId: identity.taskId,
    childId: identity.childId,
    attempt: 1,
    spec: { task: "fixture task", cwd: root },
    status: "running",
    report: previousReport,
    started: true,
    workerAlive: true,
  };
  const group: any = {
    id: identity.groupId,
    owner,
    mode: "single",
    children: [child],
  };
  manager.groups.set(group.id, group);
  manager.manifest = () => manifest;
  manager.ensureRuntimeIdentity = async () => manifest;
  manager.runtimeState = async () => "alive";
  manager.persist = () => {};
  manager.observe = async () => {
    child.status = "completed";
  };
  manager.result = () => ({
    content: [{ type: "text", text: "eventual worker result" }],
    details: { operation: "result", child_id: child.childId, status: child.status },
  });
  try {
    await worker.start();
    const prompt = async (input: Record<string, unknown>) =>
      await manager.operation(
        { operation: "prompt", child_id: child.childId, message: "continue", ...input },
        owner,
      );
    for (const [control_mode, mode] of [
      ["steer", "steer"],
      [undefined, "follow_up"],
      ["interrupt", "steer"],
    ]) {
      child.status = "running";
      const accepted = await prompt({
        ...(control_mode ? { control_mode } : {}),
        ...(control_mode === "steer" ? { wait_for_response: false } : {}),
      });
      assert.equal(accepted.details.accepted, true);
      assert.equal(accepted.details.child_id, child.childId);
      assert.equal(accepted.details.job_id, group.id);
      assert.equal(accepted.details.control_mode, control_mode ?? "follow_up");
      assert.equal(accepted.details.status, "running");
      assert.equal(accepted.details.failed, false);
      assert.equal(child.status, "running", "acceptance must not claim worker completion");
      assert.deepEqual(sentPrompts.at(-1), {
        message: "continue",
        mode,
        origin: "parent",
      });
    }

    assert.equal(sentPrompts.length, 3);
    assert.equal(Object.keys(store.readState().receipts).length, 3);
    await manager.refresh(owner);
    assert.equal(notifications.length, 0, "an earlier report cannot settle an accepted prompt");
    child.report = store.report(2, { assistant: { stopReason: "stop" } });
    await manager.refresh(owner);
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].completion, true);
    assert.equal(notifications[0].state, "completed");
    assert.equal(notifications[0].job_id, group.id);
    acceptNotification = true;
    await manager.refresh(owner);
    assert.equal(notifications.length, 2, "unaccepted completion is retried");
    assert.equal(notifications[1].id, notifications[0].id);
    await manager.refresh(owner);
    assert.equal(notifications.length, 2, "accepted completion is not repeated");
    const restoredGroup = JSON.parse(JSON.stringify(group));
    manager.groups.set(group.id, restoredGroup);
    await manager.refresh(owner);
    assert.equal(notifications.length, 2, "saved completion remains deduplicated after restore");
    manager.groups.set(group.id, group);

    child.status = "running";
    const waited = await prompt({ wait_for_response: true });
    assert.equal(waited.content[0].text, "eventual worker result");
    assert.equal(waited.details.status, "completed");
    assert.equal(waited.details.accepted, undefined);
    assert.deepEqual(sentPrompts.at(-1), {
      message: "continue",
      mode: "follow_up",
      origin: "parent",
    });

    child.status = "completed";
    const resumed = await manager.operation(
      {
        operation: "resume",
        task_id: child.taskId,
        message: "resume work",
        wait_for_response: false,
      },
      owner,
    );
    assert.equal(resumed.content[0].text, "eventual worker result");
    assert.equal(resumed.details.accepted, undefined, "resume receipt behavior must not change");

    const sendsBeforeRejection = sentPrompts.length;
    rejectNextInterrupt = true;
    child.status = "running";
    await assert.rejects(
      manager.operation(
        {
          operation: "prompt",
          child_id: child.childId,
          message: "rejected prompt",
          control_mode: "interrupt",
          wait_for_response: false,
        },
        owner,
      ),
      Error,
    );
    assert.equal(sentPrompts.length, sendsBeforeRejection);
    assert.equal(
      Object.values(store.readState().receipts).filter(
        (receipt: any) => receipt.response?.code === "interrupt_incomplete",
      ).length,
      1,
      "worker rejection must not be transformed into an accepted prompt receipt",
    );
  } finally {
    await worker.close();
    await manager.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});

test("a concurrent resume waits until the admitted resume settles", async () => {
  const root = await mkdtemp(join(tmpdir(), "headless-resume-lock-"));
  const owner = identity.ownerSessionId;
  const manager: any = new HeadlessForegroundManager(
    root,
    () => "native",
    () => true,
  );
  manager.activate(owner);
  const manifest: any = {
    ...identity,
    sessionFile: join(root, "session.jsonl"),
    runtimePid: 123,
    runtimeProcessToken: "123:fixture",
    foregroundOwner: { pid: process.pid, token: manager.ownerToken },
  };
  const child: any = {
    directory: root,
    taskId: identity.taskId,
    childId: identity.childId,
    attempt: 1,
    spec: { task: "fixture", cwd: root },
    status: "completed",
    started: true,
    workerAlive: false,
  };
  const group: any = { id: identity.groupId, owner, children: [child] };
  manager.groups.set(group.id, group);
  manager.manifest = () => manifest;
  manager.confirmLaunch = () => {};
  manager.ensureRuntimeIdentity = async (value: any) => value;
  let entered!: () => void;
  const runtimeEntered = new Promise<void>((resolve) => (entered = resolve));
  let release!: () => void;
  const runtimeRelease = new Promise<void>((resolve) => (release = resolve));
  let runtimeCalls = 0;
  manager.runtimeState = async () => {
    runtimeCalls += 1;
    if (runtimeCalls === 1) {
      entered();
      await runtimeRelease;
    }
    return "unknown";
  };
  const request = () => manager.operation({ operation: "resume", task_id: child.taskId }, owner);
  try {
    const first = request();
    await runtimeEntered;
    // The second resume waits its turn instead of being refused.
    const second = request();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(runtimeCalls, 1, "the second resume must not run next to the first");
    release();
    await assert.rejects(first);
    await assert.rejects(second);
    assert.equal(runtimeCalls, 2, "the second resume runs only after the first settled");
  } finally {
    release();
    await manager.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "headless launch contract cannot authorize a tmux placement or implicit " + "promotion",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "headless-contract-"));
    try {
      await mkdir(join(root, "state"), { mode: 0o700 });
      const store = new TuiWorkerStore(join(root, "state"), true);
      const headless = {
        ...identity,
        controlSocket: store.path("control.sock"),
        controlToken: identity.token,
        sessionFile: store.path("session.jsonl"),
        execution: "rpc-headless",
        presentation: "headless-foreground",
        processPid: 100,
        processToken: "100:1",
        fifoPath: store.path("stdin.fifo"),
        foregroundOwner: { pid: 101, token: "101:1" },
        launchMode: "none",
      };
      assert.doesNotThrow(() => validateWorkerManifest(headless as any));
      assert.throws(() =>
        validateWorkerManifest({
          ...headless,
          execution: "rpc-headless",
          presentation: "background",
          placement: { paneId: "%1" },
        } as any),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("headless startup accepts a worker whose status answers slowly under load", async () => {
  const root = await mkdtemp(join(tmpdir(), "headless-startup-slow-"));
  const net = await import("node:net");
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
    controlSocket: join(root, "control.sock"),
    sessionFile: join(root, "session.jsonl"),
    runtimePid: process.pid,
    runtimeProcessToken: await processIdentity(process.pid),
  };
  let answered = 0;
  // Every status answer takes 800 ms, longer than the old fixed 500 ms per try.
  const server = net.createServer((socket) => {
    socket.once("data", (bytes) => {
      const request = JSON.parse(String(bytes));
      setTimeout(() => {
        answered++;
        const data = { readyForPrompts: true, pid: process.pid };
        const response = {
          protocol: 1,
          requestId: request.requestId,
          workerEpoch: manifest.workerEpoch,
          ok: true,
          sequence: 1,
          receipt: "applied",
          data,
        };
        if (!socket.destroyed) socket.end(`${JSON.stringify(response)}\n`);
      }, 800);
    });
  });
  await new Promise<void>((done) => server.listen(manifest.controlSocket, done));
  const manager: any = new HeadlessForegroundManager(
    root,
    () => "native",
    () => true,
  );
  try {
    const ready = await manager.waitReady(manifest, 4000);
    assert.equal(ready.runtimePid, process.pid);
    assert.ok(answered >= 1);
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
    await manager.shutdown?.(false);
    await rm(root, { recursive: true, force: true });
  }
});
