import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobStore } from "./store.js";
import { BackgroundJobManager } from "./manager.js";
import { processStartToken } from "./tmux.js";

// Model the deployed old protocol, which has State and LegacyRetention but no keyed locks
// or reservation index. Live verification additionally runs the archived, unmodified old classes.
const root = await mkdtemp(join(tmpdir(), "job-legacy-overlap-"));
const token = await processStartToken(process.pid);
const gate = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let sequence = 0;
function launch() {
  return {
    schemaVersion: 1,
    windowId: "@1",
    paneId: `%${++sequence}`,
    panePid: process.pid,
    paneStartToken: token,
    launchedAt: new Date().toISOString(),
  };
}
async function stores(name) {
  const location = join(root, name);
  await mkdir(location, { mode: 0o700 });
  const current = new JobStore(location);
  await current.initialize();
  return { current, old: new JobStore(location), location };
}
async function fixture(store, cwd, terminal = true, overrides = {}) {
  const id = `job-${(++sequence).toString(16).padStart(24, "0")}`;
  await store.create(
    {
      schemaVersion: 1,
      id,
      command: ":",
      cwd,
      shell: "/bin/sh",
      createdAt: new Date().toISOString(),
      ownerPid: process.pid,
      ownerToken: token,
      sessionId: "owner",
      ...overrides,
    },
    ":",
    Buffer.alloc(0),
  );
  if (!overrides.observed) await store.writeLaunch(id, launch());
  if (terminal)
    await store.publishResult(id, {
      schemaVersion: 1,
      status: "completed",
      exitCode: 0,
      finishedAt: new Date().toISOString(),
    });
  await writeFile(store.path(id, "output.log"), "retained output\n", { mode: 0o600 });
  return id;
}
async function legacyReap(store, id) {
  await store.withRetentionLock(() => store.remove(id));
}
function gone(error) {
  return error.code === "BACKGROUND_JOB_NOT_FOUND";
}
function backend() {
  return {
    async launch() {
      return launch();
    },
    async paneState() {
      return { exists: true, dead: false };
    },
    async reap() {},
  };
}

