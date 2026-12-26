import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { doBegin, readInitialDispatch } from "./launch-record.ts";
import { TUI_WORKER_MAX_MESSAGE_BYTES } from "../shared/tui-worker-protocol.ts";
import { TuiNativeManager } from "./tui-native.ts";
import { TuiWorkerServer } from "./tui-worker-server.ts";
import { TuiWorkerStore, readPrivateJson } from "./tui-worker-store.ts";
import { callTuiWorker } from "./tui-worker-client.ts";
import { processIdentity, runningWorkerJobs } from "./tui-worker-tmux.ts";

async function until(check: () => boolean) {
  const deadline = Date.now() + 2000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Dispatch fixture did not reach the expected state");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "launch-dispatch-"));
  const directory = join(root, "workers", "a".repeat(24));
  const store = new TuiWorkerStore(directory, true);
  const token = await processIdentity(process.pid);
  const manifest: any = {
    protocol: 1,
    ownerSessionId: "parent",
    runtimeId: "runtime",
    groupId: `subagent-job-${"b".repeat(24)}`,
    taskId: `subagent-task-${"c".repeat(24)}`,
    childId: `subagent-child-${"d".repeat(24)}`,
    attempt: 1,
    workerEpoch: "e".repeat(32),
    controlToken: "f".repeat(64),
    controlSocket: store.path("control.sock"),
    sessionFile: store.path("session.jsonl"),
    presentation: "background",
    panePid: process.pid,
    paneProcessToken: token,
    placement: {
      socketPath: "/tmp/private-tmux",
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%1",
      ownershipNonce: "1".repeat(64),
    },
  };
  store.writeManifest(manifest);
  let sends = 0;
  const messages: string[] = [];
  const worker = new TuiWorkerServer(store, {
    isIdle: () => true,
    send(message) {
      sends++;
      messages.push(message);
    },
    abort() {},
    shutdown() {},
  });
  await worker.start();
  let release!: () => void;
  (worker as any).queue = new Promise<void>((resolve) => {
    release = resolve;
  });
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  );
  const child: any = {
    childId: manifest.childId,
    taskId: manifest.taskId,
    attempt: 1,
    directory,
    spec: { task: "fixture task", cwd: root },
    operatorCapability: "2".repeat(64),
    state: "launching",
    status: "pending",
    started: false,
    launch: doBegin(token, Date.now() + 30_000).launch,
    notifiedSequence: 0,
  };
  const group: any = {
    version: 1,
    id: manifest.groupId,
    owner: "parent",
    ownerToken: token,
    parentOwnerToken: token,
    background: true,
    launchMode: "none",
    mode: "single",
    cancelled: false,
    children: [child],
  };
  manager.groups.set(group.id, group);
  manager.owner = group.owner;
  manager.rebindStaleGuidance = async () => {};
  manager.notifyActivity = () => {};
  manager.tmux.inspect = async () => ({ dead: true });
  return {
    root,
    store,
    worker,
    manager,
    group,
    child,
    manifest,
    release,
    messages,
    sends: () => sends,
    async close() {
      release();
      await worker.close();
      await manager.shutdown(false);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

for (const content of ['{"type":"message"}\n', "unfinished header\n"]) {
  test(`TUI records death without a session header ${JSON.stringify(content)}`, async () => {
    const f = await fixture();
    try {
      writeFileSync(f.manifest.sessionFile, content);
      f.child.launch.epoch = "previous-parent";
      await assert.rejects(runningWorkerJobs(f.manifest.sessionFile, false));
      await assert.doesNotReject(f.manager.workerGone(f.group, f.child));
      assert.deepEqual(f.child.launch, { rec: "failed", started: false, noEffect: true });
      assert.equal(f.child.state, "failed");
      assert.equal(f.child.exited, true);
      assert.equal(f.child.observationError, undefined);
    } finally {
      await f.close();
    }
  });
}

test("TUI observation waits for dead worker cleanup before returning", async () => {
  const f = await fixture();
  let releaseCleanup!: () => void;
  try {
    f.release();
    await f.worker.close();
    f.manifest.paneProcessToken = "previous-process";
    f.store.writeManifest(f.manifest);
    f.child.launch.epoch = "previous-parent";
    let cleanupStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      cleanupStarted = resolve;
    });
    const cleanup = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });
    f.manager.tmux.cancelDeadJobs = async () => {
      cleanupStarted();
      await cleanup;
    };
    let observed = false;
    const observation = f.manager.observe(f.group, f.child).then(() => {
      observed = true;
    });
    await started;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(observed, false);
    releaseCleanup();
    await observation;
    assert.deepEqual(f.child.launch, { rec: "failed", started: false, noEffect: true });
    assert.equal(f.child.exited, true);
  } finally {
    releaseCleanup?.();
    await f.close();
  }
});

