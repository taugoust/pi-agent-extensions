// #461: explicit human confirmation drops adopted records without touching their owners.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackgroundJobManager } from "./manager.ts";
import { JobStore } from "./store.ts";

const root = await mkdtemp(join(tmpdir(), "background-job-adopted-cleanup-"));
const store = new JobStore(join(root, "state"), join(root, "runtime"));
let backendCalls = 0;
const backend = {
  async launch() {
    throw new Error("not used");
  },
  async paneState() {
    backendCalls++;
    throw new Error("adopted pane must not be inspected");
  },
  async reap() {
    backendCalls++;
    throw new Error("adopted pane must not be reaped");
  },
};
const manager = new BackgroundJobManager(store, backend);
const releasedLeases = [];
manager.releaseReadLease = async (token) => {
  releasedLeases.push(token);
  return true;
};
const common = {
  schemaVersion: 1,
  command: "fixture",
  cwd: root,
  shell: "/bin/sh",
  createdAt: new Date().toISOString(),
  ownerPid: process.pid,
  sessionId: "dead-session",
};

try {
  await store.initialize();
  const paneId = `job-${"a".repeat(24)}`;
  const observedId = `job-${"b".repeat(24)}`;
  await store.create(
    {
      ...common,
      id: paneId,
      pane: {
        paneId: "%1",
        socket: join(root, "tmux.sock"),
        serverPid: process.pid,
        panePid: process.pid,
        serverToken: "server-token",
        created: new Date().toISOString(),
      },
    },
    "fixture",
    "",
  );
  await store.create(
    {
      ...common,
      id: observedId,
      observed: {
        pid: process.pid,
        startToken: "observed-token",
        logPath: join(root, "observed.log"),
        logDevice: 1,
        logInode: 2,
      },
    },
    "fixture",
    "",
  );
  await store.writeReadLease(observedId, { lease: { token: "lease-token" } });

  await assert.rejects(manager.cancelDeadSession("dead-session"));
  let requested;
  await assert.rejects(
    manager.cancelDeadSessionWithAdoptedCleanup("dead-session", async (records) => {
      requested = records;
      return false;
    }),
  );
  assert.equal(await store.exists(store.jobDir(paneId)), true);

  await manager.cancelDeadSessionWithAdoptedCleanup("dead-session", async (records) => {
    requested = records;
    return true;
  });
  assert.deepEqual(requested, [
    { id: paneId, kind: "pane" },
    { id: observedId, kind: "observed" },
  ]);
  assert.equal(await store.exists(store.jobDir(paneId)), false);
  assert.equal(await store.exists(store.jobDir(observedId)), false);
  assert.deepEqual(releasedLeases, ["lease-token"]);
  assert.equal(backendCalls, 0);
  console.log("PASS confirmed adopted cleanup drops records without pane or process actions");
} finally {
  await rm(root, { recursive: true, force: true });
}
