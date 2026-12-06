import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { readInitialDispatch } from "../../../subagent/launch-record.ts";
import { callTuiWorker, lookupTuiWorkerReceipt } from "../../../subagent/tui-worker-client.ts";
import { TuiWorkerStore } from "../../../subagent/tui-worker-store.ts";

async function until(check) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Worker fixture did not reach the expected state");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("the stand-in publishes receipts that the real offline reader can recover", async () => {
  const root = mkdtempSync(join(tmpdir(), "launch-fake-"));
  const store = new TuiWorkerStore(root);
  const manifest = {
    protocol: 1,
    ownerSessionId: "parent",
    runtimeId: "runtime",
    groupId: `subagent-job-${"a".repeat(24)}`,
    taskId: `subagent-task-${"b".repeat(24)}`,
    childId: `subagent-child-${"c".repeat(24)}`,
    attempt: 1,
    workerEpoch: "d".repeat(32),
    controlToken: "e".repeat(64),
    controlSocket: store.path("control.sock"),
    sessionFile: store.path("session.jsonl"),
    presentation: "background",
    placement: {
      socketPath: "/tmp/private-tmux",
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%1",
      ownershipNonce: "f".repeat(64),
    },
  };
  store.writeManifest(manifest);
  writeFileSync(store.path("fake-start"), "", { mode: 0o600 });
  writeFileSync(store.path("session.jsonl"), "", { mode: 0o600 });
  const worker = spawn(
    process.execPath,
    [fileURLToPath(new URL("./fake-worker.mjs", import.meta.url))],
    {
      env: { ...process.env, PI_TUI_WORKER_MANIFEST: store.path("manifest.json") },
      stdio: "ignore",
    },
  );
  const exited = once(worker, "exit");
  try {
    await until(() => existsSync(store.path("fake.pid")));
    assert.equal(readInitialDispatch(root, manifest.childId), "none");
    const requestId = `initial:${manifest.childId}`;
    const prompt = { operation: "prompt", mode: "steer", message: "Task: fixture task" };
    const queued = await callTuiWorker(manifest, prompt, { requestId, enqueueAck: true });
    assert.equal(queued.receipt, "queued");
    assert.equal(readInitialDispatch(root, manifest.childId), "queued");
    const state = store.readState(false);
    assert.equal(state.receipts[`model:${requestId}`].response.requestId, requestId);
    assert.equal(Object.hasOwn(state.receipts, requestId), false);
    writeFileSync(store.path("fake-dispatch"), "");
    await until(() => readInitialDispatch(root, manifest.childId) === "dispatched");
    const lookup = await lookupTuiWorkerReceipt(manifest, requestId);
    assert.equal(lookup.data.receipt.receipt, "accepted");
    const replay = await callTuiWorker(manifest, prompt, { requestId, enqueueAck: true });
    assert.equal(replay.receipt, "accepted");
    const turns = readFileSync(manifest.sessionFile, "utf8").trim().split("\n");
    assert.deepEqual(
      turns.map((line) => JSON.parse(line)),
      [{ fakeTurn: "task" }],
    );
    worker.kill("SIGKILL");
    await exited;
    assert.equal(readInitialDispatch(root, manifest.childId), "dispatched");
  } finally {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
    await exited;
    rmSync(root, { recursive: true, force: true });
  }
});
