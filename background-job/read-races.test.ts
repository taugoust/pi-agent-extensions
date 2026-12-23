import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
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

async function metadataFixture() {
  const root = await mkdtemp(join(tmpdir(), "job-bounded-json-"));
  const store = new JobStore(root);
  const id = `job-${"b".repeat(24)}`;
  const metadata = {
    schemaVersion: 1,
    id,
    sessionId: "owner",
    command: ":",
    cwd: root,
    shell: "/bin/sh",
    createdAt: new Date().toISOString(),
    ownerPid: process.pid,
  };
  await mkdir(store.jobDir(id), { recursive: true, mode: 0o700 });
  const path = store.path(id, "metadata.json");
  await writeFile(path, JSON.stringify(metadata), { mode: 0o600 });
  return { root, store, id, path };
}

test("job JSON allocates opened size plus sentinel, not the 128 KiB limit", async (t) => {
  const f = await metadataFixture();
  try {
    const expected = await f.store.readMetadata(f.id);
    const size = (await fs.stat(f.path)).size;
    const sizes: number[] = [];
    const allocate = Buffer.alloc;
    t.mock.method(Buffer, "alloc", (size: number, ...args: any[]) => {
      sizes.push(size);
      return allocate(size, ...args);
    });
    assert.deepEqual(await f.store.readMetadata(f.id), expected);
    assert.deepEqual(sizes, [size + 1]);
    assert.ok(size + 1 < 128 * 1024);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("job JSON rejects oversize, growth, truncation and permission changes", async (t) => {
  const open = fs.open;
  for (const change of ["oversized", "grow", "grow-after-read", "shrink", "permissions"]) {
    const f = await metadataFixture();
    try {
      if (change === "oversized") await writeFile(f.path, " ".repeat(128 * 1024 + 1));
      t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
        const file = await open(...args);
        if (args[0] === f.path) {
          const read = file.read.bind(file);
          t.mock.method(file, "read", async (...readArgs: any[]) => {
            if (change === "grow") await fs.appendFile(f.path, " ");
            if (change === "shrink") await fs.truncate(f.path, 1);
            const result = await read(...readArgs);
            if (change === "grow-after-read") await fs.appendFile(f.path, " ");
            if (change === "permissions") await fs.chmod(f.path, 0o644);
            return result;
          });
        }
        return file;
      });
      syncBuiltinESMExports();
      await assert.rejects(f.store.readMetadata(f.id), Error, change);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      await rm(f.root, { recursive: true, force: true });
    }
  }
});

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