test("TUI records death even when cancelling jobs fails and retains the error", async () => {
  const f = await fixture();
  try {
    f.child.launch.epoch = "previous-parent";
    const failure = new Error("Job cleanup fixture failure");
    f.manager.tmux.cancelDeadJobs = async () => {
      throw failure;
    };
    await assert.doesNotReject(f.manager.workerGone(f.group, f.child));
    assert.deepEqual(f.child.launch, { rec: "failed", started: false, noEffect: true });
    assert.equal(f.child.exited, true);
    assert.equal(f.child.observationError, String(failure));
  } finally {
    await f.close();
  }
});

test("TUI keeps failure intent on a read error", async () => {
  const f = await fixture();
  const nativeFs = createRequire(import.meta.url)("node:fs/promises");
  const readFile = nativeFs.readFile;
  try {
    f.manager.tmux.stopFailedStartup = async () => {
      throw Object.assign(new Error("Unreadable fixture process"), { code: "EACCES" });
    };
    nativeFs.readFile = async (path: unknown, ...args: unknown[]) => {
      if (path === `/proc/${process.pid}/stat`)
        throw Object.assign(new Error("Unreadable fixture process"), { code: "EACCES" });
      return readFile(path, ...args);
    };
    syncBuiltinESMExports();
    await f.manager.failLaunch(f.child, new Error("Launch failed"));
    assert.equal(f.manager.failingLaunches.has(f.child), true);
    assert.equal(f.child.launch.rec, "launching");
    nativeFs.readFile = readFile;
    syncBuiltinESMExports();
    await f.manager.observe(f.group, f.child);
    assert.equal(readInitialDispatch(f.child.directory, f.child.childId), "none");
    assert.equal(f.sends(), 0);
  } finally {
    nativeFs.readFile = readFile;
    syncBuiltinESMExports();
    await f.close();
  }
});

test("TUI queues without recording an early start", async () => {
  const f = await fixture();
  try {
    await f.manager.startPrompt(f.group, f.child, f.manifest);
    assert.equal(readInitialDispatch(f.child.directory, f.child.childId), "queued");
    assert.equal(f.child.started, false);
    assert.equal(f.child.launch.rec, "launching");
    assert.equal(f.sends(), 0);
    f.release();
    await until(() => readInitialDispatch(f.child.directory, f.child.childId) === "dispatched");
    await f.manager.observe(f.group, f.child);
    assert.equal(f.child.started, true);
    assert.equal(f.child.launch.rec, "started");
    assert.equal(f.sends(), 1);
  } finally {
    await f.close();
  }
});

test("startup prompts follow the initial task and its embedded instructions", async () => {
  const f = await fixture();
  try {
    f.manager.owner = "parent";
    f.manager.refresh = async () => {};
    f.manager.tmux.inspect = async () => ({ dead: false });
    f.child.state = "pending";
    f.manager.holdPrompt(f.group, f.child, "HELD_WITH_TASK", false);
    f.child.state = "launching";
    const result = await f.manager.operation(
      { operation: "prompt", child_id: f.child.childId, message: "AFTER_START" },
      "parent",
    );
    assert.equal(result.details.prompt_receipt, "held");
    assert.equal(Object.keys(f.store.readState(false).receipts).length, 0);
    await f.manager.startPrompt(f.group, f.child, f.manifest);
    f.release();
    await until(() => readInitialDispatch(f.child.directory, f.child.childId) === "dispatched");
    assert.equal(f.messages.length, 1);
    await f.manager.observe(f.group, f.child);
    await until(() => f.messages.length === 2);
    // Initial task and held instruction are raw input data; the later prompt stays separate.
    assert.ok(f.messages[0].indexOf("fixture task") < f.messages[0].indexOf("HELD_WITH_TASK"));
    assert.equal(f.messages[0].includes("AFTER_START"), false);
    assert.equal(f.messages[1], "AFTER_START");
    assert.equal(f.child.heldPrompts, undefined);
    assert.equal(f.child.promptsAfterStart, undefined);
  } finally {
    await f.close();
  }
});

