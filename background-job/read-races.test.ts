import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { JobStore } from "./store.ts";
import { BackgroundJobManager } from "./manager.ts";

const completed = {
  schemaVersion: 1,
  status: "completed",
  exitCode: 0,
  finishedAt: new Date().toISOString(),
};

test("get reports gone when reap wins after metadata", async () => {
  const root = await mkdtemp(join(tmpdir(), "job-read-reap-"));
  try {
    const store = new JobStore(root);
    await store.initialize();
    const manager = new BackgroundJobManager(store, { async reap() {} });
    const id = `job-${"a".repeat(24)}`;
    await store.create(
      {
        schemaVersion: 1,
        id,
        sessionId: "owner",
        command: ":",
        cwd: root,
        shell: "/bin/sh",
        createdAt: new Date().toISOString(),
        ownerPid: process.pid,
      },
      ":",
      Buffer.alloc(0),
    );
    await store.publishResult(id, completed);
    store.removeOnce = async () => {
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    };
    const readMetadata = store.readMetadata.bind(store);
    let raced = false;
    store.readMetadata = async (jobId) => {
      const metadata = await readMetadata(jobId);
      if (!raced) {
        raced = true;
        await store.remove(jobId, { metadata, result: completed });
      }
      return metadata;
    };
    await assert.rejects(manager.get(id), { code: "BACKGROUND_JOB_NOT_FOUND" });
    const receipt = await manager.get(id);
    assert.equal(receipt.status, "completed");
    assert.deepEqual(receipt.result, completed);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
