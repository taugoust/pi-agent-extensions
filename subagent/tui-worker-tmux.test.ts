import assert from "node:assert/strict";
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
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire, syncBuiltinESMExports } from "node:module";
import {
  TuiWorkerTmux,
  tuiWorkerLaunchContract,
  processIdentity,
  processIsAlive,
  launchGateShell,
} from "./tui-worker-tmux.ts";
import type { TuiWorkerManifest } from "../shared/tui-worker-protocol.ts";
import { callTuiWorker } from "./tui-worker-client.ts";
import { TuiWorkerServer } from "./tui-worker-server.ts";
import { TuiNativeManager } from "./tui-native.ts";
import { TuiWorkerStore } from "./tui-worker-store.ts";
import { JobStore } from "../background-job/store.ts";
import { processGroupIdAsync, processIdentityEnvironment } from "../shared/process-identity.mjs";
import {
  readRetainedConversation,
  validateRetainedConversationFile,
} from "./retained-conversation.ts";

const exec = promisify(execFile);
const rawPi = process.env.PI_TUI_TEST_PI;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

for (const foreground of [false, true]) {
  test(
    `native launcher persists a real session header before tmux creation ` +
      `(foreground=${foreground})`,
    async () => {
      const root = await mkdtemp(join(tmpdir(), "pi-routing-tmux-"));
      const backend = new TuiWorkerTmux();
      const calls: string[][] = [];
      (backend as any).epoch = async () => "1:2";
      (backend as any).locate = async (_socket: string, pane: string, nonce: string) => ({
        socketPath: "/tmp/fake",
        serverEpoch: "1:2",
        sessionId: "$1",
        windowId: "@1",
        paneId: pane,
        ownershipNonce: nonce,
      });
      (backend as any).run = async (_socket: string, args: string[]) => {
        calls.push(args);
        if (args[0] === "new-window" || args[0] === "new-session") {
          const intentPath = join(root, "launch-intent.json");
          const intent = JSON.parse(await readFile(intentPath, "utf8"));
          assert.equal(intent.schemaVersion, 1);
          assert.equal(intent.presentation, foreground ? "foreground-staged" : "background");
          assert.equal(intent.ownerToken, await processIdentity(process.pid));
          assert.equal(intent.serverEpoch, "1:2");
          assert.equal(intent.socketPath, "/tmp/fake");
          const sessionHeader = JSON.parse(await readFile(join(root, "session.jsonl"), "utf8"));
          assert.equal(sessionHeader.type, "session");
          assert.equal(sessionHeader.cwd, root);
          assert.ok(sessionHeader.id, "the SDK identity exists before the worker process starts");
          const command = args[args.indexOf(";") - 1];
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
          return `%42 ${process.pid}`;
        }
        if (args.at(-1) === "#{pane_pid}") return String(process.pid);
        if (args.at(-1) === "#{pid}") return String(process.pid);
        return "";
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
          serverEpoch: "1:2",
          sessionId: "$1",
          windowId: "@1",
          paneId: "%1",
          ownershipNonce: "caller",
        },
        foreground,
        parentDisposition: "native",
        launcher: rawPi ?? "/nix/store/vjns3phzh830d4qyajb637z4fnk56n4n-pi-1.4.0/bin/pi",
        launchMode: "none",
        model: "provider/old-role",
      };
      const originalEnv = { ...process.env };
      try {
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
        const command = calls.flat().join(" ");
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
        assert.equal(savedPane.panePid, manifest.panePid);
        assert.equal(savedPane.paneProcessToken, manifest.paneProcessToken);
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
    },
  );
}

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
    const backend = new TuiWorkerTmux(),
      calls: string[][] = [];
    (backend as any).epoch = async () => "1:2";
    (backend as any).locate = async (_socket: string, pane: string, nonce: string) => ({
      socketPath: "/tmp/fake",
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: pane,
      ownershipNonce: nonce,
    });
    (backend as any).run = async (_socket: string, args: string[]) => {
      calls.push(args);
      if (args[0] === "new-window") {
        await unlink(alias);
        await symlink(retarget, alias);
        return `%42 ${process.pid}`;
      }
      if (args.at(-1) === "#{pane_pid}" || args.at(-1) === "#{pid}") return String(process.pid);
      return "";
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
          serverEpoch: "1:2",
          sessionId: "$1",
          windowId: "@1",
          paneId: "%1",
          ownershipNonce: "caller",
        },
        foreground: false,
        parentDisposition: "native",
        launcher: rawPi ?? "/nix/store/vjns3phzh830d4qyajb637z4fnk56n4n-pi-1.4.0/bin/pi",
        launchMode: "none",
      });
      assert.equal(manifest.activityCwd, target);
      assert.equal(
        calls.find((args) => args[0] === "new-window")?.[
          calls.find((args) => args[0] === "new-window")!.indexOf("-c") + 1
        ],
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

test("early worker exit names the worker's last log line", async () => {
  const root = await mkdtemp(join(tmpdir(), "worker-startup-log-"));
  const backend = new TuiWorkerTmux();
  const placement = { socketPath: "/fixture/tmux", paneId: "%42" };
  (backend as any).inspect = async () => ({ dead: true, placement, panePid: 42 });
  (backend as any).run = async () => "1|";
  try {
    await writeFile(
      join(root, "worker.log"),
      "pi-auto: Starting MicroVM Draft\npi-auto: Git Draft input preparation failed\n",
    );
    const manifest = {
      sessionFile: join(root, "session.jsonl"),
      workerEpoch: "epoch",
      execution: "tmux",
      presentation: "background",
      launchMode: "pi-auto-controller",
    } as TuiWorkerManifest;
    await assert.rejects(
      backend.waitReady(manifest, 100),
      /status 1\. pi-auto: Git Draft input preparation failed$/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("early worker exit retains bounded safe startup diagnostics", async () => {
  const root = await mkdtemp(join(tmpdir(), "worker-startup-exit-"));
  const backend = new TuiWorkerTmux();
  const placement = { socketPath: "/fixture/tmux", paneId: "%42" };
  (backend as any).inspect = async () => ({ dead: true, placement, panePid: 42 });
  (backend as any).run = async (_socket: string, args: string[]) => {
    assert.deepEqual(args.slice(0, 3), ["display-message", "-p", "-t"]);
    return "17|";
  };
  try {
    const manifest = {
      sessionFile: join(root, "session.jsonl"),
      workerEpoch: "epoch",
      execution: "tmux",
      presentation: "background",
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
      presentation: "background",
      launchMode: "guard-only",
    });
    assert.doesNotMatch(text, /credential-must-not-be-retained/);
    assert.ok(Buffer.byteLength(text) < 2048);
    assert.equal((await stat(join(root, "startup-failure.json"))).mode & 0o777, 0o600);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("early worker exit does not retain diagnostics after pane ownership changes", async () => {
  const root = await mkdtemp(join(tmpdir(), "worker-startup-replaced-"));
  const backend = new TuiWorkerTmux();
  const placement = { socketPath: "/fixture/tmux", paneId: "%42" };
  let inspections = 0;
  (backend as any).inspect = async () => ({
    dead: inspections++ === 0,
    placement: inspections > 1 ? { ...placement, paneId: "%43" } : placement,
    panePid: 42,
  });
  let paneReads = 0;
  (backend as any).run = async () => {
    paneReads++;
    throw new Error("must not read replaced pane");
  };
  const diagnosticPath = join(root, "startup-failure.json");
  try {
    const manifest = {
      sessionFile: join(root, "session.jsonl"),
      workerEpoch: "epoch",
      execution: "tmux",
      presentation: "background",
      launchMode: "none",
    } as TuiWorkerManifest;
    await assert.rejects(backend.waitReady(manifest, 100));
    assert.equal(paneReads, 0);
    await assert.rejects(readFile(diagnosticPath), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("startup timeout retains a safe trust diagnosis rather than terminal secrets", async () => {
  const root = await mkdtemp(join(tmpdir(), "worker-startup-diagnostic-"));
  const backend = new TuiWorkerTmux();
  const placement = { socketPath: "/fixture/tmux", paneId: "%42" };
  (backend as any).inspect = async () => ({ dead: false, placement });
  (backend as any).run = async () =>
    "Trust project folder?\nprivate-credential-must-not-be-retained";
  try {
    const manifest = {
      sessionFile: join(root, "session.jsonl"),
      workerEpoch: "epoch",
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
  const backend = new TuiWorkerTmux();
  const placement = { socketPath: "/fixture/tmux", paneId: "%42" };
  (backend as any).inspect = async () => {
    inspections.count++;
    await sleep(200); // a slow tmux server
    return { dead: false, placement, panePid: 42 };
  };
  (backend as any).run = async () => "";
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

test("a failed startup stops the live worker process group and removes its pane", async () => {
  const root = await mkdtemp(join(tmpdir(), "worker-startup-stop-"));
  // A process group leader, like a tmux pane process, with a child of its own.
  const child = spawn("sh", ["-c", "trap '' HUP; sleep 60 & wait"], {
    detached: true,
    stdio: "ignore",
  });
  const pid = child.pid!;
  const exited = new Promise((done) => child.once("exit", done));
  const token = await processIdentity(pid);
  const backend = new TuiWorkerTmux();
  const placement = {
    socketPath: "/fixture/tmux",
    serverEpoch: "1:2",
    sessionId: "$1",
    windowId: "@1",
    paneId: "%42",
    ownershipNonce: "nonce",
  };
  (backend as any).inspect = async () => ({
    dead: !(await processIsAlive(pid, token)),
    placement,
    panePid: pid,
  });
  const commands: string[][] = [];
  (backend as any).run = async (_socket: string, args: string[]) => {
    commands.push(args);
    return "";
  };
  try {
    const manifest = {
      groupId: `subagent-job-${"1".repeat(24)}`,
      workerEpoch: "epoch",
      controlSocket: join(root, "missing.sock"),
      sessionFile: join(root, "session.jsonl"),
      placement,
      panePid: pid,
      paneProcessToken: token,
    } as TuiWorkerManifest;
    await backend.stopFailedStartup(manifest, 2000);
    await exited;
    assert.equal(await processIsAlive(pid, token), false);
    const kill = commands.find((args) => args[0] === "if-shell");
    assert.ok(kill?.includes("kill-pane -t %42"));
    assert.match(kill!.join(" "), /#\{pane_dead\}/, "only a dead owned pane is removed");
  } finally {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {}
    await rm(root, { recursive: true, force: true });
  }
});

test("force stop targets only the boot-qualified authenticated pane process group", async () => {
  const root = await mkdtemp(join(tmpdir(), "worker-force-stop-"));
  const child = spawn("sh", ["-c", "trap '' HUP; sleep 60 & wait"], {
    detached: true,
    stdio: "ignore",
  });
  const pid = child.pid!;
  const exited = new Promise((done) => child.once("exit", done));
  const token = await processIdentity(pid);
  const environment = processIdentityEnvironment();
  const placement = {
    socketPath: "/fixture/tmux",
    serverEpoch: "1:2",
    sessionId: "$1",
    windowId: "@1",
    paneId: "%42",
    ownershipNonce: "nonce",
  };
  const manifest = {
    groupId: `subagent-job-${"1".repeat(24)}`,
    workerEpoch: "epoch",
    controlSocket: join(root, "control.sock"),
    sessionFile: join(root, "session.jsonl"),
    placement,
    panePid: pid,
    paneProcessToken: token,
    processBootId: environment.bootId,
    processPidNamespace: environment.pidNamespace,
  } as TuiWorkerManifest;
  const backend = new TuiWorkerTmux();
  (backend as any).inspect = async () => ({ dead: false, placement, panePid: pid });
  try {
    const proof = await backend.forceStopUnresponsive(manifest);
    await exited;
    assert.equal(proof.workerEpoch, manifest.workerEpoch);
    assert.equal(proof.paneId, placement.paneId);
    assert.equal(proof.panePid, pid);
    assert.equal(proof.processToken, token);
    assert.equal(proof.processBootId, environment.bootId);
    assert.equal(await processIsAlive(pid, token), false);

    const mismatch = spawn("sh", ["-c", "trap '' HUP; sleep 60 & wait"], {
      detached: true,
      stdio: "ignore",
    });
    const mismatchToken = await processIdentity(mismatch.pid!);
    const mismatchManifest = {
      ...manifest,
      panePid: mismatch.pid,
      paneProcessToken: mismatchToken,
      processBootId: "different-boot",
    } as TuiWorkerManifest;
    await assert.rejects(backend.forceStopUnresponsive(mismatchManifest));
    assert.equal(await processIsAlive(mismatch.pid!, mismatchToken), true);
    const validBoot = {
      ...mismatchManifest,
      processBootId: environment.bootId,
      processPidNamespace: environment.pidNamespace,
    } as TuiWorkerManifest;
    (backend as any).inspect = async () => ({
      dead: false,
      placement,
      panePid: mismatch.pid,
    });
    await assert.rejects(
      backend.forceStopUnresponsive({ ...validBoot, paneProcessToken: `${mismatch.pid}:0` }),
    );
    await assert.rejects(
      backend.forceStopUnresponsive({ ...validBoot, panePid: mismatch.pid! + 1 }),
    );
    await assert.rejects(
      backend.forceStopUnresponsive({
        ...validBoot,
        panePid: undefined,
        paneProcessToken: undefined,
      } as TuiWorkerManifest),
    );
    assert.equal(await processIsAlive(mismatch.pid!, mismatchToken), true);
    try {
      process.kill(-mismatch.pid!, "SIGKILL");
    } catch {}

    const otherGroup = spawn("sh", ["-c", "sleep 60"], { stdio: "ignore" });
    const otherToken = await processIdentity(otherGroup.pid!);
    const otherPgid = await processGroupIdAsync(otherGroup.pid!);
    assert.notEqual(otherPgid, otherGroup.pid);
    (backend as any).inspect = async () => ({
      dead: false,
      placement,
      panePid: otherGroup.pid,
    });
    await assert.rejects(
      backend.forceStopUnresponsive({
        ...manifest,
        panePid: otherGroup.pid,
        paneProcessToken: otherToken,
      } as TuiWorkerManifest),
    );
    assert.equal(await processIsAlive(otherGroup.pid!, otherToken), true);
    otherGroup.kill("SIGTERM");
  } finally {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {}
    await rm(root, { recursive: true, force: true });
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
  const launch = async (
    callerEnv: NodeJS.ProcessEnv,
    tmuxEnv: NodeJS.ProcessEnv,
    childId: string,
  ): Promise<NodeJS.ProcessEnv> => {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, callerEnv);
    const backend = new TuiWorkerTmux();
    const commands: string[] = [];
    const launcher = await realpath(process.execPath);
    (backend as any).epoch = async () => "1:2";
    (backend as any).locate = async (_socket: string, pane: string, nonce: string) => ({
      socketPath: "/tmp/fake",
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: pane,
      ownershipNonce: nonce,
    });
    (backend as any).run = async (_socket: string, args: string[]) => {
      if (args[0] === "new-window") {
        commands.push(args[args.indexOf(";") - 1]);
        return `%42 ${process.pid}`;
      }
      if (args[0] === "display-message") return String(process.pid);
      return "";
    };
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
        serverEpoch: "1:2",
        sessionId: "$1",
        windowId: "@1",
        paneId: "%1",
        ownershipNonce: "caller",
      },
      foreground: false,
      parentDisposition: "native",
      launcher: process.execPath,
      launchMode: "none",
    });
    const shell = commands[0];
    assert.ok(shell, "launch command must reach the tmux transport");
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
  } finally {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, originalEnv);
    await rm(root, { recursive: true, force: true });
  }
});

test("worker AgentSH environment comes from Main, never from the tmux server", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-worker-agentsh-env-"));
  const originalEnv = { ...process.env };
  const quoteShell = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
  const agentSH = (env: NodeJS.ProcessEnv) =>
    Object.fromEntries(Object.entries(env).filter(([name]) => /^(PI_)?AGENTSH_/.test(name)));
  const launch = async (
    callerEnv: NodeJS.ProcessEnv,
    tmuxEnv: NodeJS.ProcessEnv,
    childId: string,
    full: boolean,
  ): Promise<NodeJS.ProcessEnv> => {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, callerEnv);
    const backend = new TuiWorkerTmux();
    const commands: string[] = [];
    const launcher = await realpath(process.execPath);
    (backend as any).epoch = async () => "1:2";
    (backend as any).locate = async (_socket: string, pane: string, nonce: string) => ({
      socketPath: "/tmp/fake",
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: pane,
      ownershipNonce: nonce,
    });
    (backend as any).run = async (_socket: string, args: string[]) => {
      if (args[0] === "new-window") {
        commands.push(args[args.indexOf(";") - 1]);
        return `%42 ${process.pid}`;
      }
      if (args[0] === "display-message") return String(process.pid);
      return "";
    };
    const directory = join(root, childId);
    await backend.launch({
      directory,
      ownerSessionId: "parent-session",
      taskId: "task",
      groupId: `subagent-job-${"1".repeat(24)}`,
      childId,
      attempt: 1,
      cwd: root,
      caller: {
        socketPath: "/tmp/fake",
        serverEpoch: "1:2",
        sessionId: "$1",
        windowId: "@1",
        paneId: "%1",
        ownershipNonce: "caller",
      },
      foreground: false,
      parentDisposition: full ? "full" : "native",
      launcher: process.execPath,
      launchMode: full ? "agentsh-child" : "none",
      ...(full
        ? {
            agentSHChildEnvironment: {
              AGENTSH_SESSION_SUPERVISOR: "unix:///run/agentsh/main.sock",
              AGENTSH_SESSION_ID: "main-session",
              AGENTSH_SESSION_SUPERVISOR_GENERATION: "3",
              AGENTSH_SESSION_SUPERVISOR_INCARNATION: "main-incarnation",
              AGENTSH_CHILD_CAPABILITY: "c".repeat(43),
            },
          }
        : {}),
    });
    // Run the whole gate shell, with the launcher swapped for an environment probe.
    await writeFile(join(directory, "launch-ready"), "ready\n");
    const shell = commands[0];
    assert.ok(shell, "launch command must reach the tmux transport");
    const launcherAt = shell.lastIndexOf(`${quoteShell(launcher)} '--session'`);
    assert.ok(launcherAt > 0, "launch command retains its env prefix");
    const probe =
      shell.slice(0, launcherAt) +
      `${quoteShell(process.execPath)} '-e' ` +
      quoteShell("process.stdout.write(JSON.stringify(process.env))");
    const result = spawnSync("/bin/sh", ["-c", probe], { env: tmuxEnv, encoding: "utf8" });
    assert.equal(result.status, 0, JSON.stringify({ stderr: result.stderr, error: result.error }));
    return JSON.parse(result.stdout) as NodeJS.ProcessEnv;
  };
  // A tmux server started by an older supervised Main.
  const tmuxServer = {
    PATH: originalEnv.PATH,
    AGENTSH_SESSION_SUPERVISOR: "unix:///run/agentsh/old.sock",
    AGENTSH_SESSION_ID: "old-session",
    AGENTSH_SESSION_SUPERVISOR_GENERATION: "1",
    AGENTSH_SESSION_SUPERVISOR_INCARNATION: "old-incarnation",
    AGENTSH_SESSION_EVENT_URL: "http://old",
    AGENTSH_CONFIG: "/old/agentsh.yaml",
    PI_AGENTSH_POLICY: "old-policy",
    PI_AGENTSH_WORKSPACE_MODE: "shadow",
    PI_AGENTSH_UNATTENDED: "1",
    PI_AGENTSH_TARGET_KIND: "ssh",
  };
  try {
    // A pi-unsafe Main has no AgentSH environment, so its worker has none either.
    const unsafe = await launch(
      { HOME: "/home/user", PI_CODING_AGENT_DIR: "/agent" },
      tmuxServer,
      "subagent-child-333333333333333333333333",
      false,
    );
    assert.deepEqual(agentSH(unsafe), {});

    const main = {
      HOME: "/home/user",
      PI_CODING_AGENT_DIR: "/agent",
      PI_SUPERVISED: "1",
      AGENTSH_CONFIG: "/main/agentsh.yaml",
      PI_AGENTSH_POLICY: "pi-supervised",
      PI_AGENTSH_WORKSPACE_MODE: "direct",
      PI_AGENTSH_TARGET_KIND: "local",
      AGENTSH_DETACHED_CONTROL_TOKEN: "main-secret",
    };
    const supervised = await launch(
      main,
      tmuxServer,
      "subagent-child-444444444444444444444444",
      true,
    );
    assert.deepEqual(agentSH(supervised), {
      AGENTSH_CONFIG: main.AGENTSH_CONFIG,
      PI_AGENTSH_POLICY: main.PI_AGENTSH_POLICY,
      PI_AGENTSH_WORKSPACE_MODE: main.PI_AGENTSH_WORKSPACE_MODE,
      PI_AGENTSH_TARGET_KIND: main.PI_AGENTSH_TARGET_KIND,
      AGENTSH_SESSION_SUPERVISOR: "unix:///run/agentsh/main.sock",
      AGENTSH_SESSION_ID: "main-session",
      AGENTSH_SESSION_SUPERVISOR_GENERATION: "3",
      AGENTSH_SESSION_SUPERVISOR_INCARNATION: "main-incarnation",
      AGENTSH_CHILD_CAPABILITY: "c".repeat(43),
    });
  } finally {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, originalEnv);
    await rm(root, { recursive: true, force: true });
  }
});

test("launcher authority contract fails closed on missing/mismatched/full mode", () => {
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
});

test("full AgentSH launches use the agentsh-child mode only with a fresh child", () => {
  const env = { PI_TUI_WORKER_LAUNCHER: "/nix/store/example/bin/pi" };
  assert.deepEqual(tuiWorkerLaunchContract("full", env, true), {
    launcher: "/nix/store/example/bin/pi",
    launchMode: "agentsh-child",
  });
  assert.throws(() => tuiWorkerLaunchContract("full", env, false), /fresh child capability/);
  assert.throws(() =>
    tuiWorkerLaunchContract("native", { ...env, PI_TUI_WORKER_LAUNCH_MODE: "none" }, true),
  );
  assert.throws(() => tuiWorkerLaunchContract("unavailable", env, true));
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
  const previousRemote = process.env.PI_AGENTSH_REMOTE;
  process.env.PI_TUI_PI_AUTO_CONTROLLER_LAUNCHER = launcher;
  try {
    const manager: any = Object.create(TuiNativeManager.prototype);
    manager.disposition = () => "full";
    manager.piAutoControllerReady = () => true;
    assert.deepEqual(manager.workerLaunchContract(piAuto), {
      launcher,
      launchMode: "pi-auto-controller",
    });
    assert.throws(() => manager.workerLaunchContract({ ...base, backend: "native" }));
    manager.piAutoControllerReady = () => false;
    assert.throws(() => manager.workerLaunchContract(piAuto));
    process.env.PI_AGENTSH_REMOTE = "ssh";
    manager.piAutoControllerReady = () => true;
    assert.throws(() => manager.workerLaunchContract(piAuto));
  } finally {
    if (previous === undefined) delete process.env.PI_TUI_PI_AUTO_CONTROLLER_LAUNCHER;
    else process.env.PI_TUI_PI_AUTO_CONTROLLER_LAUNCHER = previous;
    if (previousRemote === undefined) delete process.env.PI_AGENTSH_REMOTE;
    else process.env.PI_AGENTSH_REMOTE = previousRemote;
  }
});

test("public reap retries after prepare_reap refusal and stops its exact group", async () => {
  const root = await mkdtemp(join(tmpdir(), "worker-reap-retry-stop-"));
  const directory = root;
  const store = new TuiWorkerStore(directory, true);
  const child = spawn("sh", ["-c", "trap '' HUP; sleep 60 & wait"], {
    detached: true,
    stdio: "ignore",
  });
  const panePid = child.pid!;
  const paneProcessToken = await processIdentity(panePid);
  const host = processIdentityEnvironment();
  const placement = {
    socketPath: join(root, "tmux.sock"),
    serverEpoch: await processIdentity(process.pid),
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
    workerEpoch: "e".repeat(32),
    controlToken: "f".repeat(64),
    controlSocket: join(directory, "control.sock"),
    sessionFile: join(directory, "session.jsonl"),
    placement,
    panePid,
    paneProcessToken,
    processBootId: host.bootId,
    processPidNamespace: host.pidNamespace,
    launchMode: "none",
    presentation: "background",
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
  const backend = new TuiWorkerTmux();
  (backend as any).workerStatusTimeoutMs = 100;
  let stopped = false;
  (backend as any).inspect = async () => ({ dead: stopped, panePid, placement });
  const paneRemovals: string[][] = [];
  (backend as any).run = async (_socket: string, args: string[]) => {
    paneRemovals.push(args);
    assert.equal(args[0], "if-shell");
    return "";
  };
  let stopCalls = 0;
  const stop = backend.forceStopUnresponsive.bind(backend);
  (backend as any).forceStopUnresponsive = async (target: TuiWorkerManifest) => {
    stopCalls++;
    assert.equal(target.panePid, panePid);
    assert.equal(target.paneProcessToken, paneProcessToken);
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
    assert.equal(await processIsAlive(panePid, paneProcessToken), true);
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
    assert.equal(await processIsAlive(panePid, paneProcessToken), true);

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
    assert.equal(durableStopProof.processToken, paneProcessToken);
    assert.equal(durableStopProof.processBootId, host.bootId);
    assert.equal(await processIsAlive(panePid, paneProcessToken), false);
    const tombstone = JSON.parse(await readFile(store.path("reaped.json"), "utf8"));
    assert.equal(tombstone.workerEpoch, manifest.workerEpoch);
    assert.equal(tombstone.paneId, placement.paneId);
    assert.equal(tombstone.forced, true);
    assert.equal(tombstone.reason, "Retry an earlier idle cleanup refusal");
    assert.equal(paneRemovals.length, 1);
    assert.equal(paneRemovals[0][3], placement.paneId);
  } finally {
    await worker.close().catch(() => {});
    if (hangingServer) await new Promise<void>((resolve) => hangingServer!.close(() => resolve()));
    try {
      process.kill(-panePid, "SIGKILL");
    } catch {}
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "a fresh public reap retries status after prepare_reap refusal and stops the exact worker group",
  { skip: process.platform !== "linux" },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "worker-reap-retry-stop-"));
    const store = new TuiWorkerStore(root, true);
    const pane = spawn("sh", ["-c", "trap '' HUP; sleep 60 & wait"], {
      detached: true,
      stdio: "ignore",
    });
    const panePid = pane.pid!;
    const paneProcessToken = await processIdentity(panePid);
    const host = processIdentityEnvironment();
    const placement = {
      socketPath: join(root, "tmux.sock"),
      serverEpoch: await processIdentity(process.pid),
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
      workerEpoch: "e".repeat(32),
      controlToken: "f".repeat(64),
      controlSocket: join(root, "control.sock"),
      sessionFile: join(root, "session.jsonl"),
      placement,
      panePid,
      paneProcessToken,
      processBootId: host.bootId,
      processPidNamespace: host.pidNamespace,
      launchMode: "none",
      presentation: "background",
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
    const backend = new TuiWorkerTmux();
    (backend as any).workerStatusTimeoutMs = 1000;
    let stopped = false;
    (backend as any).inspect = async () => ({ dead: stopped, panePid, placement });
    const paneRemovals: string[][] = [];
    (backend as any).run = async (_socket: string, args: string[]) => {
      paneRemovals.push(args);
      assert.equal(args[0], "if-shell");
      return "";
    };
    let stopCalls = 0;
    const stop = backend.forceStopUnresponsive.bind(backend);
    let hangingServer: ReturnType<typeof createServer> | undefined;
    const hangingRequests: any[] = [];
    (backend as any).forceStopUnresponsive = async (target: TuiWorkerManifest) => {
      stopCalls++;
      assert.equal(target.panePid, panePid);
      assert.equal(target.paneProcessToken, paneProcessToken);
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
      assert.equal(await processIsAlive(panePid, paneProcessToken), true);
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
      assert.equal(await processIsAlive(panePid, paneProcessToken), false);
      const tombstone = JSON.parse(await readFile(store.path("reaped.json"), "utf8"));
      assert.equal(tombstone.workerEpoch, manifest.workerEpoch);
      assert.equal(tombstone.paneId, placement.paneId);
      assert.equal(tombstone.forced, true);
      assert.equal(tombstone.reason, "Retry an earlier idle cleanup refusal");
      assert.equal(paneRemovals.length, 1);
      assert.equal(paneRemovals[0][3], placement.paneId);
    } finally {
      await worker.close().catch(() => {});
      if (hangingServer?.listening)
        await new Promise<void>((resolve) => hangingServer!.close(() => resolve()));
      try {
        process.kill(-panePid, "SIGKILL");
      } catch {}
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
    const pane = spawn("sh", ["-c", "trap '' HUP; sleep 60 & wait"], {
      detached: true,
      stdio: "ignore",
    });
    const panePid = pane.pid!;
    const paneProcessToken = await processIdentity(panePid);
    const host = processIdentityEnvironment();
    const owner = "retry-parent";
    const groupId = `subagent-job-${"b".repeat(24)}`;
    const childId = `subagent-child-${"c".repeat(24)}`;
    const taskId = `subagent-task-${"d".repeat(24)}`;
    const placement = {
      socketPath: join(root, "tmux.sock"),
      serverEpoch: await processIdentity(process.pid),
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
      workerEpoch: "f".repeat(32),
      controlToken: "1".repeat(64),
      controlSocket: join(workerDirectory, "control.sock"),
      sessionFile: join(workerDirectory, "session.jsonl"),
      placement,
      panePid,
      paneProcessToken,
      processBootId: host.bootId,
      processPidNamespace: host.pidNamespace,
      launchMode: "none",
      presentation: "background",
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
    const backend = new TuiWorkerTmux();
    (backend as any).workerStatusTimeoutMs = 1000;
    let stopped = false;
    (backend as any).inspect = async () => ({ dead: stopped, panePid, placement });
    const paneRemovals: string[][] = [];
    (backend as any).run = async (_socket: string, args: string[]) => {
      paneRemovals.push(args);
      assert.equal(args[0], "if-shell");
      return "";
    };
    let stopCalls = 0;
    let signalCalls = 0;
    const stop = backend.forceStopUnresponsive.bind(backend);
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
    (backend as any).forceStopUnresponsive = async (target: TuiWorkerManifest) => {
      stopCalls++;
      if (await processIsAlive(panePid, paneProcessToken)) signalCalls++;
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
      parentOwnerToken: await processIdentity(process.pid),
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
        childRecord.forceStopProof.processToken,
        paneProcessToken,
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
      assert.equal(await processIsAlive(panePid, paneProcessToken), false);
      assert.equal(paneRemovals.length, 1);
      assert.equal(paneRemovals[0][3], placement.paneId);
    } finally {
      await worker.close().catch(() => {});
      if (hangingServer?.listening)
        await new Promise<void>((resolve) => hangingServer!.close(() => resolve()));
      staleStatusConnection?.destroy();
      if (staleStatusServer?.listening)
        await new Promise<void>((resolve) => staleStatusServer!.close(() => resolve()));
      try {
        process.kill(-panePid, "SIGKILL");
      } catch {}
      await manager.shutdown(false);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "inspection retries vanished /proc only with fresh owned tmux death evidence",
  { skip: process.platform !== "linux" },
  async (t) => {
    // Outside Linux's PID range; this deterministically models exit between the
    // tmux live snapshot and /proc read without racing a real process scheduler.
    const vanishedPid = 2147483647;
    await assert.rejects(processIdentity(vanishedPid), { code: "ENOENT" });
    const epoch = await processIdentity(process.pid);
    const root = await mkdtemp(join(tmpdir(), "pi-tui-inspect-"));
    const manifest = {
      groupId: "owned-group",
      workerEpoch: "worker-epoch",
      sessionFile: join(root, "session.jsonl"),
      panePid: vanishedPid,
      paneProcessToken: `${vanishedPid}:123`,
      placement: {
        socketPath: "/fixture/tmux.sock",
        serverEpoch: epoch,
        sessionId: "$1",
        windowId: "@1",
        paneId: "%1",
        ownershipNonce: "owned-nonce",
      },
    } as TuiWorkerManifest;
    const live = `owned-nonce|owned-group|0|${vanishedPid}`;
    const dead = `owned-nonce|owned-group|1|${vanishedPid}`;
    const fixture = (snapshots: string[], changeEpoch = false) => {
      const backend = new TuiWorkerTmux();
      let reads = 0,
        kills = 0,
        epochs = 0;
      // Stub only the tmux transport; production /proc reads and reap logic run.
      (backend as any).run = async (socket: string, args: string[]) => {
        assert.equal(socket, manifest.placement.socketPath);
        if (args.at(-1) === "#{pid}") {
          epochs++;
          return String(changeEpoch && epochs > 1 ? process.ppid : process.pid);
        }
        if (args.at(-1) === "#{session_id}|#{window_id}|#{pane_id}") return "$1|@1|%1";
        if (args.at(-1)?.includes("#{pane_dead}"))
          return snapshots[Math.min(reads++, snapshots.length - 1)];
        if (args[0] === "if-shell") {
          kills++;
          assert(args[4].includes("#{pane_dead}"));
          return "";
        }
        throw new Error(`Unexpected tmux command: ${args.join(" ")}`);
      };
      return { backend, reads: () => reads, kills: () => kills };
    };
    try {
      await t.test(
        "reap succeeds after revalidated dead snapshot and remains idempotent",
        async () => {
          const f = fixture([live, dead]);
          const store = new TuiWorkerStore(root);
          const state = store.readState();
          state.sealed = true;
          state.reapReservation = "verified-reservation";
          state.jobCleanup = {
            workerEpoch: manifest.workerEpoch,
            artifact: store.artifact("job-cleanup", 1, {
              workerEpoch: manifest.workerEpoch,
              report: { jobs: [], subagents: { groups: [] } },
            }),
          };
          store.writeState(state);
          await f.backend.reap(manifest);
          assert.equal(f.reads(), 3, "reap must reverify immediately before deletion");
          assert.equal(f.kills(), 1);
          await f.backend.reap(manifest);
          assert.equal(f.kills(), 1);
        },
      );
      await t.test("ESRCH follows the owned snapshot retry without bypassing guards", async (t) => {
        const nativeFs = createRequire(import.meta.url)("node:fs/promises");
        const originalReadFile = nativeFs.readFile;
        const serverPid = vanishedPid - 1;
        let errorCode = "ESRCH";
        nativeFs.readFile = async (path: unknown, ...args: unknown[]) => {
          if (path === `/proc/${vanishedPid}/stat` || path === `/proc/${serverPid}/stat`)
            throw Object.assign(new Error("Process entry disappeared"), { code: errorCode });
          return originalReadFile(path, ...args);
        };
        syncBuiltinESMExports();
        try {
          await t.test("rechecks before accepting a dead owned pane", async () => {
            const f = fixture([live, dead]);
            const result = await f.backend.inspect(manifest);
            assert.equal(result.dead, true);
            assert.equal(result.panePid, vanishedPid);
            assert.equal(f.reads(), 2);
            assert.equal(f.kills(), 0);
          });
          for (const [name, snapshot] of [
            ["nonce", dead.replace("owned-nonce", "foreign-nonce")],
            ["group", dead.replace("owned-group", "foreign-group")],
            ["PID", dead.replace(String(vanishedPid), String(process.pid))],
          ])
            await t.test(`refuses changed ${name} after ESRCH`, async () => {
              const f = fixture([live, snapshot]);
              await assert.rejects(f.backend.inspect(manifest));
              assert.equal(f.reads(), 2);
              assert.equal(f.kills(), 0);
            });
          await t.test("keeps retries bounded while tmux still reports live", async () => {
            const f = fixture([live]);
            await assert.rejects(f.backend.inspect(manifest), { code: "ESRCH" });
            assert.equal(f.reads(), 3);
            assert.equal(f.kills(), 0);
          });
          await t.test("does not retry unrelated proc errors", async () => {
            errorCode = "EACCES";
            const f = fixture([live, dead]);
            await assert.rejects(f.backend.inspect(manifest), { code: "EACCES" });
            assert.equal(f.reads(), 1);
            assert.equal(f.kills(), 0);
            errorCode = "ESRCH";
          });
          await t.test(
            "reconciles a missing server only with both process identities gone",
            async () => {
              const gone = {
                ...manifest,
                placement: { ...manifest.placement, serverEpoch: `${serverPid}:456` },
              };
              const f = fixture([live]);
              (f.backend as any).run = async () => {
                throw Object.assign(new Error("Private server disappeared"), { code: "ENOENT" });
              };
              const result = await f.backend.inspect(gone);
              assert.equal(result.dead, true);
              assert.equal(result.gone, true);
              assert.equal(f.kills(), 0);
            },
          );
        } finally {
          nativeFs.readFile = originalReadFile;
          syncBuiltinESMExports();
        }
      });
      await t.test(
        "hard-killed worker cancels and reaps its native jobs without a cleanup seal",
        async () => {
          await rm(join(root, "reaped.json"), { force: true });
          await rm(join(root, "state.json"), { force: true });
          await writeFile(
            manifest.sessionFile,
            `${JSON.stringify({ type: "session", id: "known-session" })}\n`,
          );
          const agentDir = await mkdtemp(join(tmpdir(), "hard-killed-agent-"));
          const jobs = new JobStore(join(agentDir, "state", "background-jobs-v1"));
          await jobs.initialize();
          const jobId = `job-${"a".repeat(24)}`;
          await jobs.create(
            {
              schemaVersion: 1,
              id: jobId,
              sessionId: "known-session",
              command: "fixture",
              cwd: root,
              shell: "/bin/sh",
              ownerPid: vanishedPid,
              ownerToken: `${vanishedPid}:123`,
              createdAt: new Date().toISOString(),
            },
            "fixture",
            "",
          );
          await writeFile(jobs.path(jobId, "output.log"), "", { mode: 0o600 });
          const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
          process.env.PI_CODING_AGENT_DIR = agentDir;
          try {
            const running = fixture([dead]);
            await running.backend.reap(manifest);
            assert.equal(running.kills(), 1);
            assert.equal(await jobs.exists(jobs.jobDir(jobId)), false);
          } finally {
            if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
            else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
            await rm(agentDir, { recursive: true, force: true });
            await rm(join(root, "reaped.json"), { force: true });
            await rm(join(root, "state.json"), { force: true });
          }
        },
      );
      await t.test(
        "old job-only cleanup proof cannot authorize deletion with unknown descendants",
        async () => {
          await writeFile(
            manifest.sessionFile,
            `${JSON.stringify({ type: "session", id: "known-session" })}\n`,
          );
          const f = fixture([dead]);
          const store = new TuiWorkerStore(root);
          const state = store.readState();
          state.sealed = true;
          state.reapReservation = "old-reservation";
          state.jobCleanup = {
            workerEpoch: manifest.workerEpoch,
            artifact: store.artifact("job-cleanup", 2, {
              workerEpoch: manifest.workerEpoch,
              report: { jobs: [] },
            }),
          };
          store.writeState(state);
          await assert.rejects(f.backend.reap(manifest));
          assert.equal(f.kills(), 0);
        },
      );
      for (const [name, snapshot] of [
        ["nonce", dead.replace("owned-nonce", "foreign-nonce")],
        ["group", dead.replace("owned-group", "foreign-group")],
        ["PID", dead.replace(String(vanishedPid), String(process.pid))],
      ] as const)
        await t.test(`rejects changed ${name} on retry`, async () => {
          const f = fixture([live, snapshot]);
          await assert.rejects(f.backend.inspect(manifest));
          assert.equal(f.kills(), 0);
        });
      const liveManifest = {
        ...manifest,
        panePid: process.pid,
        paneProcessToken: await processIdentity(process.pid),
      };
      for (const [name, response] of [
        ["nonce", `foreign-nonce|owned-group|0|${process.pid}`],
        ["group", `owned-nonce|foreign-group|0|${process.pid}`],
        ["PID", `owned-nonce|owned-group|0|${process.pid + 1}`],
      ])
        await t.test(`refuses a valid changed ${name} immediately`, async () => {
          const f = fixture([response]);
          await assert.rejects(f.backend.inspect(liveManifest));
          assert.equal(f.reads(), 1);
          assert.equal(f.kills(), 0);
        });
      for (const [name, response] of [
        ["nonce", "foreign-nonce|owned-group|1|"],
        ["group", "owned-nonce|foreign-group|1|"],
      ])
        await t.test(`empty PID does not bypass changed ${name}`, async () => {
          const f = fixture([response]);
          await assert.rejects(f.backend.inspect(manifest));
          assert.equal(f.reads(), 1);
          assert.equal(f.kills(), 0);
        });
      await t.test("dead owned pane with an empty PID uses saved process proof", async () => {
        const f = fixture(["owned-nonce|owned-group|1|"]);
        const result = await f.backend.inspect(manifest);
        assert.equal(result.dead, true);
        assert.equal(result.panePid, vanishedPid);
        assert.equal(result.panePidAvailable, false);
        assert.equal(f.reads(), 1);
        assert.equal(f.kills(), 0);
      });
      const removedPane = (listed: string) => {
        const backend = new TuiWorkerTmux();
        (backend as any).run = async (_socket: string, args: string[]) => {
          if (args.at(-1) === "#{pid}") return String(process.pid);
          if (args.at(-1)?.includes("#{pane_dead}"))
            throw Object.assign(new Error("can't find pane"), { code: 1 });
          if (args[0] === "list-panes") return listed;
          throw new Error(`Unexpected tmux command: ${args.join(" ")}`);
        };
        return backend;
      };
      await t.test("a removed pane whose process is gone counts as gone", async () => {
        const result = await removedPane("%7\n%9").inspect(manifest);
        assert.equal(result.dead, true);
        assert.equal(result.gone, true);
      });
      await t.test("a removed pane whose process is live is not proof", async () => {
        await assert.rejects(removedPane("%7\n%9").inspect(liveManifest));
      });
      await t.test("a still listed pane that fails inspection is not proof", async () => {
        const paneId = manifest.placement.paneId;
        await assert.rejects(removedPane(`%7\n${paneId}`).inspect(manifest));
      });
      await t.test("empty PID reap preserves owner and epoch guards at mutation", async () => {
        const reapRoot = join(root, "empty-pid-reap");
        const reapManifest = { ...manifest, sessionFile: join(reapRoot, "session.jsonl") };
        const store = new TuiWorkerStore(reapRoot, true);
        const state = store.readState();
        state.sealed = true;
        state.reapReservation = "verified-reservation";
        state.jobCleanup = {
          workerEpoch: reapManifest.workerEpoch,
          artifact: store.artifact("job-cleanup", 1, {
            workerEpoch: reapManifest.workerEpoch,
            report: { jobs: [], subagents: { groups: [] } },
          }),
        };
        store.writeState(state);
        const f = fixture(["owned-nonce|owned-group|1|"]);
        let boundary = "";
        const run = (f.backend as any).run;
        (f.backend as any).run = async (socket: string, args: string[]) => {
          if (args[0] === "if-shell") boundary = args[4];
          return await run(socket, args);
        };
        await f.backend.reap(reapManifest);
        assert.equal(f.reads(), 2);
        assert.equal(f.kills(), 1);
        assert.ok(boundary.includes("#{@pi_tui_worker_nonce}"));
        assert.ok(boundary.includes("#{@pi_subagent_group_id}"));
        assert.ok(boundary.includes(`#{==:#{pid},${process.pid}}`));
        assert.ok(boundary.includes("#{==:#{pane_pid},}"));
        assert.ok(boundary.includes("#{pane_dead}"));
      });
      await t.test("empty PID refuses reap while the saved process identity is live", async () => {
        const livePidDirectory = join(root, "live-empty-pid");
        await mkdir(livePidDirectory, { recursive: true, mode: 0o700 });
        const livePidManifest = {
          ...liveManifest,
          sessionFile: join(livePidDirectory, "session.jsonl"),
        };
        const f = fixture(["owned-nonce|owned-group|1|"]);
        await assert.rejects(f.backend.reap(livePidManifest));
        assert.equal(f.reads(), 1);
        assert.equal(f.kills(), 0);
        await assert.rejects(readFile(join(root, "live-empty-pid", "reaped.json")), {
          code: "ENOENT",
        });
      });
      await t.test("live pane with an empty PID remains malformed", async () => {
        const f = fixture(["owned-nonce|owned-group|0|"]);
        await assert.rejects(f.backend.inspect(liveManifest));
        // A partial reply is read again a bounded number of times (#358), then fails.
        assert.equal(f.reads(), 4);
        assert.equal(f.kills(), 0);
      });
      await t.test(
        "does not infer death when replacement server sees the live pane PID",
        async () => {
          const liveManifest = {
            ...manifest,
            panePid: process.pid,
            paneProcessToken: await processIdentity(process.pid),
          };
          const f = fixture([`owned-nonce|owned-group|0|${process.pid}`], true);
          (f.backend as any).epoch = async () => "999999:5";
          await assert.rejects(f.backend.inspect(liveManifest));
          assert.equal(f.reads(), 0, "replacement server pane must not be queried");
        },
      );
      await t.test(
        "replacement server proves a reused pane PID belongs to another process",
        async () => {
          const reusedPidManifest = {
            ...manifest,
            panePid: process.pid,
            paneProcessToken: `${process.pid}:0`,
          };
          const f = fixture([`owned-nonce|owned-group|0|${process.pid}`], true);
          (f.backend as any).epoch = async () => "999999:5";
          const result = await f.backend.inspect(reusedPidManifest);
          assert.equal(result.dead, true);
          assert.equal(result.gone, true);
          assert.equal(result.placement, manifest.placement);
          assert.equal(f.reads(), 0, "replacement server pane must not be queried");
        },
      );
      await t.test("missing socket and live recorded server remain uncertain", async () => {
        const f = fixture([live]);
        (f.backend as any).epoch = async () => {
          throw Object.assign(new Error("Missing socket. No server responded."), {
            code: "ENOENT",
          });
        };
        (f.backend as any).run = async () => {
          throw new Error("Unexpected pane request. Socket is missing.");
        };
        await assert.rejects(f.backend.inspect(manifest));
        assert.equal(f.reads(), 0);
      });
      await t.test("missing socket proves death only when both processes are gone", async () => {
        const f = fixture([live]);
        (f.backend as any).epoch = async () => {
          throw Object.assign(new Error("Missing socket. No server responded."), {
            code: "ENOENT",
          });
        };
        const goneManifest = {
          ...manifest,
          placement: { ...manifest.placement, serverEpoch: `${vanishedPid}:456` },
        };
        const result = await f.backend.inspect(goneManifest);
        assert.equal(result.dead, true);
        assert.equal(result.gone, true);
        assert.equal(f.reads(), 0);
      });
      await t.test("dead server with live pane process remains uncertain", async () => {
        const f = fixture([live]);
        (f.backend as any).epoch = async () => {
          throw Object.assign(new Error("Missing socket. No server responded."), {
            code: "ENOENT",
          });
        };
        const liveManifest = {
          ...manifest,
          panePid: process.pid,
          paneProcessToken: await processIdentity(process.pid),
          placement: { ...manifest.placement, serverEpoch: `${vanishedPid}:456` },
        };
        await assert.rejects(f.backend.inspect(liveManifest));
        assert.equal(f.reads(), 0);
      });
      await t.test("malformed recorded process identity is not classified as gone", async () => {
        const malformedManifest = {
          ...manifest,
          panePid: process.pid,
          paneProcessToken: `${process.pid}:fixture`,
        };
        const f = fixture([`owned-nonce|owned-group|1|${process.pid}`], true);
        await assert.rejects(f.backend.inspect(malformedManifest));
        assert.equal(f.reads(), 1, "only the old server snapshot may be queried");
      });
      await t.test("unprovable process state is not classified as gone", async () => {
        const f = fixture([dead], true);
        (f.backend as any).proveRestartedWorkerGone = async () => false;
        await assert.rejects(f.backend.inspect(manifest));
        assert.equal(f.reads(), 1, "only the old server snapshot may be queried");
      });
      await t.test(
        "no-force reap marks only a proven vanished placement and is idempotent",
        async () => {
          const agentDir = join(root, "isolated-agent");
          await mkdir(agentDir, { recursive: true, mode: 0o700 });
          const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
          process.env.PI_CODING_AGENT_DIR = agentDir;
          await writeFile(
            manifest.sessionFile,
            `${JSON.stringify({ type: "session", id: "isolated-session" })}\n`,
            { mode: 0o600 },
          );
          const backend = new TuiWorkerTmux();
          let killCalls = 0;
          (backend as any).inspect = async () => ({
            dead: true,
            gone: true,
            panePid: manifest.panePid,
            placement: manifest.placement,
          });
          (backend as any).run = async () => {
            killCalls++;
            throw new Error("Unexpected tmux request. Placement is gone.");
          };
          try {
            await backend.reap(manifest);
            await backend.reap(manifest);
            const tombstone = JSON.parse(await readFile(join(root, "reaped.json"), "utf8"));
            assert.equal(tombstone.placementGone, true);
            assert.equal(killCalls, 0);
          } finally {
            if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
            else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
          }
        },
      );
      await t.test(
        "configured verification blocks no-force reap of a vanished placement",
        async () => {
          await rm(join(root, "reaped.json"), { force: true });
          const backend = new TuiWorkerTmux();
          (backend as any).inspect = async () => ({ dead: true, gone: true });
          let killCalls = 0;
          (backend as any).run = async () => {
            killCalls++;
            throw new Error("Unexpected tmux request. Verification blocks reap.");
          };
          await assert.rejects(
            backend.reap({ ...manifest, verification: [{ command: "true" }] } as any),
          );
          assert.equal(killCalls, 0);
          await assert.rejects(readFile(join(root, "reaped.json")), { code: "ENOENT" });
        },
      );
      await t.test("missing /proc never implies death and retry count is bounded", async () => {
        const f = fixture([live]);
        await assert.rejects(f.backend.inspect(manifest), { code: "ENOENT" });
        assert.equal(f.reads(), 3);
        assert.equal(f.kills(), 0);
      });
      await t.test("live process token mismatch is not retried or treated as death", async () => {
        const f = fixture([`owned-nonce|owned-group|0|${process.pid}`]);
        await assert.rejects(
          f.backend.inspect({
            ...manifest,
            panePid: process.pid,
            paneProcessToken: `${process.pid}:0`,
          }),
          Error,
        );
        assert.equal(f.reads(), 1);
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "real Pi TUI: local keyboard, observer crash, same-process promotion, retained completion and " +
    "idle-only reap",
  { skip: !rawPi, timeout: 90_000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-tui-"));
    const socket = join(root, "tmux.sock"),
      config = join(root, "agent");
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = config;
    const tmux = async (...args: string[]) =>
      (await exec("tmux", ["-S", socket, ...args], { timeout: 5000 })).stdout.trim();
    await mkdir(config, { mode: 0o700 });
    await writeFile(
      join(config, "settings.json"),
      JSON.stringify({
        extensions: [
          fileURLToPath(new URL("./tui-worker-test-provider.ts", import.meta.url)),
          fileURLToPath(new URL("./tui-worker-test-empty-jobs.ts", import.meta.url)),
          fileURLToPath(new URL("../../questionnaire/index.ts", import.meta.url)),
          fileURLToPath(new URL("../../background-job/index.ts", import.meta.url)),
          fileURLToPath(new URL("./tui-worker-extension.ts", import.meta.url)),
        ],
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
      const workerDir = join(root, "worker");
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
        foreground: true,
        parentDisposition: "native",
        launcher: rawPi,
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
      // raw launch is the one Pi process
      assert.equal((await backend.inspect(manifest)).panePid, piPid);
      assert.equal((await backend.inspect(manifest)).dead, false);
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
      // A pre-existing local job/sibling stays in the same group window on promotion.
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
        directory: join(root, "second"),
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
      const promoted = await backend.promote([manifest, second], caller);
      manifest = promoted[0];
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
        ((await callTuiWorker(promoted[1], { operation: "status" })) as any).data.pid,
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
      assert.equal(
        await tmux("show-option", "-wqv", "-t", manifest.placement.windowId, "@pi_infrastructure"),
        "0",
      );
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
      await backend.reap(promoted[1]);
      // A background single creates a fresh visible window in the caller session.
      const single = await backend.launch({
        ...input,
        launcher: rawPi!,
        parentDisposition: "native",
        launchMode: "none",
        directory: join(root, "single"),
        childId: `subagent-child-${"4".repeat(24)}`,
        groupId: `subagent-job-${"5".repeat(24)}`,
        foreground: false,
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
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      await tmux("kill-server").catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  },
);

async function runGate(options: {
  ownerPid?: number;
  maxPolls?: number;
  act: (paths: { ready: string; abort: string }) => Promise<void>;
}) {
  const dir = await mkdtemp(join(tmpdir(), "launch-gate-"));
  const ready = join(dir, "launch-ready");
  const abort = join(dir, "launch-abort");
  const ran = join(dir, "ran");
  const shell = launchGateShell({
    marker: "test",
    ready,
    abort,
    ownerPid: options.ownerPid ?? process.pid,
    command: `touch '${ran}'`,
    maxPolls: options.maxPolls,
  });
  const child = spawn("/bin/sh", ["-c", shell], { stdio: "ignore" });
  const exited = new Promise<number | null>((done) => child.on("exit", (code) => done(code)));
  try {
    await options.act({ ready, abort });
    const code = await exited;
    const commandRan = await stat(ran).then(
      () => true,
      () => false,
    );
    return { code, commandRan };
  } finally {
    child.kill();
    await rm(dir, { recursive: true, force: true });
  }
}

test("launch gate waits past the old 20 second limit while the parent is alive", async () => {
  // The old gate gave up after 400 polls of at least 0.05 s each.
  const result = await runGate({
    act: async ({ ready }) => {
      await sleep(22_000);
      await writeFile(ready, "ready\n");
    },
  });
  assert.deepEqual(result, { code: 0, commandRan: true });
});

test("launch gate exits without running Pi when the launch is abandoned", async () => {
  const result = await runGate({
    act: async ({ abort }) => {
      await sleep(300);
      await writeFile(abort, "abort\n");
    },
  });
  assert.deepEqual(result, { code: 125, commandRan: false });
});

test("launch gate exits without running Pi when the parent is gone", async () => {
  const gone = spawnSync("/bin/sh", ["-c", "exit 0"]).pid;
  assert.ok(gone);
  const result = await runGate({ ownerPid: gone, act: async () => undefined });
  assert.deepEqual(result, { code: 125, commandRan: false });
});

test("launch gate still gives up at its ceiling", async () => {
  const result = await runGate({ maxPolls: 5, act: async () => undefined });
  assert.deepEqual(result, { code: 125, commandRan: false });
});

const PANE_GROUP = `subagent-job-${"1".repeat(24)}`;
/** A backend whose pane identity reads come from the given replies, in order. */
function paneReplies(replies: string[]) {
  const backend = new TuiWorkerTmux();
  const placement = {
    socketPath: "/fixture/tmux",
    serverEpoch: "1:2",
    sessionId: "$1",
    windowId: "@1",
    paneId: "%42",
    ownershipNonce: "nonce",
  };
  const manifest = {
    groupId: PANE_GROUP,
    placement,
    panePid: 4242,
  } as TuiWorkerManifest;
  let reads = 0;
  (backend as any).run = async () => replies[Math.min(reads++, replies.length - 1)];
  const inspect = () => (backend as any).inspectPaneIdentity(manifest, placement);
  return { inspect, reads: () => reads };
}

test("pane inspection retries a partial reply from a pane being torn down", async () => {
  const full = `nonce|${PANE_GROUP}|0|4242\n`;
  const pane = paneReplies([`nonce|${PANE_GROUP}||\n`, full]);
  assert.deepEqual(await pane.inspect(), { dead: false, panePid: 4242, panePidAvailable: true });
  assert.equal(pane.reads(), 2);
});

test("pane inspection fails after a bounded number of partial replies", async () => {
  const pane = paneReplies([`nonce|${PANE_GROUP}\n`]);
  await assert.rejects(pane.inspect());
  assert.equal(pane.reads(), 4);
});

test("pane inspection never retries an ownership mismatch", async () => {
  const full = `nonce|${PANE_GROUP}|0|4242\n`;
  const nonce = paneReplies([`other|${PANE_GROUP}|0|4242\n`, full]);
  await assert.rejects(nonce.inspect());
  assert.equal(nonce.reads(), 1);
  const group = paneReplies([`nonce|other|0|4242\n`, full]);
  await assert.rejects(group.inspect());
  assert.equal(group.reads(), 1);
  const pid = paneReplies([`nonce|${PANE_GROUP}|0|4343\n`, full]);
  await assert.rejects(pid.inspect());
  assert.equal(pid.reads(), 1);
});
