import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackgroundJobManager } from "./manager.ts";
import { JobStore } from "./store.ts";
import { inspectCleanupOwner } from "./cleanup-owner.ts";

async function fixture(ownerToken?: string) {
  const root = await mkdtemp(join(tmpdir(), "dead-worker-job-cleanup-"));
  const store = new JobStore(join(root, "state"), join(root, "runtime"));
  await store.initialize();
  await store.create(
    {
      schemaVersion: 1,
      id: "job-000000000000000000000001",
      command: "unused",
      cwd: root,
      shell: "bash",
      createdAt: new Date(0).toISOString(),
      ownerPid: 42,
      ...(ownerToken ? { ownerToken } : {}),
      sessionId: "dead-worker",
    },
    "unused",
    Buffer.alloc(0),
  );
  const manager = new BackgroundJobManager(store, {} as any);
  let cancellations = 0;
  manager.cancel = async () => {
    cancellations++;
  };
  return { root, manager, cancellations: () => cancellations };
}

test("dead job cleanup requires inventory death proof", async () => {
  for (const owner of ["unknown", "absent"] as const) {
    const { root, manager, cancellations } = await fixture(
      owner === "absent" ? undefined : "token",
    );
    try {
      if (owner === "unknown")
        manager.cleanupOwner = (metadata: any) =>
          inspectCleanupOwner(metadata, async () => {
            throw Object.assign(new Error("permission denied"), { code: "EACCES" });
          });
      await assert.rejects(manager.reapDeadSession("dead-worker", async () => {}));
      assert.equal(cancellations(), 0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("dead worker cleanup rechecks identity under the job lock before cancellation", async () => {
  const { root, manager, cancellations } = await fixture("owner-token");
  let probes = 0;
  manager.cleanupOwner = async (metadata: any) => {
    if (++probes === 1) return "dead";
    return await inspectCleanupOwner(metadata, async () => {
      throw Object.assign(new Error("transient procfs failure"), { code: "EIO" });
    });
  };
  try {
    await assert.rejects(manager.reapDeadSession("dead-worker", async () => {}));
    assert.equal(probes, 2);
    assert.equal(cancellations(), 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
