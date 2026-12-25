import assert from "node:assert/strict";
import { test } from "node:test";
import net from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callTuiWorker, exchangeTuiWorker, workerRequest } from "./tui-worker-client.ts";
import { TuiWorkerStore } from "./tui-worker-store.ts";
import type { TuiWorkerManifest } from "../shared/tui-worker-protocol.ts";

test("owner-loss cleanup identity survives extension restart without rebinding", async () => {
  const directory = await mkdtemp(join(tmpdir(), "owner-loss-cleanup-id-"));
  const store = new TuiWorkerStore(directory);
  const manifest: TuiWorkerManifest = {
    protocol: 1,
    ownerSessionId: "parent",
    taskId: "task-1",
    runtimeId: "runtime-1",
    groupId: `subagent-job-${"a".repeat(24)}`,
    childId: `subagent-child-${"b".repeat(24)}`,
    attempt: 1,
    workerEpoch: "c".repeat(32),
    controlToken: "d".repeat(64),
    controlSocket: join(directory, "control.sock"),
    sessionFile: join(directory, "session.jsonl"),
    placement: {
      socketPath: "/tmp/tmux",
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%1",
      ownershipNonce: "e".repeat(64),
    },
    presentation: "background",
  };
  store.writeManifest(manifest);
  const logical = `owner-loss:${manifest.workerEpoch}`;
  const canonical = workerRequest(manifest, { operation: "prepare_reap" }, logical).requestId;
  try {
    store.writeOwnerLossRequest(manifest.workerEpoch, logical, canonical);
    const restartedStore = new TuiWorkerStore(directory);
    assert.equal(restartedStore.readOwnerLossRequest(manifest.workerEpoch, logical), canonical);
    assert.throws(
      () =>
        restartedStore.writeOwnerLossRequest(
          manifest.workerEpoch,
          logical,
          workerRequest(manifest, { operation: "prepare_reap" }, "different-owner-loss").requestId,
        ),
      Error,
    );
    assert.equal(restartedStore.readOwnerLossRequest(manifest.workerEpoch, logical), canonical);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("cleanup request IDs carry stable generation fences across retries", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cleanup-generation-"));
  const store = new TuiWorkerStore(directory);
  const manifest: TuiWorkerManifest = {
    protocol: 1,
    ownerSessionId: "parent",
    taskId: "task-1",
    runtimeId: "runtime-1",
    groupId: `subagent-job-${"a".repeat(24)}`,
    childId: `subagent-child-${"b".repeat(24)}`,
    attempt: 1,
    workerEpoch: "c".repeat(32),
    controlToken: "d".repeat(64),
    controlSocket: join(directory, "control.sock"),
    sessionFile: join(directory, "session.jsonl"),
    placement: {
      socketPath: "/tmp/tmux",
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%1",
      ownershipNonce: "e".repeat(64),
    },
    presentation: "background",
  };
  store.writeManifest(manifest);
  try {
    const first = workerRequest(manifest, { operation: "cancel" }, "stop-request");
    const retry = workerRequest(manifest, { operation: "cancel" }, "stop-request");
    assert.equal(first.cleanupGeneration, 1);
    assert.equal(first.requestId, retry.requestId);
    assert.equal(first.cleanupGeneration, retry.cleanupGeneration);
    assert.match(first.requestId, /^cleanup-cancel-1:[a-f0-9]{24}$/);
    const state = store.readState(false);
    state.cleanupSequences = { cancel: 1 };
    store.writeState(state);
    const next = workerRequest(manifest, { operation: "cancel" }, "another-stop");
    assert.equal(next.cleanupGeneration, 2);
    assert.match(next.requestId, /^cleanup-cancel-2:[a-f0-9]{24}$/);
    const stale = workerRequest(manifest, { operation: "cancel" }, first.requestId);
    assert.equal(stale.requestId, first.requestId);
    assert.equal(stale.cleanupGeneration, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a slow cleanup capability probe uses the caller's deadline (#934)", async () => {
  const directory = await mkdtemp(join(tmpdir(), "slow-cleanup-capabilities-"));
  const manifest: TuiWorkerManifest = {
    protocol: 1,
    ownerSessionId: "parent",
    taskId: "task-1",
    runtimeId: "runtime-1",
    groupId: `subagent-job-${"a".repeat(24)}`,
    childId: `subagent-child-${"b".repeat(24)}`,
    attempt: 1,
    workerEpoch: "c".repeat(32),
    controlToken: "d".repeat(64),
    controlSocket: join(directory, "control.sock"),
    sessionFile: join(directory, "session.jsonl"),
    presentation: "background",
    placement: {
      socketPath: "/tmp/tmux",
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%1",
      ownershipNonce: "e".repeat(64),
    },
  };
  new TuiWorkerStore(directory).writeManifest(manifest);
  const requests: string[] = [];
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", (frame) => {
      const request = JSON.parse(String(frame));
      requests.push(request.operation);
      const reply = () =>
        socket.end(
          JSON.stringify({
            protocol: 1,
            requestId: request.requestId,
            workerEpoch: manifest.workerEpoch,
            ok: true,
            sequence: requests.length,
            receipt: "applied",
            data: { capabilities: { cleanupReceiptGenerations: true } },
          }) + "\n",
        );
      if (request.operation === "capabilities") {
        const timer = setTimeout(reply, 2200);
        socket.once("close", () => clearTimeout(timer));
      } else reply();
    });
  });
  await new Promise<void>((resolve) => server.listen(manifest.controlSocket, resolve));
  try {
    const result = await callTuiWorker(manifest, { operation: "cancel" }, { timeoutMs: 8000 });
    assert.equal(result.ok, true);
    assert.deepEqual(requests, ["capabilities", "cancel"]);
    assert.ok(result.requestId.startsWith("cleanup-cancel-1:"));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("a receipt makes a slow control request definitely accepted", async () => {
  const directory = await mkdtemp(join(tmpdir(), "prompt-receipt-timeout-"));
  const socketPath = join(directory, "control.sock");
  const server = net.createServer((socket) => {
    socket.on("data", () => {
      socket.write(
        JSON.stringify({
          protocol: 1,
          requestId: "one",
          workerEpoch: "epoch",
          ok: true,
          sequence: 1,
          receipt: "queued",
        }) + "\n",
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  try {
    await assert.rejects(
      exchangeTuiWorker(socketPath, { requestId: "one" }, "epoch", { timeoutMs: 30 }),
      /accepted and is still running/,
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

for (const mode of ["advancing", "stalled", "continuous"]) {
  test(`prompt response wait stays bounded with worker progress ${mode}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "prompt-progress-"));
    const socketPath = join(directory, "control.sock");
    let requests = 0;
    let reads = 0;
    let connection: net.Socket | undefined;
    const server = net.createServer((socket) => {
      connection = socket;
      socket.on("data", () => {
        requests++;
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const work = exchangeTuiWorker(socketPath, { requestId: "one" }, "epoch", {
        timeoutMs: 100,
        readProgress: () => {
          reads++;
          if (mode === "advancing" && reads === 3)
            queueMicrotask(() =>
              connection?.end(
                JSON.stringify({
                  protocol: 1,
                  requestId: "one",
                  workerEpoch: "epoch",
                  ok: true,
                  sequence: 3,
                  receipt: "accepted",
                }) + "\n",
              ),
            );
          return mode === "stalled" ? 0 : reads;
        },
      });
      if (mode === "advancing") {
        assert.equal((await work).ok, true);
        assert.ok(reads >= 3);
      } else {
        await assert.rejects(work, Error);
        if (mode === "stalled") assert.equal(reads, 2);
        else assert.ok(reads >= 3);
      }
      assert.equal(requests, 1);
    } finally {
      connection?.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  });
}
