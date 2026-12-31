import assert from "node:assert/strict";
import { mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fork } from "node:child_process";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { once } from "node:events";
import { JobStore, migrateBackgroundJobMembership } from "./store.js";
import { BackgroundJobManager } from "./manager.js";
import { maintainBackgroundJobs, OUTPUT_RETENTION_MS } from "./retention.js";

const nativeFs = createRequire(import.meta.url)("node:fs/promises");
const nativeReadFile = nativeFs.readFile;
nativeFs.readFile = async (path, ...args) =>
  path === "/etc/machine-id" ? "retention-test-machine\n" : await nativeReadFile(path, ...args);
syncBuiltinESMExports();

const root = await mkdtemp(join(tmpdir(), "job-retention-races-"));
const store = new JobStore(root);
await store.initialize();
const secondStore = new JobStore(root);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const gate = () => {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
};
let sequence = 0;
const terminal = {
  schemaVersion: 1,
  status: "completed",
  exitCode: 0,
  finishedAt: new Date().toISOString(),
};
async function fixture(completed = true) {
  const id = `job-${(++sequence).toString(16).padStart(24, "0")}`;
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
  await store.writeLaunch(id, {
    schemaVersion: 1,
    unit: `pi-job-${id}.service`,
    outputPath: join(store.jobDir(id), "output.log"),
    viewerSocketPath: join(root, "tmux.sock"),
    paneId: "%1",
    launchedAt: new Date().toISOString(),
  });
  if (completed) await store.publishResult(id, terminal);
  return id;
}
let child;
try {
  // A real second process owns the lock. Live owners cannot be stolen; SIGKILL
  // must not wedge output retrieval or expiry after a Pi restart.
  const script = join(root, "lock-child.mjs");
  const storeModuleUrl = JSON.stringify(new URL("./store.js", import.meta.url).href);
  await writeFile(
    script,
    `import { createRequire, syncBuiltinESMExports } from "node:module";
    const nativeFs = createRequire(import.meta.url)("node:fs/promises");
    const readFile = nativeFs.readFile;
    nativeFs.readFile = async (path, ...args) =>
      path === "/etc/machine-id" ? "retention-test-machine\\n" : await readFile(path, ...args);
    syncBuiltinESMExports();
    const { JobStore } = await import(${storeModuleUrl});
    await new JobStore(process.argv[2]).withRetentionLock(async () => {
      setInterval(() => {}, 1000);
      process.send('locked');
      await new Promise(() => {});
    });`,
  );
  child = fork(script, [root], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
  const [message] = await once(child, "message");
  assert.equal(message, "locked");
  let entered = false;
  const contender = secondStore.withRetentionLock(async () => {
    entered = true;
  });
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
  child = undefined;
  await contender;
  assert.equal(entered, true, "dead owner blocked restart");

  // A slow cross-session reap must not block reading another job.
  {
    const slowReapId = await fixture();
    const unrelatedOutputId = await fixture();
    await store.replaceMetadata({
      ...(await store.readMetadata(slowReapId)),
      sessionId: "slow-reap-session",
    });
    await store.replaceMetadata({
      ...(await store.readMetadata(unrelatedOutputId)),
      sessionId: "independent-output-session",
    });
    await writeFile(store.path(unrelatedOutputId, "output.log"), "independent output\n", {
      mode: 0o600,
    });
    const reapEntered = gate();
    const releaseReap = gate();
    const slowReap = new BackgroundJobManager(store, {
      async reap() {
        reapEntered.resolve();
        await releaseReap.promise;
      },
    }).reap(slowReapId);
    try {
      await reapEntered.promise;
      const independentOutput = await new BackgroundJobManager(secondStore, {}).output(
        unrelatedOutputId,
      );
      assert.match(independentOutput.text, /independent output/);
    } finally {
      releaseReap.resolve();
      await slowReap;
    }
    await store.remove(unrelatedOutputId);
  }

  // Retrieval owns the per-job lock from snapshot through timestamp publication.
  // The sweeper rechecks the authoritative timestamp after acquiring that lock.
  const id = await fixture();
  await store.markRetrieved(id, Date.now() - OUTPUT_RETENTION_MS - 1000);
  const captureEntered = gate(),
    releaseCapture = gate();
  let reaped = 0;
  const backend = {
    async capture() {
      captureEntered.resolve();
      await releaseCapture.promise;
      return "final output";
    },
    async reap() {
      reaped++;
    },
  };
  const manager = new BackgroundJobManager(store, backend);
  const other = new BackgroundJobManager(secondStore, backend);
  const output = manager.output(id);
  await captureEntered.promise;
  const sweep = other.reapExpired(id, Date.now(), OUTPUT_RETENTION_MS);
  await pause(50);
  assert.equal(reaped, 0, "expiry crossed the output critical section");
  releaseCapture.resolve();
  assert.equal((await output).text, "final output");
  await sweep;
  assert.equal(reaped, 0, "expiry used its stale timestamp hint");
  assert.ok((await store.readRetrieved(id)) > Date.now() - 5000);

  // In the opposite ordering an already reaped job cannot be resurrected by a
  // timestamp write from an output read that began before expiry finished.
  await store.markRetrieved(id, Date.now() - OUTPUT_RETENTION_MS - 1000);
  const reapEntered = gate(),
    releaseReap = gate();
  backend.reap = async () => {
    reapEntered.resolve();
    await releaseReap.promise;
    reaped++;
  };
  const deleting = other.reapExpired(id, Date.now(), OUTPUT_RETENTION_MS);
  await reapEntered.promise;
  const lateOutput = manager.output(id);
  const rejected = assert.rejects(lateOutput, (error) => {
    assert.equal(error.name, "BackgroundJobNotFoundError");
    assert.equal(error.code, "BACKGROUND_JOB_NOT_FOUND");
    assert.equal(error.path, undefined);
    return true;
  });
  releaseReap.resolve();
  await deleting;
  await rejected;
  assert.equal(
    await store.exists(store.jobDir(id)),
    false,
    "late reader recreated deleted metadata",
  );

  // A job its owner cancelled is never read; the cancel starts its retention. An unread
  // completed job, or a cancellation the owner never asked for, stays.
  const finishedAt = new Date(Date.now() - OUTPUT_RETENTION_MS - 1000).toISOString();
  const expiring = new BackgroundJobManager(store, { async reap() {} });
  const cancelledId = await fixture(false);
  await store.publishResult(cancelledId, { ...terminal, status: "cancelled", finishedAt });
  await writeFile(join(store.jobDir(cancelledId), "cancel-requested"), "", { mode: 0o600 });
  const unreadId = await fixture(false);
  await store.publishResult(unreadId, { ...terminal, finishedAt });
  const lostId = await fixture(false);
  await store.publishResult(lostId, { ...terminal, status: "cancelled", finishedAt });
  for (const job of [cancelledId, unreadId, lostId])
    await expiring.reapExpired(job, Date.now(), OUTPUT_RETENTION_MS);
  assert.equal(await store.exists(store.jobDir(cancelledId)), false);
  assert.equal(await store.exists(store.jobDir(unreadId)), true);
  assert.equal(await store.exists(store.jobDir(lostId)), true);
  await store.remove(unreadId);
  await store.remove(lostId);

  const transientRemovalId = await fixture();
  const originalRemoveOnce = store.removeOnce;
  let lateFileCreated = false;
  store.removeOnce = async function (path) {
    if (!lateFileCreated) {
      lateFileCreated = true;
      await writeFile(join(path, "late-output"), "late", { mode: 0o600 });
      const error = new Error("directory changed during removal");
      error.code = "ENOTEMPTY";
      throw error;
    }
    return await originalRemoveOnce.call(this, path);
  };
  await store.remove(transientRemovalId);
  store.removeOnce = originalRemoveOnce;
  assert.equal(lateFileCreated, true, "late output entry was not exercised");
  assert.equal(await store.exists(store.jobDir(transientRemovalId)), false);
  assert.equal(
    await store.exists(join(store.jobsRoot, `.${transientRemovalId}.removal.json`)),
    false,
  );

  const busyRemovalId = await fixture();
  let busyOnce = true;
  store.removeOnce = async function (path) {
    if (busyOnce) {
      busyOnce = false;
      const error = new Error("NFS open-file busy");
      error.code = "EBUSY";
      throw error;
    }
    return await originalRemoveOnce.call(this, path);
  };
  await store.remove(busyRemovalId);
  store.removeOnce = originalRemoveOnce;
  assert.equal(busyOnce, false, "busy-file retry was not exercised");

  const readerRemovalId = await fixture();
  const activeReaderEntered = gate(),
    releaseActiveReader = gate();
  const reader = store.withReader(readerRemovalId, async () => {
    activeReaderEntered.resolve();
    await releaseActiveReader.promise;
  });
  await activeReaderEntered.promise;
  let removeFinished = false;
  const readerRemoval = store.remove(readerRemovalId).then(() => {
    removeFinished = true;
  });
  releaseActiveReader.resolve();
  await Promise.all([reader, readerRemoval]);
  assert.equal(removeFinished, true);

  const queuedRemovalId = await fixture();
  const removeEntered = gate(),
    failRemove = gate(),
    readerEntered = gate(),
    releaseReader = gate();
  let failFirstRemoval = true;
  store.removeOnce = async function (path) {
    if (!failFirstRemoval) return await originalRemoveOnce.call(this, path);
    failFirstRemoval = false;
    removeEntered.resolve();
    await failRemove.promise;
    const error = new Error("first removal failed");
    error.code = "EACCES";
    throw error;
  };
  const firstRemoval = store.remove(queuedRemovalId).catch((error) => error);
  await removeEntered.promise;
  const queuedReader = store.withReader(queuedRemovalId, async () => {
    readerEntered.resolve();
    await releaseReader.promise;
  });
  const secondRemoval = store.remove(queuedRemovalId);
  failRemove.resolve();
  await readerEntered.promise;
  releaseReader.resolve();
  assert.equal((await firstRemoval).code, "EACCES");
  await Promise.all([queuedReader, secondRemoval]);
  store.removeOnce = originalRemoveOnce;

  const retryRemovalId = await fixture();
  store.removeOnce = async function () {
    const error = new Error("permission denied during cleanup");
    error.code = "EACCES";
    throw error;
  };
  await assert.rejects(store.remove(retryRemovalId), { code: "EACCES" });
  const retryManager = new BackgroundJobManager(store, { async reap() {} });
  const preservedRecord = await retryManager.get(retryRemovalId);
  assert.equal(preservedRecord.metadata.id, retryRemovalId);
  await assert.rejects(
    retryManager.get(retryRemovalId, false, () => {
      throw new Error("foreign owner");
    }),
  );
  assert.equal(preservedRecord.result.status, "completed");
  store.removeOnce = originalRemoveOnce;
  await retryManager.reap(retryRemovalId);
  assert.equal(await store.readRemovalIntent(retryRemovalId), undefined);
  assert.equal(await store.exists(store.jobDir(retryRemovalId)), false);

  const verifiedRemovalId = await fixture();
  let verifiedPaneReaps = 0;
  const verifiedBackend = {
    async reap() {
      if (++verifiedPaneReaps > 1) throw new Error("pane identity changed after removal began");
    },
  };
  const verifiedManager = new BackgroundJobManager(store, verifiedBackend);
  store.removeOnce = async function () {
    const error = new Error("NFS busy file held open");
    error.code = "EBUSY";
    throw error;
  };
  await verifiedManager.reap(verifiedRemovalId);
  store.removeOnce = originalRemoveOnce;
  await verifiedManager.reap(verifiedRemovalId);
  assert.equal(verifiedPaneReaps, 1, "retry repeated pane mutation from removal intent");

  const restartReceiptId = await fixture();
  let restartPaneReaps = 0;
  const restartBackend = {
    async reap() {
      if (++restartPaneReaps > 1) throw new Error("restart repeated pane mutation");
    },
  };
  const restartManager = new BackgroundJobManager(store, restartBackend);
  store.removeOnce = async function () {
    const error = new Error("NFS busy file held open");
    error.code = "EBUSY";
    throw error;
  };
  await restartManager.reap(restartReceiptId);
  store.removeOnce = originalRemoveOnce;
  const restartedStore = new JobStore(root);
  await restartedStore.initialize();
  const receipt = await restartedStore.readRemovalIntent(restartReceiptId);
  assert.ok(receipt?.cleanedAt, "startup did not retain a cleanup receipt");
  const receiptInfo = await stat(join(store.jobsRoot, `.${restartReceiptId}.removal.json`));
  assert.equal(receiptInfo.mode & 0o777, 0o600, "receipt is not a private file");
  assert.equal(receiptInfo.uid, (await stat(store.jobsRoot)).uid);
  const restartedManager = new BackgroundJobManager(restartedStore, restartBackend);
  await restartedManager.reap(restartReceiptId);
  assert.equal(restartPaneReaps, 1, "startup retry repeated pane mutation");
  assert.equal(await restartedStore.readRemovalIntent(restartReceiptId), undefined);

  const concurrentSweepId = await fixture();
  const concurrentIntentPath = join(store.jobsRoot, `.${concurrentSweepId}.removal.json`);
  const concurrentTombstone = `${store.jobDir(concurrentSweepId)}.removing-99999-${"a".repeat(16)}`;
  const concurrentIntent = {
    tombstones: [concurrentTombstone.slice(store.jobsRoot.length + 1)],
    metadata: await store.readMetadata(concurrentSweepId),
    launch: await store.readLaunch(concurrentSweepId),
    result: await store.readResult(concurrentSweepId),
    reapVerified: true,
  };
  await writeFile(concurrentIntentPath, `${JSON.stringify(concurrentIntent)}\n`, { mode: 0o600 });
  const sourceObserved = gate(),
    continueSweep = gate();
  const originalExists = restartedStore.exists;
  let blockedAtSource = false;
  restartedStore.exists = async function (path) {
    if (!blockedAtSource && path === this.jobDir(concurrentSweepId)) {
      blockedAtSource = true;
      sourceObserved.resolve();
      await continueSweep.promise;
    }
    return await originalExists.call(this, path);
  };
  const concurrentInitialize = restartedStore.initialize();
  await sourceObserved.promise;
  await rename(store.jobDir(concurrentSweepId), concurrentTombstone);
  continueSweep.resolve();
  await concurrentInitialize;
  restartedStore.exists = originalExists;
  assert.equal(await store.exists(concurrentTombstone), false, "sweep missed a concurrent rename");
  assert.ok((await restartedStore.readRemovalIntent(concurrentSweepId))?.cleanedAt);
  await restartedStore.remove(concurrentSweepId);

  const staleReceiptId = await fixture();
  const staleManager = new BackgroundJobManager(store, { async reap() {} });
  store.removeOnce = async function () {
    const error = new Error("NFS busy file held open");
    error.code = "EBUSY";
    throw error;
  };
  await staleManager.reap(staleReceiptId);
  store.removeOnce = originalRemoveOnce;
  await restartedStore.initialize();
  const staleReceiptPath = join(store.jobsRoot, `.${staleReceiptId}.removal.json`);
  const staleReceipt = JSON.parse(await readFile(staleReceiptPath, "utf8"));
  staleReceipt.cleanedAt = Date.now() - 24 * 60 * 60 * 1000 - 1;
  await writeFile(staleReceiptPath, `${JSON.stringify(staleReceipt)}\n`, { mode: 0o600 });
  await restartedStore.initialize();
  assert.equal(await restartedStore.readRemovalIntent(staleReceiptId), undefined);
  await assert.rejects(staleManager.get(staleReceiptId), (error) => {
    assert.equal(error.name, "BackgroundJobNotFoundError");
    assert.equal(error.code, "BACKGROUND_JOB_NOT_FOUND");
    assert.equal(error.path, undefined);
    return true;
  });
  await assert.rejects(staleManager.get(`job-${"f".repeat(24)}`), (error) => {
    assert.equal(error.name, "BackgroundJobNotFoundError");
    assert.equal(error.code, "BACKGROUND_JOB_NOT_FOUND");
    assert.equal(error.path, undefined);
    return true;
  });
  const metadataFailureId = await fixture();
  const originalReadMetadata = store.readMetadata;
  const metadataFailure = Object.assign(new Error("metadata unavailable"), { code: "EIO" });
  store.readMetadata = async function (id) {
    if (id === metadataFailureId) throw metadataFailure;
    return await originalReadMetadata.call(this, id);
  };
  await assert.rejects(staleManager.get(metadataFailureId), (error) => {
    assert.equal(error, metadataFailure);
    assert.equal(error.code, "EIO");
    return true;
  });
  store.readMetadata = originalReadMetadata;
  await store.remove(metadataFailureId);

  const backendFailureId = await fixture();
  const backendFailure = Object.assign(new Error("backend unavailable"), { code: "EIO" });
  const backendFailureManager = new BackgroundJobManager(store, {
    async reap() {
      throw backendFailure;
    },
  });
  await assert.rejects(backendFailureManager.reap(backendFailureId), (error) => {
    assert.equal(error, backendFailure);
    assert.equal(error.code, "EIO");
    return true;
  });
  await store.remove(backendFailureId);

  const deferredRemovalId = await fixture();
  let upgradedPaneReaps = 0;
  const upgradeManager = new BackgroundJobManager(store, {
    async reap() {
      if (++upgradedPaneReaps > 1) throw new Error("unverified intent retried pane mutation");
    },
  });
  store.removeOnce = async function () {
    const error = new Error("persistent NFS busy file");
    error.code = "EBUSY";
    throw error;
  };
  await store.remove(deferredRemovalId);
  await upgradeManager.reap(deferredRemovalId);
  assert.equal(upgradedPaneReaps, 1);
  assert.equal((await store.readRemovalIntent(deferredRemovalId)).reapVerified, true);
  store.removeOnce = originalRemoveOnce;
  await upgradeManager.reap(deferredRemovalId);
  assert.equal(upgradedPaneReaps, 1, "retry repeated pane mutation after intent upgrade");
  assert.equal(await store.readRemovalIntent(deferredRemovalId), undefined);

  const pendingRemovalId = await fixture();
  const secondPendingId = await fixture();
  const unrelatedId = await fixture();
  store.removeOnce = async function () {
    const error = new Error("cleanup temporarily lacks permission");
    error.code = "EACCES";
    throw error;
  };
  await assert.rejects(store.remove(pendingRemovalId), { code: "EACCES" });
  await assert.rejects(store.remove(secondPendingId), { code: "EACCES" });
  await store.initialize();
  assert.ok(await store.readRemovalIntent(pendingRemovalId));
  assert.equal((await store.readMetadata(unrelatedId)).id, unrelatedId);
  store.removeOnce = originalRemoveOnce;
  const readDirectory = nativeFs.readdir;
  let hostScans = 0;
  nativeFs.readdir = async (path, ...args) => {
    if (path === store.jobsRoot) hostScans++;
    return await readDirectory(path, ...args);
  };
  syncBuiltinESMExports();
  await maintainBackgroundJobs(new BackgroundJobManager(store, { async reap() {} }));
  nativeFs.readdir = readDirectory;
  syncBuiltinESMExports();
  assert.equal(hostScans, 1);
  assert.equal(await store.readRemovalIntent(secondPendingId), undefined);
  console.log(JSON.stringify({ pendingRemovals: 2, hostScans }));
  assert.equal(await store.readRemovalIntent(pendingRemovalId), undefined);
  await store.remove(unrelatedId);

  const legacy = await fixture();
  await rm(store.ownersRoot, { recursive: true });
  await assert.rejects(
    new BackgroundJobManager(store, {}).listReadOnlyOwners([{ sessionId: "owner" }]),
  );
  await assert.rejects(store.initialize(false));
  await migrateBackgroundJobMembership(root);
  assert.ok((await store.listOwnerIds("owner")).includes(legacy));
  await store.replaceMetadata({ ...(await store.readMetadata(legacy)), sessionId: "transferred" });
  assert.ok(!(await store.listOwnerIds("owner")).includes(legacy));
  assert.deepEqual(await store.listOwnerIds("transferred"), [legacy]);
  await store.remove(legacy);
  assert.deepEqual(await store.listOwnerIds("transferred"), []);

  await assert.rejects(store.readRemovalIntent("not-a-job-id"));
  const corruptIntentId = await fixture();
  const corruptIntent = join(store.jobsRoot, `.${corruptIntentId}.removal.json`);
  await writeFile(corruptIntent, "{}\n", { mode: 0o600 });
  await store.initialize();
  assert.ok(await store.exists(corruptIntent));
  await assert.rejects(store.readRemovalIntent(corruptIntentId));
  await rm(corruptIntent, { force: true });
  await store.remove(corruptIntentId);

  const unreadableId = await fixture();
  const unreadable = new BackgroundJobManager(store, {
    async capture() {
      throw new Error("capture unavailable");
    },
  });
  await assert.rejects(unreadable.output(unreadableId));
  assert.equal(
    await store.readRetrieved(unreadableId),
    undefined,
    "failed reads must not start retention",
  );
  await store.remove(unreadableId);

  // Completion during a running pane snapshot must not count as inspection of
  // final output, even when a later tool get() observes the terminal result.
  const runningId = await fixture(false);
  const running = new BackgroundJobManager(store, {
    async paneState() {
      return { exists: true, dead: false };
    },
    async capture() {
      await store.publishResult(runningId, terminal);
      return "running snapshot";
    },
  });
  assert.equal((await running.output(runningId)).text, "running snapshot");
  assert.ok((await running.get(runningId)).result);
  assert.equal(await store.readRetrieved(runningId), undefined);
  await running.output(runningId);
  assert.ok(await store.readRetrieved(runningId));
  await store.remove(runningId);

  // Global expiry from a different session/store must wait for worker-session
  // preservation. No data can disappear between inventory and durable copy.
  const sessionId = await fixture();
  await writeFile(store.path(sessionId, "output.log"), "preserve me", { mode: 0o600 });
  await store.markRetrieved(sessionId, Date.now() - OUTPUT_RETENTION_MS - 1000);
  const preservedRetrievalAt = await store.readRetrieved(sessionId);
  const preserveEntered = gate(),
    releasePreserve = gate();
  let preserved = false,
    deleted = false;
  const sessionBackend = {
    async reap() {
      assert.equal(preserved, true);
      deleted = true;
    },
  };
  const owner = new BackgroundJobManager(store, sessionBackend);
  const foreign = new BackgroundJobManager(secondStore, sessionBackend);
  const cleanup = owner.reapSession("owner", async (payload) => {
    assert.equal(payload.jobs.length, 1);
    assert.equal(payload.jobs[0].output, "preserve me");
    assert.equal(payload.jobs[0].retrievedAt, preservedRetrievalAt);
    preserveEntered.resolve();
    await releasePreserve.promise;
    preserved = true;
  });
  await preserveEntered.promise;
  const expiry = foreign.reapExpired(sessionId, Date.now(), OUTPUT_RETENTION_MS).catch((error) => {
    assert.equal(error.code, "BACKGROUND_JOB_NOT_FOUND"); // session cleanup won the race
  });
  await pause(50);
  assert.equal(deleted, false, "expiry deleted a session awaiting preservation");
  releasePreserve.resolve();
  await cleanup;
  await expiry;
  assert.equal(deleted, true);
  assert.equal(await store.exists(store.jobDir(sessionId)), false);
  // A reap sent alongside cancel waits for the cancel to land instead of failing.
  const reapBackend = {
    async paneState() {
      return { exists: true, dead: false };
    },
    async reap() {},
  };
  const reaper = new BackgroundJobManager(store, reapBackend);
  const stillRunning = await fixture(false);
  await assert.rejects(reaper.reap(stillRunning), { name: "Error" });
  await writeFile(join(store.jobDir(stillRunning), "cancel-requested"), "", { mode: 0o600 });
  const reaping = reaper.reap(stillRunning);
  await pause(150);
  await store.publishResult(stillRunning, { ...terminal, status: "cancelled" });
  await reaping;
  assert.equal(
    await store.exists(store.jobDir(stillRunning)),
    false,
    "reap after cancel left the job",
  );

  // Start admission counts the reservation index: 32 per cwd and 64 in all.
  const quota = async (name, liveness = { exists: true, dead: false }) => {
    const location = await mkdtemp(join(root, `${name}-`));
    const quotaStore = new JobStore(join(location, "store"));
    await quotaStore.initialize();
    let launches = 0;
    const manager = new BackgroundJobManager(quotaStore, {
      async launch(id) {
        launches++;
        return {
          schemaVersion: 1,
          unit: `pi-job-${id}.service`,
          outputPath: join(quotaStore.jobDir(id), "output.log"),
          viewerSocketPath: join(location, "tmux.sock"),
          paneId: "%1",
          launchedAt: new Date().toISOString(),
        };
      },
      async paneState() {
        return liveness;
      },
      async reap() {},
    });
    const running = async (cwd, count) => {
      const ids = [];
      for (let i = 0; i < count; i++) {
        const id = `job-${(++sequence).toString(16).padStart(24, "0")}`;
        await quotaStore.create(
          {
            schemaVersion: 1,
            id,
            command: ":",
            cwd,
            shell: "/bin/sh",
            createdAt: new Date().toISOString(),
            ownerPid: process.pid,
          },
          ":",
          Buffer.alloc(0),
        );
        await quotaStore.writeLaunch(id, {
          schemaVersion: 1,
          unit: `pi-job-${id}.service`,
          outputPath: join(quotaStore.jobDir(id), "output.log"),
          viewerSocketPath: join(location, "tmux.sock"),
          paneId: "%1",
          launchedAt: new Date().toISOString(),
        });
        ids.push(id);
      }
      await quotaStore.writeStartReservations([
        ...((await quotaStore.readStartReservations()) ?? []),
        ...ids,
      ]);
      return ids;
    };
    return { location, quotaStore, manager, running, launches: () => launches };
  };
  {
    const q = await quota("limits");
    await q.running(q.location, 32);
    await assert.rejects(q.manager.start({ command: ":", cwd: q.location }));
    const other = await mkdtemp(join(q.location, "other-"));
    await q.manager.start({ command: ":", cwd: other });
    await q.running(other, 31);
    await assert.rejects(
      q.manager.start({ command: ":", cwd: await mkdtemp(join(root, "third-")) }),
    );
    assert.equal(q.launches(), 1);
  }
  {
    const q = await quota("stale", { exists: false, dead: true });
    const stale = await q.running(q.location, 32);
    await q.manager.start({ command: ":", cwd: q.location });
    assert.equal(q.launches(), 1);
    for (const id of stale) assert.equal((await q.quotaStore.readResult(id)).status, "lost");
  }
  {
    const q = await quota("eio");
    const [id] = await q.running(q.location, 1);
    const failure = Object.assign(new Error("metadata device failed"), { code: "EIO" });
    const read = q.quotaStore.readMetadata.bind(q.quotaStore);
    q.quotaStore.readMetadata = async (target) => {
      if (target === id) throw failure;
      return await read(target);
    };
    await assert.rejects(q.manager.start({ command: ":", cwd: q.location }), (e) => e === failure);
    assert.equal(q.launches(), 0);
  }

  // Manual reap takes only the job lock, so a held session lock does not block it.
  {
    const id = await fixture();
    const held = gate();
    const release = gate();
    const session = store.withSessionLock("owner", async () => {
      held.resolve();
      await release.promise;
    });
    await held.promise;
    await new BackgroundJobManager(store, { async reap() {} }).reap(id);
    release.resolve();
    await session;
    assert.equal(await store.exists(store.jobDir(id)), false);
  }

  // An adoption that moves the job to another owner while reap waits is rechecked.
  {
    const id = await fixture();
    const held = gate();
    const release = gate();
    const transfer = store.withJobLock(id, async () => {
      held.resolve();
      await release.promise;
      await store.replaceMetadata({ ...(await store.readMetadata(id)), sessionId: "foreign" });
    });
    await held.promise;
    const deletion = assert.rejects(new BackgroundJobManager(store, { async reap() {} }).reap(id));
    release.resolve();
    await transfer;
    await deletion;
    assert.equal((await store.readMetadata(id)).sessionId, "foreign");
  }
  console.log(
    "background-job retention races passed: cross-process locks, reset-vs-expiry, no " +
      "resurrection, snapshot completion, session preservation, reap waits for cancel, " +
      "start admission, reap without the session lock and owner recheck",
  );
} finally {
  if (child) {
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
  }
  await rm(root, { recursive: true, force: true });
}