test("parallel startup flushes share one flight", async () => {
  const f = await fixture();
  try {
    f.manager.holdPromptAfterStart(f.group, f.child, "prompt", "AFTER_START", false);
    await f.manager.startPrompt(f.group, f.child, f.manifest);
    f.release();
    await until(() => readInitialDispatch(f.child.directory, f.child.childId) === "dispatched");
    f.manager.confirmLaunch(f.group, f.child);
    const handle = f.worker.handle.bind(f.worker);
    let requests = 0;
    f.worker.handle = async (request) => {
      if (request.operation === "prompt" && request.requestId.startsWith("after-start:"))
        requests++;
      return await handle(request);
    };
    await Promise.all([
      f.manager.sendPromptsAfterStart(f.group, f.child, f.manifest),
      f.manager.sendPromptsAfterStart(f.group, f.child, f.manifest),
    ]);
    await until(() => f.messages.length === 2);
    assert.equal(requests, 1);
  } finally {
    await f.close();
  }
});

test("a startup prompt keeps its request id across an unacknowledged send", async () => {
  const f = await fixture();
  let restored: any;
  try {
    f.manager.holdPromptAfterStart(f.group, f.child, "prompt", "AFTER_START", false);
    await f.manager.startPrompt(f.group, f.child, f.manifest);
    f.release();
    await until(() => readInitialDispatch(f.child.directory, f.child.childId) === "dispatched");
    f.manager.confirmLaunch(f.group, f.child);
    const handle = f.worker.handle.bind(f.worker);
    const ids: string[] = [];
    f.worker.handle = async (request) => {
      const response = await handle(request);
      if (request.operation === "prompt" && request.requestId.startsWith("after-start:")) {
        ids.push(request.requestId);
        if (ids.length === 1) return { ...response, ok: false, code: "unavailable" };
      }
      return response;
    };
    await assert.rejects(f.manager.sendPromptsAfterStart(f.group, f.child, f.manifest));
    assert.equal(f.child.promptsAfterStart.length, 1);
    restored = new TuiNativeManager(
      f.root,
      () => "native",
      () => true,
      16,
    );
    const group = restored.groups.get(f.group.id);
    await restored.sendPromptsAfterStart(group, group.children[0], f.manifest);
    await until(() => f.messages.length === 2);
    assert.equal(ids.length, 2);
    assert.equal(ids[0], ids[1]);
    assert.equal(group.children[0].promptsAfterStart, undefined);
  } finally {
    await restored?.shutdown(false);
    await f.close();
  }
});

test("read-only launch confirmation neither saves nor emits activity", async () => {
  const f = await fixture();
  try {
    await f.manager.startPrompt(f.group, f.child, f.manifest);
    f.release();
    await until(() => readInitialDispatch(f.child.directory, f.child.childId) === "dispatched");
    let writes = 0;
    let activity = 0;
    f.manager.persistenceWriter = () => {
      writes++;
    };
    f.manager.notifyActivity = () => {
      activity++;
    };
    await f.manager.observe(f.group, f.child, true);
    assert.equal(f.child.started, true);
    assert.equal(writes, 0);
    assert.equal(activity, 0);
    const saved = readPrivateJson(join(f.root, "groups", `${f.group.id}.json`)) as any;
    assert.equal(saved.children[0].launch.rec, "launching");
  } finally {
    await f.close();
  }
});

