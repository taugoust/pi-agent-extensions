// #461: explicit human confirmation drops adopted records without touching their owners.
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile, readFile, stat } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackgroundJobManager } from "./manager.ts";
import { JobStore } from "./store.ts";
import { processStartToken } from "./tmux.ts";

const root = await mkdtemp(join(tmpdir(), "background-job-adopted-cleanup-"));
const originalCwd = process.cwd();
const repository = join(root, "repository");
const harnessCwd = join(root, "harness");
const workerCwd = join(root, "worker");
const git = (...args: string[]) => execFileSync("git", args, { stdio: "pipe" });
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
  cwd: workerCwd,
  shell: "/bin/sh",
  createdAt: new Date().toISOString(),
  ownerPid: process.pid,
  sessionId: "dead-session",
};

try {
  await mkdir(repository);
  git("init", repository);
  git(
    "-C",
    repository,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "-c",
    "core.hooksPath=/dev/null",
    "commit",
    "--allow-empty",
    "-m",
    "fixture",
  );
  git("-C", repository, "worktree", "add", "--detach", harnessCwd, "HEAD");
  git("-C", repository, "worktree", "add", "--detach", workerCwd, "HEAD");
  await writeFile(join(workerCwd, "unrelated-work"), "keep worker checkout");
  await writeFile(join(harnessCwd, "unrelated-work"), "keep harness checkout");
  process.chdir(harnessCwd);
  await store.initialize();
  const paneId = `job-${"a".repeat(24)}`;
  const observedId = `job-${"b".repeat(24)}`;
  await store.create(
    {
      ...common,
      id: paneId,
      pane: {
        paneId: "%1",
        sessionId: "$1",
        windowId: "@1",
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
  // The observed process is this test, so its job is still running and needs confirmation.
  const observedLog = join(root, "observed.log");
  await writeFile(observedLog, "");
  const observedLogStat = await stat(observedLog);
  await store.create(
    {
      ...common,
      id: observedId,
      observed: {
        pid: process.pid,
        startToken: await processStartToken(process.pid),
        logPath: observedLog,
        logDevice: observedLogStat.dev,
        logInode: observedLogStat.ino,
      },
    },
    "fixture",
    "",
  );
  await store.writeReadLease(observedId, { lease: { token: "lease-token" } });
  // A finished adopted pane job watches nothing, so worker cleanup drops its record unasked.
  const finishedId = `job-${"c".repeat(24)}`;
  await store.create(
    {
      ...common,
      id: finishedId,
      pane: {
        paneId: "%2",
        sessionId: "$1",
        windowId: "@1",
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
  await store.publishResult(finishedId, {
    schemaVersion: 1,
    status: "completed",
    exitCode: 0,
    finishedAt: new Date().toISOString(),
  });

  // The pane job is lost (its tmux socket is gone) and the other is completed. Neither blocks
  // dead-worker cleanup, which leaves them for reap to preserve. The live observed job still
  // blocks without confirmation.
  await assert.rejects(manager.cancelDeadSession("dead-session"));
  assert.equal(await store.exists(store.jobDir(finishedId)), true);
  assert.equal(await store.exists(store.jobDir(paneId)), true);
  assert.equal(await store.exists(store.jobDir(observedId)), true);
  assert.equal(backendCalls, 0);
  let requested;
  await assert.rejects(
    manager.cancelDeadSessionWithAdoptedCleanup("dead-session", async (records) => {
      requested = records;
      return false;
    }),
  );
  assert.equal(await store.exists(store.jobDir(observedId)), true);

  await manager.cancelDeadSessionWithAdoptedCleanup("dead-session", async (records) => {
    requested = records;
    return true;
  });
  assert.deepEqual(requested, [
    { id: paneId, kind: "pane" },
    { id: observedId, kind: "observed" },
    { id: finishedId, kind: "pane" },
  ]);
  assert.equal(await store.exists(store.jobDir(paneId)), false);
  assert.equal(await store.exists(store.jobDir(finishedId)), false);
  assert.equal(await store.exists(store.jobDir(observedId)), false);
  assert.deepEqual(releasedLeases, ["lease-token"]);
  assert.equal(backendCalls, 0);
  assert.equal(await readFile(join(workerCwd, "unrelated-work"), "utf8"), "keep worker checkout");
  assert.equal(await readFile(join(harnessCwd, "unrelated-work"), "utf8"), "keep harness checkout");
  assert.equal(process.cwd(), harnessCwd);
  console.log("PASS confirmed adopted cleanup drops records without pane or process actions");

  // A full child's jobs live in its live parent's session. Its cleanup never cancels an
  // adopted pane or process, and drops their records only after confirmation.
  const childId = `subagent-child-${"c".repeat(24)}`;
  const parent = { ...common, sessionId: "parent-session", childId };
  const childPane = `job-${"c".repeat(24)}`,
    childObserved = `job-${"d".repeat(24)}`,
    childDone = `job-${"e".repeat(24)}`,
    otherChild = `job-${"f".repeat(24)}`;
  const paneMetadata = {
    paneId: "%2",
    sessionId: "$1",
    windowId: "@1",
    socket: join(root, "tmux.sock"),
    serverPid: process.pid,
    panePid: process.pid,
    serverToken: "server-token",
    created: new Date().toISOString(),
  };
  await store.create({ ...parent, id: childPane, pane: paneMetadata }, "fixture", "");
  await store.create(
    {
      ...parent,
      id: childObserved,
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
  for (const [id, owner] of [
    [childDone, childId],
    [otherChild, `subagent-child-${"9".repeat(24)}`],
  ]) {
    await store.create({ ...parent, id, childId: owner }, ":", "");
    await store.publishResult(id, {
      schemaVersion: 1,
      status: "completed",
      exitCode: 0,
      finishedAt: new Date().toISOString(),
    });
  }
  const cancelled: string[] = [];
  const cancel = manager.cancel.bind(manager);
  manager.cancel = async (id: string) => {
    cancelled.push(id);
    return await cancel(id);
  };
  const exists = async (id: string) => await store.exists(store.jobDir(id));
  // Death and reap refuse adopted records, as for a local worker's own jobs.
  await assert.rejects(manager.cleanupChildJobs("parent-session", childId));
  assert.equal(await exists(childDone), true);
  // A finished worker leaves its adopted records and reaps the rest.
  await manager.cleanupChildJobs("parent-session", childId, { keepAdopted: true });
  assert.deepEqual(
    await Promise.all([childPane, childObserved, childDone, otherChild].map(exists)),
    [true, true, false, true],
  );
  await assert.rejects(
    manager.cleanupChildJobs("parent-session", childId, { confirm: async () => false }),
  );
  assert.equal(await exists(childPane), true);
  requested = undefined;
  await manager.cleanupChildJobs("parent-session", childId, {
    confirm: async (records) => {
      requested = records;
      return true;
    },
  });
  assert.deepEqual(requested, [
    { id: childPane, kind: "pane" },
    { id: childObserved, kind: "observed" },
  ]);
  assert.deepEqual(await Promise.all([childPane, childObserved, otherChild].map(exists)), [
    false,
    false,
    true,
  ]);
  assert.deepEqual(cancelled, []);
  assert.equal(backendCalls, 0);
  console.log("PASS child job cleanup never stops adopted panes or processes");
} finally {
  process.chdir(originalCwd);
  await rm(root, { recursive: true, force: true });
}
