import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackgroundJobManager } from "./manager.ts";
import { JobStore } from "./store.ts";
import type { JobMetadata, JobResult } from "./types.ts";

const terminalStatuses = ["completed", "failed", "cancelled"] as const;
const id = "job-000000000000000000000001";

async function fixture(observed: boolean) {
  const root = await mkdtemp(join(tmpdir(), "publication-race-"));
  const store = new JobStore(join(root, "state"), join(root, "runtime"));
  await store.initialize();
  const metadata: JobMetadata = {
    schemaVersion: 1,
    id,
    command: "unused",
    cwd: root,
    shell: "bash",
    createdAt: new Date(Date.now() - 31_000).toISOString(),
    ownerPid: 99999999,
    ownerToken: "linux-proc:1",
    sessionId: "owner",
    ...(observed
      ? {
          observed: {
            pid: 99999999,
            startToken: "linux-proc:1",
            logPath: join(root, "log"),
            logDevice: 1,
            logInode: 1,
          },
        }
      : {}),
  };
  await store.create(metadata, "unused", Buffer.alloc(0));
  const manager = new BackgroundJobManager(store, {} as any);
  return { root, store, manager };
}

for (const observed of [false, true]) {
  const branch = observed ? "observed-process" : "startup-owner";
  test(`${branch} reconciliation returns each competing terminal publisher winner`, async () => {
    for (const status of terminalStatuses) {
      const { root, store, manager } = await fixture(observed);
      try {
        const candidate: JobResult = {
          schemaVersion: 1,
          status: "lost",
          exitCode: null,
          finishedAt: new Date(0).toISOString(),
        };
        const winner: JobResult = {
          ...candidate,
          status,
          exitCode: status === "completed" ? 0 : null,
        };
        const publish = store.publishResult.bind(store);
        let raced = false;
        store.publishResult = async (jobId, result) => {
          if (!raced) {
            raced = true;
            await publish(jobId, winner);
          }
          return await publish(jobId, result);
        };
        const record = await manager.get(id);
        assert.equal(record.status, status);
        assert.deepEqual(record.result, winner);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  });

  test(`${branch} reconciliation fails closed without a readable publication winner`, async () => {
    for (const failure of ["missing", "unreadable"] as const) {
      const { root, store, manager } = await fixture(observed);
      try {
        const publish = store.publishResult.bind(store);
        let terminalPublished = false;
        store.publishResult = async (...args) => {
          terminalPublished = true;
          return await publish(...args);
        };
        const read = store.readResult.bind(store);
        store.readResult = async (jobId) => {
          if (terminalPublished) {
            if (failure === "missing") return undefined;
            throw Object.assign(new Error("result read denied"), { code: "EACCES" });
          }
          return await read(jobId);
        };
        await assert.rejects(manager.get(id));
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  });
}