test("a successful started-worker cancel discards and reports unsent startup prompts", async () => {
  const f = await fixture();
  try {
    f.manager.owner = "parent";
    f.manager.refresh = async () => {};
    // Pi exits after it accepts the exit request that follows a cancel.
    let exited = false;
    (f.worker as any).adapter.shutdown = () => {
      exited = true;
      (f.worker as any).server?.close();
    };
    f.manager.tmux.inspect = async () => ({ dead: exited });
    f.manager.holdPromptAfterStart(f.group, f.child, "prompt", "DISCARD_ME", false);
    await f.manager.startPrompt(f.group, f.child, f.manifest);
    f.release();
    await until(() => readInitialDispatch(f.child.directory, f.child.childId) === "dispatched");
    f.manager.confirmLaunch(f.group, f.child);
    const result = await f.manager.operation({ operation: "cancel", job_id: f.group.id }, "parent");
    assert.equal(result.details.prompts_discarded, 1);
    assert.equal(f.child.promptsAfterStart, undefined);
    assert.equal(exited, true);
    assert.equal(f.child.exited, true);
    assert.equal(f.messages.length, 1);
    assert.ok(!f.messages.includes("DISCARD_ME"));
  } finally {
    await f.close();
  }
});

test("a no-effect cancel keeps startup prompts for the new attempt's held list", async () => {
  const f = await fixture();
  const launcher = process.env.PI_TUI_WORKER_LAUNCHER;
  const mode = process.env.PI_TUI_WORKER_LAUNCH_MODE;
  try {
    process.env.PI_TUI_WORKER_LAUNCHER = "/nix/store/fixture-launcher";
    process.env.PI_TUI_WORKER_LAUNCH_MODE = "none";
    f.manager.owner = "parent";
    f.manager.refresh = async () => {};
    f.manager.tmux.inspect = async () => ({ dead: false });
    f.manager.holdPromptAfterStart(f.group, f.child, "prompt", "KEEP_ME", false);
    await f.manager.startPrompt(f.group, f.child, f.manifest);
    f.manager.tmux.stopFailedStartup = async () => {
      const closing = f.worker.close();
      f.release();
      await closing;
    };
    const result = await f.manager.operation({ operation: "cancel", job_id: f.group.id }, "parent");
    assert.equal(result.details.prompts_discarded, 0);
    assert.equal(f.child.promptsAfterStart.length, 1);
    f.child.spec.worktree = false;
    f.manager.tmux.resolveCaller = async () => f.manifest.placement;
    const resumed = await f.manager.relaunchUnstarted("parent", f.group, f.child, {});
    const child = f.manager.groups.get(resumed.details.job_id).children[0];
    assert.deepEqual(child.heldPrompts, ["KEEP_ME"]);
    assert.equal(child.promptsAfterStart, undefined);
  } finally {
    if (launcher === undefined) delete process.env.PI_TUI_WORKER_LAUNCHER;
    else process.env.PI_TUI_WORKER_LAUNCHER = launcher;
    if (mode === undefined) delete process.env.PI_TUI_WORKER_LAUNCH_MODE;
    else process.env.PI_TUI_WORKER_LAUNCH_MODE = mode;
    await f.close();
  }
});

test("a worker's cancellation marker does not recover its initial task automatically", async () => {
  const f = await fixture();
  try {
    f.release();
    const result = await callTuiWorker(f.manifest, { operation: "cancel", idleOnly: true });
    assert.equal(result.ok, true);
    await f.manager.observe(f.group, f.child);
    assert.equal(f.messages.length, 0);
    assert.equal(f.child.state, "cancelled");
  } finally {
    await f.close();
  }
});

test("read-only observation cannot expire a launch without its owner's lease", async () => {
  const f = await fixture();
  try {
    f.child.launch.deadline = 0;
    let expirations = 0;
    f.manager.expireLaunch = async () => {
      expirations++;
      return false;
    };
    await f.manager.observe(f.group, f.child, true);
    assert.equal(expirations, 0);
    assert.equal(f.messages.length, 0);
    assert.equal(f.child.launch.rec, "launching");
  } finally {
    await f.close();
  }
});

