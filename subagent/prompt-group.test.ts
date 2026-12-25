import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { TuiNativeManager } from "./tui-native.ts";
import { HeadlessForegroundManager } from "./headless-foreground.ts";
import { TuiWorkerStore } from "./tui-worker-store.ts";
import { TuiWorkerServer } from "./tui-worker-server.ts";

for (const kind of ["tui", "headless"] as const) {
  test(
    `${kind} prompt accepts matching job_id and rejects mismatched ownership before ` + `delivery`,
    async () => {
      const root = await mkdtemp(join(tmpdir(), "pi-prompt-group-"));
      const manager: any =
        kind === "tui"
          ? new TuiNativeManager(
              root,
              () => "native",
              () => true,
              16,
            )
          : new HeadlessForegroundManager(
              root,
              () => "native",
              () => true,
            );
      const store = new TuiWorkerStore(join(root, "worker"), true);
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
        controlSocket: store.path("control.sock"),
        sessionFile: store.path("session.jsonl"),
        launchMode: "none",
        presentation: "background",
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
      const messages: string[] = [];
      let idle = true,
        aborts = 0;
      const server = new TuiWorkerServer(
        store,
        {
          isIdle: () => idle,
          send(message) {
            messages.push(message);
          },
          abort() {
            aborts++;
          },
          shutdown() {},
        },
        25,
      );
      const now = new Date().toISOString();
      const child = {
        childId: manifest.childId,
        taskId: manifest.taskId,
        attempt: 1,
        directory: store.directory,
        spec: { task: "saved task", cwd: root },
        state: "completed",
        status: "completed",
        started: true,
        createdAt: now,
        updatedAt: now,
        notifiedSequence: 0,
        operatorCapability: "f".repeat(64),
      };
      const group = {
        id: manifest.groupId,
        owner: "parent",
        background: true,
        mode: "single",
        launchMode: "none",
        createdAt: now,
        caller: manifest.placement,
        children: [child],
      };
      manager.owner = "parent";
      manager.groups.set(group.id, group);
      // Stub only process observation/persistence; delivery uses the authenticated
      // worker protocol. No test can spawn a replacement worker.
      manager.manifest = () => ({ ...manifest, runtimePid: process.pid });
      manager.refresh = async () => {};
      manager.save = () => {};
      manager.persist = () => {};
      manager.runtimeState = async () => "alive";
      if (kind === "tui") manager.tmux.inspect = async () => ({ dead: false });
      let launches = 0;
      manager.launch = async () => {
        launches++;
        throw new Error("unexpected relaunch");
      };
      try {
        await server.start();
        const request = {
          operation: "prompt",
          child_id: child.childId,
          job_id: group.id,
          message: "continue",
          control_mode: "steer",
        };
        await manager.operation(request, "parent");
        assert.deepEqual(messages, ["continue"]);
        server.running(false);
        await manager.operation({ ...request, job_id: undefined, message: "child only" }, "parent");
        assert.deepEqual(messages, ["continue", "child only"]);
        await assert.rejects(
          manager.operation({ ...request, job_id: `subagent-job-${"1".repeat(24)}` }, "parent"),
          Error,
        );
        group.owner = "foreign";
        await assert.rejects(manager.operation(request, "parent"));
        group.owner = "parent";
        assert.equal(messages.length, 2, "failed identity assertion sent a message");
        assert.equal(launches, 0, "prompt relaunched work");
        idle = false;
        await assert.rejects(
          manager.operation({ ...request, control_mode: "interrupt" }, "parent"),
          { name: "Error" },
        );
        assert.equal(aborts, 1);
        assert.equal(messages.length, 2, "partial interrupt dispatched the replacement");
      } finally {
        manager.groups.clear();
        await server.close();
        await manager.shutdown(false);
        await rm(root, { recursive: true, force: true });
      }
    },
  );
}

