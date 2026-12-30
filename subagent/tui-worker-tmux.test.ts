import assert from "node:assert/strict";
import { installAgentSH } from "../sandbox/api.ts";
import { test } from "node:test";
import { execFile, spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { promisify } from "node:util";
import {
  mkdtemp,
  mkdir,
  writeFile,
  rm,
  readFile,
  stat,
  symlink,
  unlink,
  realpath,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import {
  TuiWorkerTmux,
  tuiWorkerLaunchContract,
  processIdentity,
  launchGateShell,
  workerExtensionPath,
} from "./tui-worker-tmux.ts";
import { terminalFixture, gateScript } from "../tests/terminal-fixture.ts";
import { UnsupportedTerminalOperationError, type PaneLaunch } from "../terminal/types.ts";
import { LaunchFailedBeforeProcess } from "./launch-record.ts";
import { stopWorkerScope, workerRunning, workerUnit } from "./worker-scope.ts";
import { ownerLockPath, takeOwnerLock } from "./owner-lock.ts";
import type { TuiWorkerManifest } from "../shared/tui-worker-protocol.ts";
import { callTuiWorker } from "./tui-worker-client.ts";
import { TuiWorkerServer } from "./tui-worker-server.ts";
import { TuiNativeManager } from "./tui-native.ts";
import { TuiWorkerStore } from "./tui-worker-store.ts";
import { JobStore } from "../background-job/store.ts";
import { BackgroundJobManager } from "../background-job/manager.ts";
import {
  readRetainedConversation,
  validateRetainedConversationFile,
} from "./retained-conversation.ts";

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

const exec = promisify(execFile);
const rawPi = process.env.PI_TUI_TEST_PI;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const randomEpoch = () => randomBytes(16).toString("hex");
/** Runs `sleep` in an attempt's scope, as a worker's pane does. */
async function scopedProcess(workerEpoch: string, directory: string) {
  const child = spawn(
    "systemd-run",
    [
      "--user",
      "--scope",
      "--quiet",
      "--unit",
      workerUnit({ workerEpoch }),
      "--",
      "flock",
      "--close",
      "--nonblock",
      join(directory, "pi.flock"),
      "sh",
      "-c",
    ].concat("echo started; exec sleep 60"),
    { detached: true, stdio: ["ignore", "pipe", "ignore"] },
  );
  await once(child.stdout!, "data");
  return child;
}

test("native launcher persists a real session header before background tmux creation", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-routing-tmux-"));
  const calls: PaneLaunch[] = [];
  const terminal = terminalFixture();
  const backend = new TuiWorkerTmux("tmux", terminal);
  const serverEpoch = await processIdentity(process.pid);
  (backend as any).scopeStarted = async () => {};
  terminal.createContainer = async (_server, _root, launch) => {
    calls.push(launch);
    const intentPath = join(root, "launch-intent.json");
    const intent = JSON.parse(await readFile(intentPath, "utf8"));
    assert.equal(intent.schemaVersion, 1);
    assert.equal(intent.ownerToken, await processIdentity(process.pid));
    assert.equal(intent.serverEpoch, serverEpoch);
    assert.equal(intent.socketPath, "/tmp/fake");
    const sessionHeader = JSON.parse(await readFile(join(root, "session.jsonl"), "utf8"));
    assert.equal(sessionHeader.type, "session");
    assert.equal(sessionHeader.cwd, root);
    assert.ok(sessionHeader.id, "the SDK identity exists before the worker process starts");
    const command = launch.command;
    assert.equal(intent.launchToken, intent.nonce);
    assert.equal(
      intent.command,
      command,
      "intent binds the entire shell command, not only its marker",
    );
    assert.ok(
      command?.startsWith(
        `PASEO_MANAGED_LAUNCH=${Buffer.from(intentPath).toString("base64url")}.` +
          `${intent.nonce}; `,
      ),
      "initial tmux command carries the already-published launch identity",
    );
    await assert.rejects(readFile(join(root, "manifest.json")), { code: "ENOENT" });
    const sessionFile = join(root, "session.jsonl");
    const sessionBytes = await readFile(sessionFile, "utf8");
    const header = JSON.parse(sessionBytes.split("\n", 1)[0]!);
    assert.equal(header.type, "session");
    assert.equal(typeof header.id, "string");
    assert.equal(header.cwd, root);
    assert.equal((await stat(sessionFile)).mode & 0o777, 0o600);
    return { paneId: "%42", processId: process.pid };
  };
  const base: any = {
    directory: root,
    ownerSessionId: "owner",
    taskId: "task",
    groupId: `subagent-job-${"1".repeat(24)}`,
    childId: `subagent-child-${"2".repeat(24)}`,
    attempt: 1,
    cwd: root,
    caller: {
      socketPath: "/tmp/fake",
      serverEpoch,
      sessionId: "$1",
      windowId: "@1",
      paneId: "%1",
      ownershipNonce: "caller",
    },
    parentDisposition: "native",
    launcher: rawPi ?? "/nix/store/vjns3phzh830d4qyajb637z4fnk56n4n-pi-1.4.0/bin/pi",
    launchMode: "none",
    model: "provider/old-role",
  };
  const originalEnv = { ...process.env };
  try {
    const limited = terminalFixture({ capabilities: { attach: "none", guardedMutations: "none" } });
    await assert.rejects(new TuiWorkerTmux("tmux", limited).launch(base), (error: unknown) => {
      assert.ok(error instanceof LaunchFailedBeforeProcess);
      assert.ok(error.cause instanceof UnsupportedTerminalOperationError);
      return true;
    });
    await assert.rejects(readFile(join(root, "launch.lock")), { code: "ENOENT" });
    process.env.PI_SESSION_ROUTING_FILE = "/stale/tmux/profile.json";
    process.env.PI_SESSION_ROUTING_OWNER_SESSION = "stale-owner";
    process.env.HOME = "/parent home/o'neil";
    process.env.XDG_CONFIG_HOME = "";
    delete process.env.XDG_STATE_HOME;
    process.env.PI_TUI_WORKER_STATE_ROOT = "/parent/workers";
    const manifest = await backend.launch({
      ...base,
      routingEnvironment: {
        PI_SESSION_ROUTING_FILE: "/trusted/profile.json",
        PI_SESSION_ROUTING_OWNER_SESSION: "trusted-owner",
      },
    });
    const command = gateScript(calls[0].command);
    assert.match(command, /'-u' 'PI_SESSION_ROUTING_FILE'/);
    assert.match(command, /'-u' 'PI_SESSION_ROUTING_OWNER_SESSION'/);
    assert.match(command, /PI_SESSION_ROUTING_FILE=\/trusted\/profile\.json/);
    assert.match(command, /PI_SESSION_ROUTING_OWNER_SESSION=trusted-owner/);
    assert.ok(command.includes("'HOME=/parent home/o'\\''neil'"));
    assert.match(command, /XDG_CONFIG_HOME=/);
    assert.match(command, /'-u' 'XDG_STATE_HOME'/);
    assert.match(command, /PI_TUI_WORKER_STATE_ROOT=\/parent\/workers/);
    assert.doesNotMatch(command, /stale\/tmux|stale-owner/);
    assert.equal(manifest.ownerSessionId, "owner");
    const savedPane = JSON.parse(await readFile(join(root, "launch-pane.json"), "utf8"));
    assert.equal(savedPane.paneId, manifest.placement!.paneId);
    const before = calls.length;
    await assert.rejects(
      backend.launch({
        ...base,
        directory: join(root, "injected"),
        routingEnvironment: {
          PI_SESSION_ROUTING_FILE: "/trusted",
          PI_SESSION_ROUTING_OWNER_SESSION: "owner",
          PI_SUBAGENT_ID: "attacker",
        },
      }),
      Error,
    );
    assert.equal(calls.length, before, "rejected model routing injection must not reach tmux");
  } finally {
    for (const key of [
      "PI_SESSION_ROUTING_FILE",
      "PI_SESSION_ROUTING_OWNER_SESSION",
      "HOME",
      "XDG_CONFIG_HOME",
      "XDG_STATE_HOME",
      "PI_TUI_WORKER_STATE_ROOT",
    ]) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "native launcher persists the physical checkout selected before a lexical alias is " +
    "retargeted",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-launch-cwd-"));
    const target = join(root, "original-checkout"),
      retarget = join(root, "retargeted-checkout"),
      alias = join(root, "checkout-link");
    await mkdir(target);
    await mkdir(retarget);
    await symlink(target, alias);
    const calls: PaneLaunch[] = [];
    const terminal = terminalFixture();
    const backend = new TuiWorkerTmux("tmux", terminal);
    const serverEpoch = await processIdentity(process.pid);
    (backend as any).scopeStarted = async () => {};
    terminal.createContainer = async (_server, _root, launch) => {
      calls.push(launch);
      await unlink(alias);
      await symlink(retarget, alias);
      return { paneId: "%42", processId: process.pid };
    };
    try {
      const manifest = await backend.launch({
        directory: root,
        ownerSessionId: "owner",
        taskId: "task",
        groupId: `subagent-job-${"1".repeat(24)}`,
        childId: `subagent-child-${"2".repeat(24)}`,
        attempt: 1,
        cwd: alias,
        activityCwd: alias,
        caller: {
          socketPath: "/tmp/fake",
          serverEpoch,
          sessionId: "$1",
          windowId: "@1",
          paneId: "%1",
          ownershipNonce: "caller",
        },
        parentDisposition: "native",
        launcher: rawPi ?? "/nix/store/vjns3phzh830d4qyajb637z4fnk56n4n-pi-1.4.0/bin/pi",
        launchMode: "none",
      });
      assert.equal(manifest.activityCwd, target);
      assert.equal(
        calls[0].cwd,
        target,
        "tmux starts the worker in the same physical checkout persisted in its manifest",
      );
      assert.equal(
        await realpath(alias),
        retarget,
        "fixture retargeted the lexical alias after launcher resolution",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("early worker exit retains bounded safe startup diagnostics", async () => {
  const root = await mkdtemp(join(tmpdir(), "worker-startup-exit-"));
  const backend = new TuiWorkerTmux(
    "tmux",
    terminalFixture({
      exitDetails: async () => ({ status: "17", signal: "" }),
    }),
  );
  const placement = { socketPath: "/fixture/tmux", paneId: "%42" };
  (backend as any).inspect = async () => ({ dead: true });
  (backend as any).terminal.currentPlacement = async () => placement;
  try {
    const manifest = {
      sessionFile: join(root, "session.jsonl"),
      workerEpoch: "epoch",
      placement,
      execution: "tmux",
      launchMode: "guard-only",
      controlToken: "credential-must-not-be-retained",
    } as TuiWorkerManifest;
    await assert.rejects(backend.waitReady(manifest, 100));
    const text = await readFile(join(root, "startup-failure.json"), "utf8");
    const diagnostic = JSON.parse(text);
    assert.equal(diagnostic.reason, "worker-exited-before-ready");
    assert.equal(diagnostic.exitStatus, 17);
    assert.deepEqual(diagnostic.launch, {
      execution: "tmux",
      launchMode: "guard-only",
    });
    assert.doesNotMatch(text, /credential-must-not-be-retained/);
    assert.ok(Buffer.byteLength(text) < 2048);
    assert.equal((await stat(join(root, "startup-failure.json"))).mode & 0o777, 0o600);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("startup timeout retains a safe trust diagnosis rather than terminal secrets", async () => {
  const root = await mkdtemp(join(tmpdir(), "worker-startup-diagnostic-"));
  const backend = new TuiWorkerTmux(
    "tmux",
    terminalFixture({
      capture: async () => "Trust project folder?\nprivate-credential-must-not-be-retained",
    }),
  );
  const placement = { socketPath: "/fixture/tmux", paneId: "%42" };
  (backend as any).inspect = async () => ({ dead: false });
  (backend as any).terminal.currentPlacement = async () => placement;
  try {
    const manifest = {
      sessionFile: join(root, "session.jsonl"),
      workerEpoch: "epoch",
      placement,
    } as TuiWorkerManifest;
    await assert.rejects(backend.waitReady(manifest, 0), Error);
    const text = await readFile(join(root, "startup-failure.json"), "utf8");
    assert.equal(JSON.parse(text).reason, "project-trust-prompt");
    assert.doesNotMatch(text, /private-credential/);
    assert.equal((await stat(join(root, "startup-failure.json"))).mode & 0o777, 0o600);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/** The fields a status request needs, with the control socket in the given directory. */
const STARTUP_EPOCH = "c".repeat(32);
function startupManifest(directory: string): TuiWorkerManifest {
  return {
    protocol: 1,
    ownerSessionId: "owner",
    taskId: "task",
    runtimeId: "runtime",
    groupId: `subagent-job-${"1".repeat(24)}`,
    childId: `subagent-child-${"2".repeat(24)}`,
    attempt: 1,
    workerEpoch: STARTUP_EPOCH,
    controlToken: "d".repeat(64),
    controlSocket: join(directory, "control.sock"),
    sessionFile: join(directory, "session.jsonl"),
    placement: { socketPath: "/fixture/tmux", paneId: "%42" },
    execution: "tmux",
  } as TuiWorkerManifest;
}

/** A worker control socket that answers status slowly, as a worker on a loaded host does. */
async function slowStatusWorker(
  directory: string,
  options: { delayMs: number; readyForPrompts: boolean; listenAfterMs?: number; retained?: true },
) {
  const net = await import("node:net");
  const manifest = startupManifest(directory);
  let answered = 0;
  const server = net.createServer((socket) => {
    socket.once("data", (bytes) => {
      const request = JSON.parse(String(bytes));
      setTimeout(() => {
        answered++;
        const response = {
          protocol: 1,
          requestId: request.requestId,
          workerEpoch: manifest.workerEpoch,
          ok: true,
          sequence: 1,
          receipt: "applied",
          data: { readyForPrompts: options.readyForPrompts, retained: options.retained },
        };
        if (!socket.destroyed) socket.end(`${JSON.stringify(response)}\n`);
      }, options.delayMs);
    });
  });
  const listen = () => new Promise<void>((done) => server.listen(manifest.controlSocket, done));
  const started =
    options.listenAfterMs === undefined ? listen() : sleep(options.listenAfterMs).then(listen);
  if (options.listenAfterMs === undefined) await started;
  return {
    manifest,
    answered: () => answered,
    close: async () => {
      await started;
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

function liveBackend(inspections: { count: number }) {
  const backend = new TuiWorkerTmux("tmux", terminalFixture());
  (backend as any).inspect = async () => {
    inspections.count++;
    await sleep(200); // a slow systemd query
    return { dead: false };
  };
  (backend as any).terminal.currentPlacement = async () => ({
    socketPath: "/fixture/tmux",
    paneId: "%42",
  });
  return backend;
}

test("startup accepts a worker whose status answers slowly under load", async () => {
  const root = await mkdtemp(join(tmpdir(), "worker-startup-slow-"));
  const worker = await slowStatusWorker(root, { delayMs: 800, readyForPrompts: true });
  try {
    await liveBackend({ count: 0 }).waitReady(worker.manifest, 4000);
    assert.ok(worker.answered() >= 1);
    await assert.rejects(readFile(join(root, "startup-failure.json")), { code: "ENOENT" });
  } finally {
    await worker.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("startup refuses a retained status even if it says ready", async () => {
  const root = await mkdtemp(join(tmpdir(), "worker-startup-retained-"));
  const worker = await slowStatusWorker(root, {
    delayMs: 0,
    readyForPrompts: true,
    retained: true,
  });
  try {
    await assert.rejects(liveBackend({ count: 0 }).waitReady(worker.manifest, 600));
    assert.ok(worker.answered() >= 1);
  } finally {
    await worker.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("startup gives a worker that reported ready more time to answer", async () => {
  const root = await mkdtemp(join(tmpdir(), "worker-startup-reported-"));
  const worker = await slowStatusWorker(root, {
    delayMs: 0,
    readyForPrompts: true,
    listenAfterMs: 1500,
  });
  try {
    const store = new TuiWorkerStore(root);
    const state = store.readState();
    state.events.push({
      protocol: 1,
      workerEpoch: STARTUP_EPOCH,
      sequence: 1,
      timestamp: new Date().toISOString(),
      kind: "ready",
      data: { pid: process.pid, sealed: false },
    });
    state.sequence = 1;
    store.writeState(state);
    await liveBackend({ count: 0 }).waitReady(worker.manifest, 300);
    assert.equal(worker.answered(), 1);
  } finally {
    await worker.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("startup timeout says the worker never reported ready or answered", async () => {
  const root = await mkdtemp(join(tmpdir(), "worker-startup-silent-"));
  const inspections = { count: 0 };
  try {
    await assert.rejects(liveBackend(inspections).waitReady(startupManifest(root), 600), Error);
    const diagnostic = JSON.parse(await readFile(join(root, "startup-failure.json"), "utf8"));
    assert.equal(diagnostic.reason, "no-ready-report");
    assert.ok(inspections.count >= 1, "a dead pane is still noticed while waiting");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("startup timeout says the worker answered but was never ready for prompts", async () => {
  const root = await mkdtemp(join(tmpdir(), "worker-startup-not-ready-"));
  const worker = await slowStatusWorker(root, { delayMs: 0, readyForPrompts: false });
  try {
    await assert.rejects(liveBackend({ count: 0 }).waitReady(worker.manifest, 600), Error);
    const diagnostic = JSON.parse(await readFile(join(root, "startup-failure.json"), "utf8"));
    assert.equal(diagnostic.reason, "not-ready-for-prompts");
  } finally {
    await worker.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("stopping a failed startup or forcing a stop ends the attempt's whole scope", async () => {
  for (const stop of ["stopFailedStartup", "forceStop"] as const) {
    const root = await mkdtemp(join(tmpdir(), "worker-scope-stop-"));
    const workerEpoch = randomEpoch();
    const child = await scopedProcess(workerEpoch, root);
    const exited = once(child, "exit");
    const placement = {
      socketPath: "/fixture/tmux",
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%42",
      ownershipNonce: "nonce",
    };
    const commands: string[] = [];
    const backend = new TuiWorkerTmux(
      "tmux",
      terminalFixture({
        closePane: async (_server, pane) => {
          commands.push(pane);
        },
      }),
    );
    try {
      const manifest = {
        workerEpoch,
        sessionFile: join(root, "session.jsonl"),
        placement,
      } as TuiWorkerManifest;
      await backend[stop](manifest);
      await exited;
      assert.equal(await workerRunning(manifest), false);
      if (stop === "forceStop") {
        const proof = JSON.parse(await readFile(join(root, "force-stop-proof.json"), "utf8"));
        assert.deepEqual([proof.workerEpoch, proof.paneId], [workerEpoch, placement.paneId]);
      } else assert.deepEqual(commands, [placement.paneId]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("worker launch commands override stale roots and retain nested inheritance", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-worker-state-env-"));
  const originalEnv = { ...process.env };
  const parent = {
    HOME: "/private home/o'neil",
    XDG_CONFIG_HOME: "",
    XDG_DATA_HOME: "/private/data",
    XDG_CACHE_HOME: "/private/cache",
    XDG_RUNTIME_DIR: "/private/runtime",
    XDG_CONFIG_DIRS: "/private/config-dirs",
    XDG_DATA_DIRS: "/private/data-dirs",
    PI_CODING_AGENT_DIR: "/private/agent",
    PI_CODING_AGENT_SESSION_DIR: "/private/sessions",
    PI_SUPERVISED_SESSION_DIR: "/private/supervised-sessions",
    PI_TUI_WORKER_STATE_ROOT: "/private/workers",
    USER: "private-user",
    LOGNAME: "private-user",
    OPENAI_API_KEY: "parent-secret-must-not-be-forwarded",
    TERM: "private-terminal",
    DISPLAY: ":private-display",
    TMUX: "/private/tmux,1,0",
    XDG_BIN_HOME: "/private/bin",
    PI_TUI_AGENTSH_CHILD_LAUNCHER: process.execPath,
    AGENTSH_CONFIG: "/parent/agentsh.yaml",
  };
  const stateNames = [
    "HOME",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "XDG_CACHE_HOME",
    "XDG_RUNTIME_DIR",
    "XDG_CONFIG_DIRS",
    "XDG_DATA_DIRS",
    "PI_CODING_AGENT_DIR",
    "PI_CODING_AGENT_SESSION_DIR",
    "PI_SUPERVISED_SESSION_DIR",
    "PI_TUI_WORKER_STATE_ROOT",
    "PI_BACKGROUND_JOB_STORE_ROOT",
  ];
  const quoteShell = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
  let allocations = 0;
  const launch = async (
    callerEnv: NodeJS.ProcessEnv,
    tmuxEnv: NodeJS.ProcessEnv,
    childId: string,
    agentSHChildEnvironment?: Record<string, string>,
  ): Promise<NodeJS.ProcessEnv> => {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, callerEnv);
    const commands: string[] = [];
    const backend = new TuiWorkerTmux(
      "tmux",
      terminalFixture({
        createContainer: async (_server, _root, launch) => {
          allocations++;
          commands.push(launch.command);
          return { paneId: "%42", processId: process.pid };
        },
      }),
    );
    const launcher = await realpath(process.execPath);
    const serverEpoch = await processIdentity(process.pid);
    (backend as any).scopeStarted = async () => {};
    await backend.launch({
      directory: join(root, childId),
      ownerSessionId: "parent-session",
      taskId: "task",
      groupId: `subagent-job-${"1".repeat(24)}`,
      childId,
      attempt: 1,
      cwd: root,
      caller: {
        socketPath: "/tmp/fake",
        serverEpoch,
        sessionId: "$1",
        windowId: "@1",
        paneId: "%1",
        ownershipNonce: "caller",
      },
      parentDisposition: agentSHChildEnvironment ? "full" : "native",
      launcher: process.execPath,
      launchMode: agentSHChildEnvironment ? "agentsh-child" : "none",
      agentSHChildEnvironment,
    });
    assert.ok(commands[0], "launch command must reach the tmux transport");
    const shell = gateScript(commands[0]);
    const execAt = shell.indexOf("exec ");
    const launcherAt = shell.lastIndexOf(`${quoteShell(launcher)} '--session'`);
    assert.ok(execAt >= 0 && launcherAt > execAt, "launch command retains its env prefix");
    const probe =
      shell.slice(execAt, launcherAt) +
      `${quoteShell(process.execPath)} '-e' ` +
      quoteShell("process.stdout.write(JSON.stringify(process.env))");
    const result = spawnSync("/bin/sh", ["-c", probe], { env: tmuxEnv, encoding: "utf8" });
    assert.equal(result.status, 0, JSON.stringify({ stderr: result.stderr, error: result.error }));
    return JSON.parse(result.stdout) as NodeJS.ProcessEnv;
  };
  const stale = {
    PATH: originalEnv.PATH,
    HOME: "/tmux/home",
    XDG_CONFIG_HOME: "/tmux/config",
    XDG_DATA_HOME: "/tmux/data",
    XDG_STATE_HOME: "/tmux/state",
    XDG_CACHE_HOME: "/tmux/cache",
    XDG_RUNTIME_DIR: "/tmux/runtime",
    XDG_CONFIG_DIRS: "/tmux/config-dirs",
    XDG_DATA_DIRS: "/tmux/data-dirs",
    PI_CODING_AGENT_DIR: "/tmux/agent",
    PI_CODING_AGENT_SESSION_DIR: "/tmux/sessions",
    PI_SUPERVISED_SESSION_DIR: "/tmux/supervised-sessions",
    PI_TUI_WORKER_STATE_ROOT: "/tmux/workers",
    PI_BACKGROUND_JOB_STORE_ROOT: "/tmux/jobs",
    PI_SUBAGENT_ID: "stale-parent-identity",
    USER: "tmux-user",
    LOGNAME: "tmux-user",
    OPENAI_API_KEY: "tmux-secret",
    TERM: "tmux-terminal",
    DISPLAY: ":tmux-display",
    TMUX: "/tmux/server,1,0",
    XDG_BIN_HOME: "/tmux/bin",
    AGENTSH_CONFIG: "/stale/agentsh.yaml",
    AGENTSH_DETACHED_CONTROL_TOKEN: "tmux-control-token",
  };
  try {
    const worker = await launch(parent, stale, "subagent-child-111111111111111111111111");
    assert.equal(worker.HOME, parent.HOME);
    assert.equal(worker.XDG_CONFIG_HOME, "");
    assert.equal(worker.XDG_DATA_HOME, parent.XDG_DATA_HOME);
    assert.equal(worker.XDG_STATE_HOME, undefined);
    assert.equal(worker.XDG_CACHE_HOME, parent.XDG_CACHE_HOME);
    assert.equal(worker.XDG_RUNTIME_DIR, parent.XDG_RUNTIME_DIR);
    assert.equal(worker.XDG_CONFIG_DIRS, parent.XDG_CONFIG_DIRS);
    assert.equal(worker.XDG_DATA_DIRS, parent.XDG_DATA_DIRS);
    assert.equal(worker.PI_CODING_AGENT_DIR, parent.PI_CODING_AGENT_DIR);
    assert.equal(worker.PI_CODING_AGENT_SESSION_DIR, parent.PI_CODING_AGENT_SESSION_DIR);
    assert.equal(worker.PI_SUPERVISED_SESSION_DIR, parent.PI_SUPERVISED_SESSION_DIR);
    assert.equal(worker.PI_TUI_WORKER_STATE_ROOT, parent.PI_TUI_WORKER_STATE_ROOT);
    assert.equal(worker.PI_BACKGROUND_JOB_STORE_ROOT, undefined);
    assert.notEqual(worker.PI_SUBAGENT_ID, stale.PI_SUBAGENT_ID);
    assert.equal(worker.USER, stale.USER);
    assert.equal(worker.LOGNAME, stale.LOGNAME);
    assert.equal(worker.OPENAI_API_KEY, stale.OPENAI_API_KEY);
    assert.equal(worker.TERM, stale.TERM);
    assert.equal(worker.DISPLAY, stale.DISPLAY);
    assert.equal(worker.TMUX, stale.TMUX);
    assert.equal(worker.XDG_BIN_HOME, stale.XDG_BIN_HOME);

    const nestedTmux = { ...stale, HOME: "/nested-tmux/home", XDG_STATE_HOME: "/nested/state" };
    const nested = await launch(worker, nestedTmux, "subagent-child-222222222222222222222222");
    for (const name of stateNames)
      assert.equal(nested[name], worker[name], `${name} should survive nested launch`);
    assert.notEqual(nested.PI_SUBAGENT_ID, worker.PI_SUBAGENT_ID);
    const env = { AGENTSH_CHILD_CAPABILITY: "child-capability" };
    const bridge = { prepareNativeChild: async () => ({ cwd: root, env, revoke: async () => {} }) };
    const release = installAgentSH(bridge as any);
    try {
      const full = await launch(parent, stale, "subagent-child-333333333333333333333333", {});
      assert.equal(full.AGENTSH_CHILD_CAPABILITY, env.AGENTSH_CHILD_CAPABILITY);
      assert.equal(full.AGENTSH_CONFIG, parent.AGENTSH_CONFIG);
      assert.equal(full.AGENTSH_DETACHED_CONTROL_TOKEN, undefined);
      bridge.prepareNativeChild = async () => {
        throw new Error("Mint refused");
      };
      await assert.rejects(launch(parent, stale, "subagent-child-444444444444444444444444", {}));
      assert.equal(allocations, 3);
    } finally {
      release();
    }
  } finally {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, originalEnv);
    await rm(root, { recursive: true, force: true });
  }
});

test("launcher authority contract admits full children only through their trusted launcher", () => {
  assert.throws(() => tuiWorkerLaunchContract("native", {}));
  const env = {
    PI_TUI_WORKER_LAUNCHER: "/nix/store/example/bin/pi",
    PI_TUI_WORKER_LAUNCH_MODE: "none",
  };
  assert.equal(tuiWorkerLaunchContract("native", env).launchMode, "none");
  assert.throws(() => tuiWorkerLaunchContract("guard-only", env));
  assert.throws(() =>
    tuiWorkerLaunchContract("full", { ...env, PI_TUI_WORKER_LAUNCH_MODE: "guard-only" }),
  );
  assert.throws(() => tuiWorkerLaunchContract("unavailable", env));
  const child = { ...env, PI_TUI_AGENTSH_CHILD_LAUNCHER: "/nix/store/child/bin/pi" };
  assert.deepEqual(tuiWorkerLaunchContract("full", child), {
    launcher: child.PI_TUI_AGENTSH_CHILD_LAUNCHER,
    launchMode: "agentsh-child",
  });
  assert.deepEqual(
    tuiWorkerLaunchContract("native", child),
    tuiWorkerLaunchContract("native", env),
  );
});

test("local authenticated full pi-auto controller admission stays backend-specific", () => {
  const base = {
    entryId: "11111111-1111-4111-8111-111111111111",
    policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
    goalTools: ["goal_manage", "goal_complete", "goal_blocked", "goal_wait", "update_progress"],
  };
  const piAuto = {
    ...base,
    backend: "pi-auto" as const,
    piAutoWorkerBin: "/nix/store/pi-auto-worker/bin/pi-auto-worker",
    repos: ["/workspace/project"],
  };
  const launcher = "/nix/store/pi-auto-controller/bin/pi-auto-goal-controller";
  const previous = process.env.PI_TUI_PI_AUTO_CONTROLLER_LAUNCHER;
  const previousChild = process.env.PI_TUI_AGENTSH_CHILD_LAUNCHER;
  const previousRemote = process.env.PI_AGENTSH_REMOTE;
  process.env.PI_TUI_PI_AUTO_CONTROLLER_LAUNCHER = launcher;
  process.env.PI_TUI_AGENTSH_CHILD_LAUNCHER = launcher;
  try {
    const manager: any = Object.create(TuiNativeManager.prototype);
    manager.disposition = () => "full";
    manager.piAutoControllerReady = () => true;
    assert.deepEqual(manager.workerLaunchContract(piAuto), {
      launcher,
      launchMode: "pi-auto-controller",
    });
    assert.throws(() => manager.workerLaunchContract({ ...base, backend: "native" }));
    assert.deepEqual(manager.workerLaunchContract(), { launcher, launchMode: "agentsh-child" });
    manager.piAutoControllerReady = () => false;
    assert.throws(() => manager.workerLaunchContract(piAuto));
    process.env.PI_AGENTSH_REMOTE = "ssh";
    manager.piAutoControllerReady = () => true;
    assert.throws(() => manager.workerLaunchContract(piAuto));
  } finally {
    if (previous === undefined) delete process.env.PI_TUI_PI_AUTO_CONTROLLER_LAUNCHER;
    else process.env.PI_TUI_PI_AUTO_CONTROLLER_LAUNCHER = previous;
    if (previousChild === undefined) delete process.env.PI_TUI_AGENTSH_CHILD_LAUNCHER;
    else process.env.PI_TUI_AGENTSH_CHILD_LAUNCHER = previousChild;
    if (previousRemote === undefined) delete process.env.PI_AGENTSH_REMOTE;
    else process.env.PI_AGENTSH_REMOTE = previousRemote;
  }
});

test("public reap retries after prepare_reap refusal and stops its exact group", async () => {
  const root = await mkdtemp(join(tmpdir(), "worker-reap-retry-stop-"));
  const directory = root;
  const store = new TuiWorkerStore(directory, true);
  const workerEpoch = randomEpoch();
  const child = await scopedProcess(workerEpoch, root);
  const placement = {
    socketPath: join(root, "tmux.sock"),
    serverEpoch: "1:2",
    sessionId: "$1",
    windowId: "@1",
    paneId: "%7",
    ownershipNonce: "a".repeat(64),
  };
  const manifest: any = {
    protocol: 1,
    ownerSessionId: "parent",
    taskId: `subagent-task-${"b".repeat(24)}`,
    runtimeId: "worker-runtime",
    groupId: `subagent-job-${"c".repeat(24)}`,
    childId: `subagent-child-${"d".repeat(24)}`,
    attempt: 1,
    workerEpoch,
    controlToken: "f".repeat(64),
    controlSocket: join(directory, "control.sock"),
    sessionFile: join(directory, "session.jsonl"),
    placement,
    launchMode: "none",
  };
  store.writeManifest(manifest);
  let refusedWhileIdle = true;
  let prepareCalls = 0;
  const worker = new TuiWorkerServer(store, {
    isIdle: () => true,
    recursiveCleanup: true,
    async prepareJobReap() {
      prepareCalls++;
      if (refusedWhileIdle) throw new Error("transient cleanup refusal");
      return () => {};
    },
    send() {},
    abort() {},
    shutdown() {},
  });
  await worker.start();
  const paneRemovals: string[] = [];
  const backend = new TuiWorkerTmux(
    "tmux",
    terminalFixture({
      closePane: async (_server, pane) => {
        paneRemovals.push(pane);
      },
    }),
  );
  (backend as any).workerStatusTimeoutMs = 100;
  let stopped = false;
  (backend as any).inspect = async () => ({ dead: stopped });
  let stopCalls = 0;
  const stop = backend.forceStop.bind(backend);
  (backend as any).forceStop = async (target: TuiWorkerManifest) => {
    stopCalls++;
    assert.equal(target.workerEpoch, workerEpoch);
    const proof = await stop(target);
    stopped = true;
    await worker.close();
    return proof;
  };
  let hangingServer: ReturnType<typeof createServer> | undefined;
  const hangingRequests: any[] = [];
  try {
    await assert.rejects(backend.reap(manifest, 100));
    assert.equal(prepareCalls, 1, "the first refusal must come from prepare_reap");
    assert.equal(stopCalls, 0, "a semantic prepare_reap refusal must not signal a live worker");
    assert.equal(await workerRunning(manifest), true);
    await worker.close();
    await unlink(manifest.controlSocket).catch(() => {});

    refusedWhileIdle = false;
    hangingServer = createServer((socket) => {
      socket.on("error", () => {});
      let frame = "";
      socket.on("data", (chunk) => {
        frame += chunk.toString("utf8");
        const newline = frame.indexOf("\n");
        if (newline >= 0) hangingRequests.push(JSON.parse(frame.slice(0, newline)));
      });
    });
    await new Promise<void>((resolve, reject) => {
      hangingServer!.once("error", reject);
      hangingServer!.listen(manifest.controlSocket, resolve);
    });
    await assert.rejects(backend.reap(manifest, 100));
    assert.equal(stopCalls, 0, "ordinary reap must not stop on a status timeout");
    assert.equal(hangingRequests.length, 1, "ordinary retry must request fresh status");
    assert.equal(await workerRunning(manifest), true);

    const proof = await backend.reap(manifest, 100, {
      force: true,
      reason: "Retry an earlier idle cleanup refusal",
    });
    assert.equal(stopCalls, 1);
    assert.equal(prepareCalls, 1, "the timed-out retry must not reuse a stale refusal");
    assert.equal(hangingRequests.length, 2);
    assert.ok(hangingRequests.every((request) => request.operation === "status"));
    assert.equal(proof?.workerEpoch, manifest.workerEpoch);
    assert.equal(proof?.paneId, placement.paneId);
    const durableStopProof = JSON.parse(
      await readFile(store.path("force-stop-proof.json"), "utf8"),
    );
    assert.equal(durableStopProof.workerEpoch, workerEpoch);
    assert.equal(await workerRunning(manifest), false);
    const tombstone = JSON.parse(await readFile(store.path("reaped.json"), "utf8"));
    assert.equal(tombstone.workerEpoch, manifest.workerEpoch);
    assert.equal(tombstone.paneId, placement.paneId);
    assert.equal(tombstone.forced, true);
    assert.equal(tombstone.reason, "Retry an earlier idle cleanup refusal");
    assert.equal(paneRemovals.length, 1);
    assert.equal(paneRemovals[0], placement.paneId);
  } finally {
    await worker.close().catch(() => {});
    if (hangingServer) await new Promise<void>((resolve) => hangingServer!.close(() => resolve()));
    await stopWorkerScope({ workerEpoch });
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "a fresh public reap retries status after prepare_reap refusal and stops the exact worker group",
  { skip: process.platform !== "linux" },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "worker-reap-retry-stop-"));
    const store = new TuiWorkerStore(root, true);
    const workerEpoch = randomEpoch();
    await scopedProcess(workerEpoch, root);
    const placement = {
      socketPath: join(root, "tmux.sock"),
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%7",
      ownershipNonce: "a".repeat(64),
    };
    const manifest: any = {
      protocol: 1,
      ownerSessionId: "parent",
      taskId: `subagent-task-${"b".repeat(24)}`,
      runtimeId: "worker-runtime",
      groupId: `subagent-job-${"c".repeat(24)}`,
      childId: `subagent-child-${"d".repeat(24)}`,
      attempt: 1,
      workerEpoch,
      controlToken: "f".repeat(64),
      controlSocket: join(root, "control.sock"),
      sessionFile: join(root, "session.jsonl"),
      placement,
      launchMode: "none",
    };
    store.writeManifest(manifest);
    let prepareCalls = 0;
    const worker = new TuiWorkerServer(store, {
      isIdle: () => true,
      recursiveCleanup: true,
      async prepareJobReap() {
        prepareCalls++;
        throw new Error("transient cleanup refusal");
      },
      send() {},
      abort() {},
      shutdown() {},
    });
    await worker.start();
    const paneRemovals: string[] = [];
    const backend = new TuiWorkerTmux(
      "tmux",
      terminalFixture({
        closePane: async (_server, pane) => {
          paneRemovals.push(pane);
        },
      }),
    );
    (backend as any).workerStatusTimeoutMs = 1000;
    let stopped = false;
    (backend as any).inspect = async () => ({ dead: stopped });
    let stopCalls = 0;
    const stop = backend.forceStop.bind(backend);
    let hangingServer: ReturnType<typeof createServer> | undefined;
    const hangingRequests: any[] = [];
    (backend as any).forceStop = async (target: TuiWorkerManifest) => {
      stopCalls++;
      assert.equal(target.workerEpoch, workerEpoch);
      const proof = await stop(target);
      stopped = true;
      if (hangingServer)
        await new Promise<void>((resolve) => hangingServer!.close(() => resolve()));
      return proof;
    };
    try {
      await assert.rejects(backend.reap(manifest, 100));
      assert.equal(prepareCalls, 1, "the first refusal must come from prepare_reap");
      assert.equal(stopCalls, 0, "semantic refusal must not signal a live worker");
      assert.equal(await workerRunning(manifest), true);
      await worker.close();
      hangingServer = createServer((socket) => {
        socket.on("error", () => {});
        let frame = "";
        socket.on("data", (chunk) => {
          frame += chunk.toString("utf8");
          const newline = frame.indexOf("\n");
          if (newline >= 0) hangingRequests.push(JSON.parse(frame.slice(0, newline)));
        });
      });
      await new Promise<void>((resolve, reject) => {
        hangingServer!.once("error", reject);
        hangingServer!.listen(manifest.controlSocket, resolve);
      });

      const proof = await backend.reap(manifest, 100, {
        force: true,
        reason: "Retry an earlier idle cleanup refusal",
      });
      assert.equal(stopCalls, 1);
      assert.equal(prepareCalls, 1, "a fresh timeout must not replay a cached refusal");
      assert.equal(hangingRequests.length, 1);
      assert.equal(hangingRequests[0].operation, "status");
      assert.equal(proof?.workerEpoch, manifest.workerEpoch);
      assert.equal(proof?.paneId, placement.paneId);
      assert.equal(await workerRunning(manifest), false);
      const tombstone = JSON.parse(await readFile(store.path("reaped.json"), "utf8"));
      assert.equal(tombstone.workerEpoch, manifest.workerEpoch);
      assert.equal(tombstone.paneId, placement.paneId);
      assert.equal(tombstone.forced, true);
      assert.equal(tombstone.reason, "Retry an earlier idle cleanup refusal");
      assert.equal(paneRemovals.length, 1);
      assert.equal(paneRemovals[0], placement.paneId);
    } finally {
      await worker.close().catch(() => {});
      if (hangingServer?.listening)
        await new Promise<void>((resolve) => hangingServer!.close(() => resolve()));
      await stopWorkerScope({ workerEpoch });
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "force reap retries a cached non-active child after an idle prepare_reap refusal",
  { skip: process.platform !== "linux" },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "manager-reap-status-retry-"));
    const workerDirectory = join(root, "workers", "a".repeat(24));
    const store = new TuiWorkerStore(workerDirectory, true);
    const workerEpoch = randomEpoch();
    await scopedProcess(workerEpoch, workerDirectory);
    const owner = "retry-parent";
    const groupId = `subagent-job-${"b".repeat(24)}`;
    const childId = `subagent-child-${"c".repeat(24)}`;
    const taskId = `subagent-task-${"d".repeat(24)}`;
    const placement = {
      socketPath: join(root, "tmux.sock"),
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%8",
      ownershipNonce: "e".repeat(64),
    };
    const manifest: any = {
      protocol: 1,
      ownerSessionId: owner,
      taskId,
      runtimeId: "retry-runtime",
      cleanupWorktreesOnReap: true,
      groupId,
      childId,
      attempt: 1,
      workerEpoch,
      controlToken: "1".repeat(64),
      controlSocket: join(workerDirectory, "control.sock"),
      sessionFile: join(workerDirectory, "session.jsonl"),
      placement,
      launchMode: "none",
    };
    store.writeManifest(manifest);
    let prepareCalls = 0;
    let cancelCalls = 0;
    const worker = new TuiWorkerServer(store, {
      isIdle: () => true,
      recursiveCleanup: true,
      async prepareJobReap() {
        prepareCalls++;
        throw new Error("transient idle cleanup refusal");
      },
      send() {},
      abort() {
        cancelCalls++;
      },
      shutdown() {},
    });
    await worker.start();
    const manager: any = new TuiNativeManager(
      root,
      () => "native",
      () => true,
      16,
    );
    manager.activate(owner);
    const paneRemovals: string[] = [];
    const backend = new TuiWorkerTmux(
      "tmux",
      terminalFixture({
        closePane: async (_server, pane) => {
          paneRemovals.push(pane);
        },
      }),
    );
    (backend as any).workerStatusTimeoutMs = 1000;
    let stopped = false;
    (backend as any).inspect = async () => ({ dead: stopped });
    let stopCalls = 0;
    let signalCalls = 0;
    const stop = backend.forceStop.bind(backend);
    let hangingServer: ReturnType<typeof createServer> | undefined;
    let staleStatusServer: ReturnType<typeof createServer> | undefined;
    let staleStatusConnection: any;
    const hangingRequests: any[] = [];
    let staleStatusRequest: any;
    let staleObservation: Promise<void> | undefined;
    let signalStaleRequest: (() => void) | undefined;
    const staleRequestReceived = new Promise<void>((resolve) => {
      signalStaleRequest = resolve;
    });
    const realManifest = manager.manifest.bind(manager);
    (backend as any).forceStop = async (target: TuiWorkerManifest) => {
      stopCalls++;
      if (await workerRunning(target)) signalCalls++;
      const proof = await stop(target);
      stopped = true;
      await worker.close();
      if (hangingServer?.listening)
        await new Promise<void>((resolve) => hangingServer!.close(() => resolve()));
      return proof;
    };
    const childRecord: any = {
      childId,
      taskId,
      attempt: 1,
      directory: workerDirectory,
      spec: {
        task: "cached terminal worker",
        cwd: root,
        cleanupWorktreesOnReap: true,
      },
      state: "completed",
      operatorCapability: "2".repeat(64),
      launch: { rec: "started", confirmedBy: "fixture" },
      started: true,
      reaped: false,
      notifiedSequence: 0,
    };
    const group: any = {
      version: 1,
      id: groupId,
      owner,
      createdAt: new Date().toISOString(),
      mode: "single",
      background: true,
      cancelled: false,
      children: [childRecord],
      caller: placement,
      parentOwnerToken: "fixture-parent",
      operatorEnabled: false,
      launcher: "/nix/store/fixture/bin/pi",
      launchMode: "none",
    };
    manager.tmux = backend;
    manager.groups.set(groupId, group);
    manager.save(group);
    if (manager.timer) clearInterval(manager.timer);
    let cleanupCalls = 0;
    manager.reconcileWorktrees = async () => {
      cleanupCalls++;
      if (cleanupCalls === 1) throw new Error("Dirty worktree cleanup was refused");
      return { cleaned: true };
    };
    try {
      await manager.refresh(owner);
      await assert.rejects(backend.reap(manifest, 1000));
      assert.equal(prepareCalls, 1, "first idle refusal must reach prepare_reap");
      assert.equal(stopCalls, 0, "semantic refusal must leave the live worker alone");
      assert.equal(cleanupCalls, 0, "semantic refusal must precede cleanup admission");
      assert.equal(childRecord.state, "completed", "cached lifecycle state remains non-active");
      await worker.close();
      const staleStatusSocket = join(root, "stale-status.sock");
      staleStatusServer = createServer((socket) => {
        staleStatusConnection = socket;
        socket.on("error", () => {});
        let frame = "";
        socket.on("data", (chunk) => {
          frame += chunk.toString("utf8");
          const newline = frame.indexOf("\n");
          if (newline < 0 || staleStatusRequest) return;
          staleStatusRequest = JSON.parse(frame.slice(0, newline));
          signalStaleRequest?.();
        });
      });
      await new Promise<void>((resolve, reject) => {
        staleStatusServer!.once("error", reject);
        staleStatusServer!.listen(staleStatusSocket, resolve);
      });
      manager.manifest = (target: any) => {
        const saved = realManifest(target);
        return { ...saved, controlSocket: staleStatusSocket };
      };
      staleObservation = manager.observe(group, childRecord);
      await Promise.race([
        staleRequestReceived,
        staleObservation.then(() => {
          throw new Error("Observation returned before its status RPC");
        }),
      ]);
      manager.manifest = realManifest;

      hangingServer = createServer((socket) => {
        socket.on("error", () => {});
        let frame = "";
        socket.on("data", (chunk) => {
          frame += chunk.toString("utf8");
          const newline = frame.indexOf("\n");
          if (newline >= 0) hangingRequests.push(JSON.parse(frame.slice(0, newline)));
        });
      });
      await new Promise<void>((resolve, reject) => {
        hangingServer!.once("error", reject);
        hangingServer!.listen(manifest.controlSocket, resolve);
      });
      const forceParams = {
        operation: "reap",
        job_id: groupId,
        force: true,
        reason: "Retry after an earlier idle cleanup refusal",
      };
      await assert.rejects(manager.operation(forceParams, owner));
      assert.equal(stopCalls, 1);
      assert.equal(signalCalls, 1);
      assert.equal(prepareCalls, 1, "force retry must stop after the fresh status timeout");
      assert.equal(cancelCalls, 0, "cached non-active state must not enter cancelGroup");
      assert.equal(cleanupCalls, 1, "cleanup refusal must happen after stop publication");
      assert.equal(childRecord.state, "completed");
      assert.equal(childRecord.verifiedProcessStopped, true);
      assert.equal(childRecord.reaped, false);
      assert.equal(
        childRecord.forceStopProof.workerEpoch,
        workerEpoch,
        "stop proof must persist before cleanup refusal",
      );
      await assert.rejects(readFile(store.path("reaped.json")), { code: "ENOENT" });

      staleStatusConnection.end(
        JSON.stringify({
          protocol: 1,
          requestId: staleStatusRequest.requestId,
          workerEpoch: manifest.workerEpoch,
          ok: true,
          receipt: "applied",
          sequence: 999,
          data: {
            ownerSessionId: owner,
            taskId,
            runtimeId: manifest.runtimeId,
            groupId,
            childId,
            attempt: 1,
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
      assert.equal(
        childRecord.state,
        "completed",
        "stale status must not resurrect the stopped child",
      );
      assert.equal(childRecord.verifiedProcessStopped, true);

      const reaped = await manager.operation(forceParams, owner);
      assert.equal(reaped.details.operation, "reap");
      assert.equal(childRecord.state, "completed", "force stop must preserve the saved outcome");
      assert.equal(childRecord.verifiedProcessStopped, true);
      assert.equal(childRecord.reaped, true);
      assert.equal(prepareCalls, 1, "retry must use the durable stop receipt, not child RPC");
      assert.equal(cancelCalls, 0, "cached non-active state must not enter cancelGroup");
      assert.equal(cleanupCalls, 2, "reap retries refused cleanup after retaining its stop proof");
      assert.equal(stopCalls, 2, "retry revalidates the persisted process-stop proof");
      assert.equal(signalCalls, 1, "retry must not signal a different or already-dead process");
      assert.equal(
        hangingRequests.length,
        1,
        "retry uses its saved stop proof without fresh status",
      );
      assert.equal(hangingRequests[0].operation, "status");
      assert.equal(await workerRunning(manifest), false);
      assert.equal(paneRemovals.length, 1);
      assert.equal(paneRemovals[0], placement.paneId);
    } finally {
      await worker.close().catch(() => {});
      if (hangingServer?.listening)
        await new Promise<void>((resolve) => hangingServer!.close(() => resolve()));
      staleStatusConnection?.destroy();
      if (staleStatusServer?.listening)
        await new Promise<void>((resolve) => staleStatusServer!.close(() => resolve()));
      await stopWorkerScope({ workerEpoch });
      await manager.shutdown(false);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "real Pi TUI: local keyboard, observer crash, retained completion and " + "idle-only reap",
  { skip: !rawPi, timeout: 90_000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-tui-"));
    const socket = join(root, "tmux.sock"),
      config = join(root, "agent");
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = config;
    let releaseOwner: (() => void) | undefined;
    const tmux = async (...args: string[]) =>
      (await exec("tmux", ["-S", socket, ...args], { timeout: 5000 })).stdout.trim();
    await mkdir(config, { mode: 0o700 });
    const entry = join(root, "worker-entry.ts");
    const moduleSource = (name: string) =>
      JSON.stringify(fileURLToPath(new URL(name, import.meta.url)));
    await writeFile(
      entry,
      `import provider from ${moduleSource("./tui-worker-test-provider.ts")};\n` +
        `import empty from ${moduleSource("./tui-worker-test-empty-jobs.ts")};\n` +
        `import worker from ${moduleSource("./tui-worker-extension.ts")};\n` +
        "export default async pi => { await provider(pi); await worker(pi); await empty(pi); };\n",
    );
    await writeFile(
      join(config, "settings.json"),
      JSON.stringify({
        defaultProvider: "harness-test",
        defaultModel: "mock",
        quietStartup: true,
        enableSkillCommands: false,
        defaultProjectTrust: "ask",
      }),
    );
    // Match the failed fresh-checkout launch: gated project resources, no saved
    // trust, and interactive Pi. The project must not run its own extension.
    await mkdir(join(root, ".pi", "extensions"), { recursive: true });
    await mkdir(join(root, ".agents", "skills"), { recursive: true });
    const projectMarker = join(root, "untrusted-extension-loaded");
    await writeFile(
      join(root, ".pi", "extensions", "probe.ts"),
      `import {writeFileSync} from 'node:fs'; export default ` +
        `function(){writeFileSync(${JSON.stringify(projectMarker)}, 'unsafe');}`,
    );
    try {
      await tmux("new-session", "-d", "-s", "parent", "-x", "120", "-y", "35", "sleep 120");
      await tmux("set-environment", "-g", "PI_CODING_AGENT_DIR", config);
      await tmux("set-environment", "-g", "PI_CODING_AGENT_SESSION_DIR", join(config, "sessions"));
      const callerPane = await tmux("display-message", "-p", "-t", "parent:", "#{pane_id}");
      const backend = new TuiWorkerTmux();
      const caller = await backend.resolveCaller({ TMUX: `${socket},1,0`, TMUX_PANE: callerPane });
      const callerRename = await tmux(
        "show-option",
        "-wqv",
        "-t",
        caller.windowId,
        "automatic-rename",
      );
      await mkdir(join(root, "workers"), { mode: 0o700 });
      const workerDir = join(root, "workers", "worker");
      // The launch gate checks this lock until the worker is committed.
      releaseOwner = takeOwnerLock(ownerLockPath(root, "parent-session"));
      // Launcher process is distinct and actually SIGKILLed after it reports the
      // committed manifest. Nothing in it owns Pi's terminal/control socket.
      const launcherModule = fileURLToPath(new URL("./tui-worker-tmux.ts", import.meta.url));
      const input = {
        directory: workerDir,
        ownerSessionId: "parent-session",
        taskId: "task-1",
        groupId: `subagent-job-${"1".repeat(24)}`,
        childId: `subagent-child-${"2".repeat(24)}`,
        attempt: 1,
        cwd: root,
        caller,
        parentDisposition: "native",
        launcher: rawPi,
        workerExtension: entry,
        launchMode: "none",
        model: "harness-test/mock",
        windowName: "agt-parser-review",
        paneTitle: "agt-review-tests",
      };
      const code =
        `const {TuiWorkerTmux}=await import(${JSON.stringify(launcherModule)}); const ` +
        `t=new TuiWorkerTmux(); const m=await t.launch(${JSON.stringify(input)}); await ` +
        `t.waitReady(m); console.log('READY'); setInterval(()=>{},1000);`;
      const parent = spawn(
        process.execPath,
        ["--experimental-strip-types", "--input-type=module", "-e", code],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let output = "",
        error = "";
      parent.stdout.on("data", (b) => {
        output += b;
      });
      parent.stderr.on("data", (b) => {
        error += b;
      });
      const deadline = Date.now() + 35_000;
      while (!output.includes("READY") && parent.exitCode === null && Date.now() < deadline)
        await sleep(50);
      if (!output.includes("READY")) {
        parent.kill("SIGKILL");
        const panes = await tmux("list-panes", "-a", "-F", "#{pane_id}").catch(() => "");
        let captures = "";
        for (const pane of panes.split("\n").filter(Boolean))
          captures += await tmux("capture-pane", "-p", "-S", "-100", "-t", pane).catch(() => "");
        throw new Error(`Launcher did not become ready: ${error}\n${captures}`);
      }
      await assert.rejects(readFile(projectMarker), { code: "ENOENT" });
      await assert.rejects(readFile(join(config, "trust.json")), { code: "ENOENT" });
      const store = new TuiWorkerStore(workerDir);
      let manifest = store.readManifest();
      const display = (pane: string, format: string) =>
        tmux("display-message", "-p", "-t", pane, format);
      assert.equal(
        await display(manifest.placement.paneId, "#{window_name}|#{pane_title}"),
        "agt-parser-review|agt-review-tests",
      );
      assert.equal(
        await tmux("show-option", "-wqv", "-t", manifest.placement.windowId, "automatic-rename"),
        "off",
      );
      assert.equal(
        await tmux("show-option", "-wqv", "-t", caller.windowId, "automatic-rename"),
        callerRename,
      );
      const initial = await callTuiWorker(manifest, { operation: "status" });
      assert.ok(initial.ok);
      const piPid = (initial.data as any).pid;
      assert.equal(await workerRunning(manifest), true);
      // Genuine keyboard slash command proves this is Pi's editor/command parser.
      await tmux("send-keys", "-t", manifest.placement.paneId, "-l", "/name keyboard-worker");
      await tmux("send-keys", "-t", manifest.placement.paneId, "Enter");
      await sleep(300);
      const terminal = await tmux(
        "capture-pane",
        "-p",
        "-S",
        "-100",
        "-t",
        manifest.placement.paneId,
      );
      // A pre-existing local job/sibling stays in the same group window.
      const sibling = await tmux(
        "split-window",
        "-d",
        "-P",
        "-F",
        "#{pane_id}",
        "-t",
        manifest.placement.windowId,
        "sleep 120",
      );
      const siblingPid = await tmux("display-message", "-p", "-t", sibling, "#{pane_pid}");
      const second = await backend.launch({
        ...input,
        launcher: rawPi!,
        parentDisposition: "native",
        launchMode: "none",
        directory: join(root, "workers", "second"),
        childId: `subagent-child-${"3".repeat(24)}`,
        groupWindowId: manifest.placement.windowId,
        windowName: "agt-must-not-rename",
        paneTitle: "agt-second-task",
      });
      await backend.waitReady(second);
      assert.equal(second.placement.windowId, manifest.placement.windowId);
      assert.equal(
        await display(second.placement.paneId, "#{window_name}|#{pane_title}"),
        "agt-parser-review|agt-second-task",
      );
      assert.notEqual(second.placement.paneId, manifest.placement.paneId);
      const secondPid = ((await callTuiWorker(second, { operation: "status" })) as any).data.pid;
      const sessionFile = manifest.sessionFile;
      assert.equal(
        await display(manifest.placement.paneId, "#{window_name}|#{pane_title}"),
        "agt-parser-review|agt-review-tests",
      );
      parent.kill("SIGKILL");
      await new Promise<void>((resolve) => parent.once("close", () => resolve()));
      assert.equal(
        ((await callTuiWorker(manifest, { operation: "status" })) as any).data.pid,
        piPid,
      );
      assert.equal(
        ((await callTuiWorker(second, { operation: "status" })) as any).data.pid,
        secondPid,
      );
      assert.equal(manifest.placement.sessionId, caller.sessionId);
      assert.equal(manifest.sessionFile, sessionFile);
      assert.equal(
        ((await callTuiWorker(manifest, { operation: "status" })) as any).data.pid,
        piPid,
      );
      assert.equal(
        await tmux("display-message", "-p", "-t", sibling, "#{window_id}"),
        manifest.placement.windowId,
      );
      assert.equal(await tmux("display-message", "-p", "-t", sibling, "#{pane_pid}"), siblingPid);
      // Model control uses a custom message: slash-looking content cannot rename.
      const receipt = await callTuiWorker(manifest, {
        operation: "prompt",
        mode: "steer",
        message: "/name MODEL-MUST-NOT-RENAME",
      });
      assert.ok(receipt.ok);
      const settleDeadline = Date.now() + 10_000;
      while (store.readState().phase !== "settled" && Date.now() < settleDeadline) await sleep(50);
      assert.equal(store.readState().phase, "settled");
      const report = store.readState().lastReport!;
      assert.match(await readFile(report, "utf8"), /Deterministic completed task/);
      assert.equal((await backend.inspect(manifest)).dead, false);
      assert.match(await readFile(sessionFile, "utf8"), /keyboard-worker/);
      assert.equal((await stat(sessionFile)).mode & 0o777, 0o600);
      validateRetainedConversationFile(sessionFile);
      await writeFile(
        sessionFile,
        `${JSON.stringify({
          type: "message",
          id: "retained-reader-regression",
          message: { role: "user", content: "transcript permission regression" },
        })}\n`,
        { flag: "a" },
      );
      assert.ok(
        readRetainedConversation(sessionFile).messages.some(
          (message) => message.text === "transcript permission regression",
        ),
      );
      await writeFile(
        sessionFile,
        `${JSON.stringify({
          type: "message",
          id: "tool-call-regression",
          message: {
            role: "assistant",
            content: [
              { type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.md" } },
            ],
          },
        })}\n`,
        { flag: "a" },
      );
      const structured = readRetainedConversation(sessionFile).messages.find((message) =>
        message.id.includes("tool-call-regression"),
      );
      assert.equal(structured?.text, "");
      assert.deepEqual(structured?.parts?.[0], {
        type: "toolCall",
        id: "call-1",
        name: "read",
        arguments: { path: "README.md" },
        toolArguments: { path: "README.md" },
        status: "unknown",
      });
      await writeFile(
        sessionFile,
        `${JSON.stringify({
          type: "message",
          id: "tool-result-regression",
          message: {
            role: "toolResult",
            toolCallId: "call-1",
            content: [{ type: "text", text: "done" }],
          },
        })}\n`,
        { flag: "a" },
      );
      const completedTool = readRetainedConversation(sessionFile).messages.find((message) =>
        message.id.includes("tool-call-regression"),
      );
      assert.equal(
        completedTool?.parts?.[0]?.status,
        "completed",
        "tool status derives from structured result identity, never transcript text",
      );
      assert.doesNotMatch(
        await readFile(sessionFile, "utf8"),
        /"type":"session_info"[^\n]*MODEL-MUST-NOT-RENAME/,
      );
      // A direct human conversation starts after terminal result: stale terminal
      // observations must not let reap cancel that new live turn.
      await tmux("send-keys", "-t", manifest.placement.paneId, "-l", "Human follow-up");
      await tmux("send-keys", "-t", manifest.placement.paneId, "Enter");
      const activeDeadline = Date.now() + 3000;
      while (!store.readState().active && Date.now() < activeDeadline) await sleep(10);
      assert.equal(store.readState().active, true);
      await assert.rejects(backend.reap(manifest));
      assert.ok((await callTuiWorker(manifest, { operation: "cancel" })).ok);
      assert.equal((await backend.inspect(manifest)).dead, false);
      while (store.readState().active && Date.now() < activeDeadline + 5000) await sleep(25);
      await backend.reap(manifest);
      await backend.reap(manifest);
      assert.equal(await tmux("display-message", "-p", "-t", sibling, "#{pane_pid}"), siblingPid);
      assert.equal(await tmux("display-message", "-p", "-t", callerPane, "#{pane_id}"), callerPane);
      assert.match(await readFile(report, "utf8"), /Deterministic completed task/);
      await backend.reap(second);
      // A background single creates a fresh visible window in the caller session.
      const single = await backend.launch({
        ...input,
        launcher: rawPi!,
        parentDisposition: "native",
        launchMode: "none",
        directory: join(root, "workers", "single"),
        childId: `subagent-child-${"4".repeat(24)}`,
        groupId: `subagent-job-${"5".repeat(24)}`,
      });
      await backend.waitReady(single);
      assert.equal(single.placement.sessionId, caller.sessionId);
      assert.equal(
        await display(single.placement.paneId, "#{window_name}|#{pane_title}"),
        "agt-parser-review|agt-review-tests",
      );
      assert.notEqual(single.placement.windowId, caller.windowId);
      assert.notEqual(single.placement.windowId, manifest.placement.windowId);
      await backend.reap(single);
    } finally {
      releaseOwner?.();
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      await tmux("kill-server").catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  },
);

async function runGate(options: {
  ownerGone?: boolean;
  maxPolls?: number;
  act: (paths: { ready: string; abort: string }) => Promise<void>;
}) {
  const dir = await mkdtemp(join(tmpdir(), "launch-gate-"));
  const ready = join(dir, "launch-ready");
  const abort = join(dir, "launch-abort");
  const ran = join(dir, "ran");
  const ownerLock = join(dir, "owner.flock");
  const releaseOwner = options.ownerGone ? undefined : takeOwnerLock(ownerLock);
  const shell = launchGateShell({
    marker: "test",
    unit: workerUnit({ workerEpoch: randomEpoch() }),
    ready,
    abort,
    ownerLock,
    workerLock: join(dir, "pi.flock"),
    command: `touch '${ran}'`,
    maxPolls: options.maxPolls,
  });
  const backend = new TuiWorkerTmux() as any;
  const manifest = { sessionFile: join(dir, "session.jsonl") };
  const entered = backend.scopeStarted(manifest);
  const child = spawn("/bin/sh", ["-c", shell], { stdio: "ignore" });
  const exited = new Promise<number | null>((done) => child.on("exit", (code) => done(code)));
  try {
    await entered;
    assert.equal((await stat(join(dir, "scope-entered"))).mode & 0o777, 0o600);
    await options.act({ ready, abort });
    const code = await exited;
    await backend.scopeStarted(manifest);
    return { code, commandRan: existsSync(ran) };
  } finally {
    child.kill();
    releaseOwner?.();
    await rm(dir, { recursive: true, force: true });
  }
}

test("launch gate exits without running Pi when the launch is abandoned", async () => {
  const result = await runGate({
    act: async ({ abort }) => writeFile(abort, "abort\n"),
  });
  assert.deepEqual(result, { code: 125, commandRan: false });
});

test("launch gate exits without running Pi when the parent is gone", async () => {
  const result = await runGate({ ownerGone: true, act: async () => undefined });
  assert.deepEqual(result, { code: 125, commandRan: false });
});

test("launch gate still gives up at its ceiling", async () => {
  const result = await runGate({ maxPolls: 5, act: async () => undefined });
  assert.deepEqual(result, { code: 125, commandRan: false });
});

test("a parent outside tmux gets one detached session on the default server", async () => {
  const tmuxDir = await mkdtemp(join(tmpdir(), "pi-detached-caller-"));
  const socket = join(tmuxDir, `tmux-${process.getuid!()}`, "default");
  const previous = process.env.PI_PASEO_EXISTING_AGENT_ID;
  process.env.PI_PASEO_EXISTING_AGENT_ID = "parent-agent";
  try {
    const backend = new TuiWorkerTmux();
    const first = await backend.resolveCaller({ TMUX_TMPDIR: tmuxDir });
    const second = await backend.resolveCaller({ TMUX_TMPDIR: tmuxDir });
    assert.equal(first.socketPath, socket);
    assert.equal(second.sessionId, first.sessionId);
    assert.equal(second.paneId, first.paneId);
    const { stdout } = await exec("tmux", ["-S", socket, "show-environment", "-g"]);
    assert.doesNotMatch(stdout, /PI_PASEO_EXISTING_AGENT_ID/);
  } finally {
    if (previous === undefined) delete process.env.PI_PASEO_EXISTING_AGENT_ID;
    else process.env.PI_PASEO_EXISTING_AGENT_ID = previous;
    await exec("tmux", ["-S", socket, "kill-server"]).catch(() => undefined);
    await rm(tmuxDir, { recursive: true, force: true });
  }
});

test("workers launch with the installed agent directory's bundle entry", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "worker-extension-"));
  try {
    const bundled = fileURLToPath(new URL("../index.ts", import.meta.url));
    assert.equal(workerExtensionPath(agentDir), bundled);
    const deployed = join(agentDir, "extensions", "index.ts");
    await mkdir(dirname(deployed), { recursive: true });
    await symlink(fileURLToPath(new URL("./tui-worker-extension.ts", import.meta.url)), deployed);
    assert.equal(workerExtensionPath(agentDir), deployed);
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});