test("initial activity is reported only after dispatch is confirmed", async () => {
  const f = await fixture();
  const sequences: number[] = [];
  try {
    f.manager.notifyActivity = (_group: unknown, child: any, sequence: number) => {
      assert.equal(child.started, true);
      sequences.push(sequence);
    };
    await f.manager.startPrompt(f.group, f.child, f.manifest);
    assert.deepEqual(sequences, []);
    f.release();
    await until(() => readInitialDispatch(f.child.directory, f.child.childId) === "dispatched");
    f.manager.confirmLaunch(f.group, f.child);
    assert.equal(sequences.length, 1);
    assert.ok(sequences[0] > 0);
  } finally {
    await f.close();
  }
});

test("a restarted TUI manager confirms dispatch even after the worker ended", async () => {
  const f = await fixture();
  let restored: any;
  try {
    await f.manager.startPrompt(f.group, f.child, f.manifest);
    f.release();
    await until(() => readInitialDispatch(f.child.directory, f.child.childId) === "dispatched");
    await f.worker.close();
    restored = new TuiNativeManager(
      f.root,
      () => "native",
      () => true,
      16,
    );
    restored.tmux.inspect = async () => ({ dead: true });
    const group = restored.groups.get(f.group.id);
    const child = group.children[0];
    assert.equal(child.started, false);
    await restored.observe(group, child);
    assert.equal(child.started, true);
    assert.equal(child.launch.rec, "started");
    assert.equal(child.state, "lost");
  } finally {
    await restored?.shutdown(false);
    await f.close();
  }
});

test("a queued prompt that dies with its worker is not recorded started", async () => {
  const f = await fixture();
  try {
    await f.manager.startPrompt(f.group, f.child, f.manifest);
    f.manager.tmux.stopFailedStartup = async () => {
      const closing = f.worker.close();
      f.release();
      await closing;
    };
    await f.manager.failLaunch(f.child, new Error("Fixture startup failed"));
    assert.equal(f.child.started, false);
    assert.deepEqual(f.child.launch, { rec: "failed", started: false, noEffect: true });
    assert.equal(f.sends(), 0);
  } finally {
    await f.close();
  }
});

test("a no-effect failure with a manifest resumes with the task", async () => {
  const first = await fixture();
  const next = await fixture();
  try {
    await first.manager.startPrompt(first.group, first.child, first.manifest);
    first.manager.tmux.stopFailedStartup = async () => {
      const closing = first.worker.close();
      first.release();
      await closing;
    };
    await first.manager.failLaunch(first.child, new Error("Fixture startup failed"));
    first.manager.launchSuccessor = async (
      _owner: string,
      _group: unknown,
      _child: unknown,
      _signal: unknown,
      resume: unknown,
    ) => resume;
    const resume = await first.manager.relaunchUnstarted("parent", first.group, first.child, {});
    assert.equal(resume.sessionFile, undefined);
    next.child.spec.task = resume.child.spec.task;
    next.child.resumeSessionFile = resume.sessionFile;
    await next.manager.startPrompt(next.group, next.child, next.manifest);
    next.release();
    await until(() => next.messages.length > 0);
    assert.ok(next.messages[0].includes(first.child.spec.task));
  } finally {
    await first.close();
    await next.close();
  }
});

test("a launch that dispatches during its stop is recorded started", async () => {
  const f = await fixture();
  try {
    await f.manager.startPrompt(f.group, f.child, f.manifest);
    f.manager.tmux.stopFailedStartup = async () => {
      f.release();
      await until(() => readInitialDispatch(f.child.directory, f.child.childId) === "dispatched");
      await f.worker.close();
    };
    await f.manager.failLaunch(f.child, new Error("Fixture startup failed"));
    assert.equal(f.child.started, true);
    assert.deepEqual(f.child.launch, { rec: "failed", started: true, noEffect: false });
    assert.equal(f.sends(), 1);
  } finally {
    await f.close();
  }
});

test("raw old running data recovers a dispatched initial prompt", async () => {
  const f = await fixture();
  let restored: any;
  try {
    await f.manager.startPrompt(f.group, f.child, f.manifest);
    f.release();
    await until(() => readInitialDispatch(f.child.directory, f.child.childId) === "dispatched");
    await f.worker.close();
    delete f.child.launch;
    f.child.started = false;
    f.child.state = "running";
    f.manager.save(f.group);
    restored = new TuiNativeManager(
      f.root,
      () => "native",
      () => true,
      16,
    );
    restored.tmux.inspect = async () => ({ dead: true });
    const group = restored.groups.get(f.group.id);
    const child = group.children[0];
    assert.deepEqual(child.launch, { rec: "failed", started: false, noEffect: false });
    await restored.observe(group, child);
    assert.equal(child.launch.rec, "started");
    assert.equal(child.started, true);
  } finally {
    await restored?.shutdown(false);
    await f.close();
  }
});