test("a prompt to a pending worker is held and sent with its task", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-prompt-pending-"));
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  );
  const now = new Date().toISOString();
  const child = {
    childId: `subagent-child-${"c".repeat(24)}`,
    taskId: `subagent-task-${"a".repeat(24)}`,
    attempt: 1,
    directory: join(root, "worker"),
    spec: { task: "queued task", cwd: root },
    state: "pending",
    started: false,
    createdAt: now,
    updatedAt: now,
    notifiedSequence: 0,
    operatorCapability: "f".repeat(64),
  };
  const group = {
    id: `subagent-job-${"b".repeat(24)}`,
    owner: "parent",
    background: true,
    mode: "parallel",
    launchMode: "none",
    createdAt: now,
    children: [child],
  };
  manager.owner = "parent";
  manager.groups.set(group.id, group);
  manager.manifest = () => undefined;
  manager.refresh = async () => {};
  manager.save = () => {};
  let launches = 0;
  manager.launch = async () => {
    launches++;
    throw new Error("unexpected relaunch");
  };
  try {
    const request = { operation: "prompt", child_id: child.childId, message: "Also say hi" };
    const result = await manager.operation(request, "parent");
    assert.equal(result.details.prompt_receipt, "held");
    assert.deepEqual((child as any).heldPrompts, ["Also say hi"]);
    assert.equal(launches, 0, "a held prompt never starts another attempt");
    await assert.rejects(manager.operation({ ...request, message: "  " }, "parent"));
  } finally {
    manager.groups.clear();
    await manager.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});

test("a prompt lost after the worker's receipt is held and delivered once (#899)", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-prompt-lost-"));
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  );
  const store = new TuiWorkerStore(join(root, "worker"), true);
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
    controlSocket: store.path("control.sock"),
    sessionFile: store.path("session.jsonl"),
    launchMode: "none",
    presentation: "background",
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
  const messages: string[] = [];
  const worker = new TuiWorkerServer(store, {
    isIdle: () => true,
    send(message) {
      messages.push(message);
    },
    abort() {},
    shutdown() {},
  });
  // A worker that is going away sends its transport receipt, then drops the
  // connection before it records the request.
  const dropping = createServer((socket) => {
    socket.once("data", (bytes) => {
      const request = JSON.parse(bytes.toString("utf8"));
      socket.write(
        `${JSON.stringify({
          protocol: 1,
          requestId: request.requestId,
          workerEpoch: manifest.workerEpoch,
          ok: true,
          receipt: "queued",
          sequence: 0,
        })}\n`,
      );
      socket.destroy();
    });
  });
  const now = new Date().toISOString();
  const child: any = {
    childId: manifest.childId,
    taskId: manifest.taskId,
    attempt: 1,
    directory: store.directory,
    spec: { task: "saved task", cwd: root },
    state: "running",
    started: true,
    createdAt: now,
    updatedAt: now,
    notifiedSequence: 0,
    operatorCapability: "f".repeat(64),
  };
  const group = {
    id: manifest.groupId,
    owner: "parent",
    background: true,
    mode: "single",
    launchMode: "none",
    createdAt: now,
    caller: manifest.placement,
    children: [child],
  };
  manager.owner = "parent";
  manager.groups.set(group.id, group);
  manager.manifest = () => ({ ...manifest, runtimePid: process.pid });
  manager.refresh = async () => {};
  manager.save = () => {};
  manager.persist = () => {};
  manager.tmux.inspect = async () => ({ dead: false });
  manager.launch = async () => {
    throw new Error("unexpected relaunch");
  };
  try {
    await new Promise<void>((resolve) => dropping.listen(manifest.controlSocket, resolve));
    const result = await manager.operation(
      { operation: "prompt", child_id: child.childId, message: "continue" },
      "parent",
    );
    assert.equal(result.details.prompt_receipt, "held", "a lost prompt was reported as sent");
    assert.equal(child.promptsAfterStart?.length, 1);
    await new Promise<void>((resolve) => dropping.close(() => resolve()));
    // The worker comes back. Observation redelivers the held prompt.
    await worker.start();
    await manager.sendPromptsAfterStart(group, child, manifest);
    assert.equal(child.promptsAfterStart, undefined);
    const deadline = Date.now() + 2000;
    while (!messages.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(messages, ["continue"]);
    // Sending the same request again replays the worker's receipt, never a second copy.
    child.promptsAfterStart = [
      { id: result.details.prompt_request_id.split(":").at(-1), message: "continue" },
    ];
    await manager.sendPromptsAfterStart(group, child, manifest);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(messages, ["continue"]);
  } finally {
    manager.groups.clear();
    if (dropping.listening) await new Promise<void>((resolve) => dropping.close(() => resolve()));
    await worker.close();
    await manager.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});