try {
  {
    const { current, old, location } = await stores("retrieval");
    const id = await fixture(current, location);
    const mark = current.markNotified.bind(current);
    current.markNotified = async (target) => {
      const answer = await mark(target);
      await legacyReap(old, target);
      return answer;
    };
    await assert.rejects(new BackgroundJobManager(current, backend()).output(id), gone);
    assert.equal(await current.exists(current.jobDir(id)), false);
    assert.equal(await current.exists(current.path(id, "metadata.json")), false);
    console.log("PASS legacy deletion after notification cannot resurrect retrieved state");
  }
  {
    const { current, old, location } = await stores("publish");
    const id = await fixture(current, location, false);
    const healthy = await fixture(current, location);
    const manager = new BackgroundJobManager(current, {
      ...backend(),
      async paneState(target) {
        await legacyReap(old, target);
        return { exists: false, dead: true };
      },
    });
    await assert.rejects(manager.get(id), gone);
    assert.equal(await current.exists(current.jobDir(id)), false);
    assert.deepEqual(
      (await manager.list()).map((record) => record.metadata.id),
      [healthy],
    );
    console.log("PASS reconciliation after legacy deletion is gone and healthy listing survives");
  }
  {
    const { current, old, location } = await stores("lease");
    const id = await fixture(current, location, false, {
      observed: {
        pid: process.pid,
        startToken: token,
        logPath: join(location, "external.log"),
        logDevice: 1,
        logInode: 2,
        supervised: true,
      },
    });
    await current.writeReadLease(id, { leasing: true, relet: true, leaseTtlMs: 1000 });
    const manager = new BackgroundJobManager(current, backend());
    const released = [];
    manager.releaseReadLease = async (lease) => {
      released.push(lease);
      return true;
    };
    manager.supervisedLogs = async () => {
      await legacyReap(old, id);
      return {
        content: Buffer.from("saved\n"),
        size: 6,
        nextByteOffset: 6,
        device: 1,
        inode: 2,
        lease: { status: "granted", token: "private-token" },
      };
    };
    await assert.rejects(manager.output(id), gone);
    assert.equal(await current.exists(current.jobDir(id)), false);
    assert.deepEqual(released, ["private-token"]);
    console.log("PASS legacy deletion during supervised renewal returns its unpersisted lease");
  }
  {
    const { current, location } = await stores("io");
    const id = await fixture(current, location);
    const failure = Object.assign(new Error("device failed"), { code: "EIO" });
    current.markRetrieved = async () => {
      throw failure;
    };
    await assert.rejects(
      new BackgroundJobManager(current, backend()).output(id),
      (e) => e === failure,
    );
    assert.equal(await current.exists(current.path(id, "metadata.json")), true);
    const missingExternal = Object.assign(new Error("external log missing"), { code: "ENOENT" });
    const manager = new BackgroundJobManager(current, backend());
    manager.readOutput = async () => {
      throw missingExternal;
    };
    await assert.rejects(manager.output(id), (e) => e === missingExternal);
    console.log("PASS existing job IO errors retain their identity and errno");
  }
  {
    const { current, old, location } = await stores("quota");
    let launches = 0;
    let stateHeld = false;
    const manager = new BackgroundJobManager(current, {
      ...backend(),
      async launch() {
        assert.equal(stateHeld, false);
        launches++;
        return launch();
      },
      async paneState() {
        assert.equal(stateHeld, false, "backend probe inside State");
        return { exists: true, dead: false };
      },
    });
    await manager.start({ command: ":", cwd: location, sessionId: "owner" });
    await old.withLock(async () => {
      for (let count = 0; count < 30; count++) await fixture(old, location, false);
    });
    // Include a legacy directory created after the outside snapshot, just before admission.
    const withLock = current.withLock.bind(current);
    let addDelta = true;
    current.withLock = async (operation) => {
      if (addDelta) {
        addDelta = false;
        await old.withLock(() => fixture(old, location, false));
      }
      return await withLock(async (assertOwned) => {
        stateHeld = true;
        try {
          return await operation(assertOwned);
        } finally {
          stateHeld = false;
        }
      });
    };
    await assert.rejects(manager.start({ command: ":", cwd: location, sessionId: "owner" }));
    assert.equal(launches, 1);
    assert.equal((await current.listIds()).length, 32);
    const otherCwd = join(location, "other");
    await mkdir(otherCwd);
    await manager.start({ command: ":", cwd: otherCwd, sessionId: "owner" });
    assert.equal(launches, 2, "per-directory quota refused another directory");
    await old.withLock(async () => {
      for (let count = 0; count < 31; count++) await fixture(old, otherCwd, false);
    });
    await assert.rejects(manager.start({ command: ":", cwd: root, sessionId: "owner" }));
    assert.equal(launches, 2, "global quota admitted a 65th job");
    assert.equal((await current.listIds()).length, 64);
    console.log("PASS legacy directory union enforces 32 cwd and 64 global quotas without probes");
  }
  {
    const { current, location } = await stores("quota-io");
    const id = await fixture(current, location, false);
    const read = current.readMetadata.bind(current);
    const failure = Object.assign(new Error("metadata device failed"), { code: "EIO" });
    current.readMetadata = async (target) => {
      if (target === id) throw failure;
      return await read(target);
    };
    let launched = false;
    const manager = new BackgroundJobManager(current, {
      ...backend(),
      async launch() {
        launched = true;
        return launch();
      },
    });
    await assert.rejects(manager.start({ command: ":", cwd: location }), (e) => e === failure);
    assert.equal(launched, false);
    console.log("PASS unknown metadata errors never silently undercount admission");
  }
  {
    const { current, old, location } = await stores("stale-quota");
    const ids = [];
    await old.withLock(async () => {
      for (let count = 0; count < 32; count++) ids.push(await fixture(old, location, false));
    });
    await current.writeStartReservations(ids);
    let launches = 0;
    const manager = new BackgroundJobManager(current, {
      ...backend(),
      async launch() {
        launches++;
        return launch();
      },
      async paneState() {
        return { exists: false, dead: true };
      },
    });
    await manager.start({ command: ":", cwd: location, sessionId: "owner" });
    assert.equal(launches, 1, "stale index falsely refused recovered capacity");
    for (const id of ids) assert.equal((await current.readResult(id)).status, "lost");
    console.log("PASS stale legacy and indexed reservations reconcile before valid admission");
  }
  {
    const { current, old, location } = await stores("ownership");
    const id = await fixture(current, location);
    const held = gate();
    const release = gate();
    const owner = old.withLock(() =>
      old.withRetentionLock(async () => {
        held.resolve();
        await release.promise;
        await old.replaceMetadata({ ...(await old.readMetadata(id)), sessionId: "foreign" });
      }),
    );
    await held.promise;
    let reaped = false;
    const manager = new BackgroundJobManager(current, {
      ...backend(),
      async reap() {
        reaped = true;
      },
    });
    const deletion = manager.reap(id, "owner");
    const refused = assert.rejects(deletion);
    await pause(100);
    release.resolve();
    await owner;
    await refused;
    assert.equal(reaped, false);
    assert.equal((await current.readMetadata(id)).sessionId, "foreign");
    console.log("PASS old ownership transfer is rechecked after destructive lock acquisition");
  }
  for (const expiry of [false, true]) {
    const { current, old, location } = await stores(`retention-${expiry}`);
    const id = await fixture(current, location);
    await current.markRetrieved(id, 1);
    const held = gate();
    const release = gate();
    let released = false;
    let reaped = false;
    const owner = old.withRetentionLock(async () => {
      held.resolve();
      await release.promise;
    });
    await held.promise;
    const manager = new BackgroundJobManager(current, {
      ...backend(),
      async reap() {
        assert.equal(released, true, "destruction entered under old retention owner");
        reaped = true;
      },
    });
    const deletion = expiry ? manager.reapExpired(id, Date.now(), 1) : manager.reap(id, "owner");
    try {
      await pause(100);
      assert.equal(reaped, false);
    } finally {
      released = true;
      release.resolve();
    }
    await owner;
    await deletion;
    assert.equal(reaped, true, "deletion never completed after old owner released");
    assert.equal(await current.exists(current.jobDir(id)), false);
  }
  console.log(
    "PASS legacy retention excludes manual reap and expiry until release then completion",
  );
  {
    const { current, old, location } = await stores("preservation");
    const id = await fixture(current, location);
    const preserved = gate();
    const release = gate();
    let snapshot;
    let legacyEntered = false;
    const manager = new BackgroundJobManager(current, backend());
    const cleanup = manager.reapSession("owner", async (payload) => {
      snapshot = payload;
      preserved.resolve();
      await release.promise;
    });
    await preserved.promise;
    const deletion = old.withRetentionLock(async () => {
      legacyEntered = true;
      assert.equal(snapshot.jobs[0].output, "retained output\n");
      // The old API reports ENOENT when preservation already removed the job.
      try {
        await old.remove(id);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    });
    const manual = assert.rejects(manager.reap(id, "owner"), gone);
    try {
      await pause(100);
      assert.equal(legacyEntered, false);
    } finally {
      release.resolve();
    }
    await cleanup;
    await deletion;
    await manual;
    assert.equal(legacyEntered, true);
    console.log("PASS preservation excludes old and new deletion then both callers complete");
  }
  {
    const { current, location } = await stores("independent");
    const id = await fixture(current, location);
    const entered = gate();
    const release = gate();
    const manager = new BackgroundJobManager(current, {
      ...backend(),
      async reap() {
        entered.resolve();
        await release.promise;
      },
    });
    const deletion = manager.reap(id, "owner");
    await entered.promise;
    try {
      // Hold deletion beyond the existing five-second lock deadline. Another same-session start
      // must finish before release, not merely succeed after a longer lock timeout.
      const start = await manager.start({ command: ":", cwd: location, sessionId: "owner" });
      assert.equal(start.status, "running");
      await pause(5100);
      assert.equal(await current.exists(current.jobDir(id)), true);
    } finally {
      release.resolve();
    }
    await deletion;
    console.log("PASS slow manual reap leaves unrelated same-session starts independent");
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