test("a later parent adopts a stopped launch even with its manifest", async () => {
  const f = await fixture();
  try {
    await f.manager.startPrompt(f.group, f.child, f.manifest);
    const closing = f.worker.close();
    f.release();
    await closing;
    f.child.launch.epoch = "99999999:1";
    await f.manager.observe(f.group, f.child);
    assert.deepEqual(f.child.launch, { rec: "failed", started: false, noEffect: true });
  } finally {
    await f.close();
  }
});

test("a restored parent expires a queued launch from its saved deadline", async () => {
  const f = await fixture();
  let restored: any;
  try {
    await f.manager.startPrompt(f.group, f.child, f.manifest);
    f.child.launch.epoch = "99999999:1";
    f.child.launch.deadline = 0;
    f.manager.save(f.group);
    restored = new TuiNativeManager(
      f.root,
      () => "native",
      () => true,
      16,
    );
    const group = restored.groups.get(f.group.id);
    const child = group.children[0];
    assert.equal(child.launch.deadline, 0);
    let stops = 0;
    restored.tmux.stopFailedStartup = async () => {
      stops++;
      const closing = f.worker.close();
      f.release();
      await closing;
    };
    await restored.observe(group, child);
    assert.equal(stops, 1);
    assert.equal(child.state, "failed");
    assert.deepEqual(child.launch, { rec: "failed", started: false, noEffect: true });
    assert.equal(f.sends(), 0);
  } finally {
    await restored?.shutdown(false);
    await f.close();
  }
});

test("an expired launch does not stop a still-live older parent", async () => {
  const f = await fixture();
  const parent = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    detached: true,
    stdio: "ignore",
  });
  const exited = once(parent, "exit");
  try {
    f.child.launch.epoch = await processIdentity(parent.pid!);
    f.child.launch.deadline = 0;
    let stops = 0;
    f.manager.tmux.stopFailedStartup = async () => {
      stops++;
    };
    assert.equal(await f.manager.expireLaunch(f.group, f.child), false);
    assert.equal(stops, 0);
    assert.equal(f.child.launch.rec, "launching");
  } finally {
    parent.kill("SIGKILL");
    await exited;
    await f.close();
  }
});

test("a corrupt receipt cannot hide a stopped launch behind its deadline", async () => {
  const f = await fixture();
  try {
    await f.manager.startPrompt(f.group, f.child, f.manifest);
    const closing = f.worker.close();
    f.release();
    await closing;
    writeFileSync(f.store.path("state.json"), "{", { mode: 0o600 });
    f.child.launch.deadline = 0;
    let stops = 0;
    f.manager.tmux.stopFailedStartup = async () => {
      stops++;
    };
    await f.manager.observe(f.group, f.child);
    assert.equal(stops, 1);
    assert.equal(f.child.state, "failed");
    assert.deepEqual(f.child.launch, { rec: "failed", started: false, noEffect: false });
    assert.equal(f.sends(), 0);
    await assert.rejects(f.manager.relaunchUnstarted("parent", f.group, f.child, {}));
    let reaps = 0;
    f.manager.descendantGroups = () => [];
    f.manager.reapStoppedDescendants = async () => {};
    f.manager.reapChild = async (_group: unknown, child: any) => {
      child.reaped = true;
      reaps++;
    };
    await f.manager.reapGroup(f.group, "parent", [], {});
    assert.equal(reaps, 1);
  } finally {
    await f.close();
  }
});

