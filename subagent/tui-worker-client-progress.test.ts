import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workerRequest } from "./tui-worker-client.ts";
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
