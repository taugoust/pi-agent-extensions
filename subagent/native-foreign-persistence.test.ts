import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { atomicPrivateJson, readPrivateJson } from "./tui-worker-store.ts";
import { TuiNativeManager } from "./tui-native.ts";
import { processOwnerIdentity } from "../shared/process-owner.ts";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "foreign-persistence-"));
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  );
  manager.owner = "root-session";
  // These tests isolate the persistence CAS. Process-death authentication is
  // exercised by the owner-lock and descendant integration tests.
  manager.ownerProcessGone = async () => true;
  const id = `subagent-job-${"a".repeat(24)}`;
  const path = join(root, "groups", `${id}.json`);
  const initial = {
    version: 1,
    id,
    owner: "foreign-session",
    createdAt: "2026-01-01",
    mode: "single",
    background: true,
    cancelled: false,
    parentOwnerToken: "dead-owner",
    operatorEnabled: false,
    launcher: "unused",
    launchMode: "none",
    children: [
      {
        childId: `subagent-child-${"b".repeat(24)}`,
        taskId: `subagent-task-${"c".repeat(24)}`,
        attempt: 1,
        directory: join(root, "workers", "d".repeat(24)),
        spec: { task: "fixture", cwd: root },
        state: "pending",
        operatorCapability: "e".repeat(64),
        started: false,
        notifiedSequence: 0,
      },
    ],
  };
  atomicPrivateJson(path, initial);
  manager.savedGroups.set(id, JSON.stringify(initial));
  return {
    manager,
    initial,
    id,
    path,
    close: async () => {
      await manager.shutdown(false);
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("a fresh foreign snapshot reconciles after the owner's final disk update", async () => {
  const f = await fixture();
  try {
    atomicPrivateJson(f.path, { ...f.initial, cancelled: true });
    const fresh = f.manager.readGroupFromDisk(f.id);
    fresh.reaping = true;
    assert.equal(await f.manager.persistDeadOwnerGroup(fresh), true);
    const saved: any = readPrivateJson(f.path);
    assert.equal(saved.cancelled, true);
    assert.equal(saved.reaping, true);
  } finally {
    await f.close();
  }
});

test("a reused PID cannot retain a dead cleanup owner's fence", async () => {
  const f = await fixture();
  try {
    const group: any = f.initial;
    group.reaping = true;
    group.reapingToken = "f".repeat(24);
    group.reapingOwner = { ...processOwnerIdentity(), bootId: "previous-boot" };
    f.manager.restoreGroup(group);
    assert.equal(group.reaping, undefined);
    assert.equal(group.reapingOwner, undefined);
  } finally {
    await f.close();
  }
});

test("another flight advancing the cache cannot authorize a stale foreign write", async () => {
  const f = await fixture();
  try {
    const stale = f.manager.readGroupFromDisk(f.id);
    const fresh = f.manager.readGroupFromDisk(f.id);
    fresh.cancelled = true;
    assert.equal(await f.manager.persistDeadOwnerGroup(fresh), true);
    stale.reaping = true;
    assert.equal(await f.manager.persistDeadOwnerGroup(stale), false);
    const saved: any = readPrivateJson(f.path);
    assert.equal(saved.cancelled, true);
    assert.equal(saved.reaping, undefined);
  } finally {
    await f.close();
  }
});