test("a no-effect chain retry keeps the original predecessor report", async () => {
  const first = await fixture();
  const next = await fixture();
  const launcher = process.env.PI_TUI_WORKER_LAUNCHER;
  const mode = process.env.PI_TUI_WORKER_LAUNCH_MODE;
  try {
    process.env.PI_TUI_WORKER_LAUNCHER = "/nix/store/fixture-launcher";
    process.env.PI_TUI_WORKER_LAUNCH_MODE = "none";
    const previous = new TuiWorkerStore(join(first.root, "workers", "e".repeat(24)), true);
    const report = previous.report(1, {
      assistant: { content: [{ type: "text", text: "PREDECESSOR_REPORT" }] },
    });
    const predecessor = {
      ...first.child,
      childId: `subagent-child-${"e".repeat(24)}`,
      taskId: `subagent-task-${"e".repeat(24)}`,
      directory: previous.directory,
      spec: { task: "previous", cwd: first.root },
      started: true,
      state: "completed",
      launch: { rec: "started", confirmedBy: "fixture" },
      report,
    };
    first.group.mode = "chain";
    first.group.children.unshift(predecessor);
    first.child.spec.task = "Review {previous}";
    await first.manager.startPrompt(first.group, first.child, first.manifest);
    const saved = readPrivateJson(join(first.root, "groups", `${first.group.id}.json`)) as any;
    assert.equal(saved.children[1].resolvedTask, "Review PREDECESSOR_REPORT");
    first.manager.tmux.stopFailedStartup = async () => {
      const closing = first.worker.close();
      first.release();
      await closing;
    };
    await first.manager.failLaunch(first.child, new Error("Fixture launch failed"));
    predecessor.report = previous.report(2, {
      assistant: { content: [{ type: "text", text: "CHANGED_REPORT" }] },
    });
    first.manager.save(first.group);
    first.child.spec.worktree = false;
    first.manager.owner = "parent";
    first.manager.refresh = async () => {};
    first.manager.tmux.resolveCaller = async () => first.manifest.placement;
    const result = await first.manager.relaunchUnstarted("parent", first.group, first.child, {});
    const retry = first.manager.groups.get(result.details.job_id).children[0];
    assert.equal(retry.spec.task, "Review {previous}");
    assert.equal(retry.resolvedTask, "Review PREDECESSOR_REPORT");
    next.child.spec.task = retry.spec.task;
    next.child.resolvedTask = retry.resolvedTask;
    await next.manager.startPrompt(next.group, next.child, next.manifest);
    next.release();
    await until(() => next.messages.length > 0);
    assert.equal(next.messages[0].includes("PREDECESSOR_REPORT"), true);
    assert.equal(next.messages[0].includes("{previous}"), false);
    assert.equal(next.messages[0].includes("CHANGED_REPORT"), false);
  } finally {
    if (launcher === undefined) delete process.env.PI_TUI_WORKER_LAUNCHER;
    else process.env.PI_TUI_WORKER_LAUNCHER = launcher;
    if (mode === undefined) delete process.env.PI_TUI_WORKER_LAUNCH_MODE;
    else process.env.PI_TUI_WORKER_LAUNCH_MODE = mode;
    await first.close();
    await next.close();
  }
});

test("oversized resolved tasks do not enter the saved group", async () => {
  const f = await fixture();
  try {
    const previous = new TuiWorkerStore(join(f.root, "workers", "e".repeat(24)), true);
    const report = previous.report(1, {
      assistant: {
        content: [{ type: "text", text: "x".repeat(TUI_WORKER_MAX_MESSAGE_BYTES + 1) }],
      },
    });
    f.group.mode = "chain";
    f.group.children.unshift({ report });
    f.child.spec.task = "{previous}";
    assert.throws(() => f.manager.resolvedTask(f.child));
    assert.equal(f.child.resolvedTask, undefined);
  } finally {
    await f.close();
  }
});

test("Goal dispatch stays explicit and does not send a generic task prompt", async () => {
  const f = await fixture();
  try {
    f.child.spec.assignedGoal = { entryId: "fixture-goal" };
    await f.manager.startPrompt(f.group, f.child, f.manifest);
    assert.deepEqual(f.child.launch, { rec: "started", confirmedBy: "goal" });
    assert.equal(f.child.started, true);
    assert.equal(f.child.state, "waiting");
    assert.equal(f.sends(), 0);
  } finally {
    await f.close();
  }
});
