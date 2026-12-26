import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire, syncBuiltinESMExports } from "node:module";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { TuiNativeManager } from "./tui-native.ts";
import { atomicPrivateJson } from "./tui-worker-store.ts";

const childMode = process.env.PI_OWNER_LOCK_CHILD === "1";
const activationChildMode = process.env.PI_OWNER_LOCK_ACTIVATE_CHILD === "1";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "native-owner-lock-"));
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => false,
    8,
  );
  return { root, manager };
}

function lockPath(manager: any, owner: string) {
  return join(
    manager.root,
    `owner-${createHash("sha256").update(owner).digest("hex").slice(0, 32)}.lock`,
  );
}

function installRecord(manager: any, owner: string, update: (record: any) => any) {
  const lock = lockPath(manager, owner);
  mkdirSync(lock, { mode: 0o700 });
  const record = update(manager.ownerRecord(owner));
  const ownerFile = `owner-${record.nonce}`;
  writeFileSync(join(lock, ownerFile), `${JSON.stringify(record)}\n`, {
    mode: 0o600,
  });
  return { lock, ownerFile, record };
}

function writeLegacyLock(lock: string, record: { pid: number; token?: string }) {
  writeFileSync(lock, JSON.stringify(record), { mode: 0o600 });
}

function leftoverRetiredLocks(root: string) {
  return readdirSync(root).filter((name) => name.startsWith(".owner-retired-"));
}

function staleRecord(record: any) {
  return { ...record, pid: 2147483000, processToken: "2147483000:1" };
}

function waitForFile(path: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const check = () => {
      if (existsSync(path)) return resolve();
      if (Date.now() >= deadline) return reject(new Error(`Timed out waiting for ${path}`));
      setTimeout(check, 10);
    };
    check();
  });
}

function waitForChild(child: any, timeoutMs = 10_000): Promise<void> {
  if (child.exitCode !== null) {
    return child.exitCode === 0
      ? Promise.resolve()
      : Promise.reject(new Error(`Child failed. ${child.failureOutput}`));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Timed out waiting for child ${child.pid}`)),
      timeoutMs,
    );
    child.once("close", (code: number | null) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`Child failed. ${child.failureOutput}`));
    });
  });
}

function envForChild(root: string, id: string, staleNonce: string) {
  const home = join(root, id);
  const agentDir = join(home, "agent");
  const dataDir = join(home, "data");
  const stateDir = join(home, "state");
  const jobDir = join(home, "jobs");
  for (const path of [agentDir, dataDir, stateDir, jobDir])
    mkdirSync(path, { recursive: true, mode: 0o700 });
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    PI_OWNER_LOCK_CHILD: "1",
    PI_CODING_AGENT_DIR: agentDir,
    XDG_DATA_HOME: dataDir,
    XDG_STATE_HOME: stateDir,
    PI_BACKGROUND_JOB_STORE_ROOT: jobDir,
    PI_OWNER_LOCK_ROOT: root,
    PI_OWNER_LOCK_OWNER: "two-process-stale-owner",
    PI_OWNER_LOCK_BARRIER: join(root, "barrier"),
    PI_OWNER_LOCK_RESULT: join(root, `${id}.json`),
    PI_OWNER_LOCK_STALE_NONCE: staleNonce,
  };
}

async function runLeaseChild(manager: any) {
  const owner = process.env.PI_OWNER_LOCK_OWNER!;
  const barrier = process.env.PI_OWNER_LOCK_BARRIER!;
  const resultPath = process.env.PI_OWNER_LOCK_RESULT!;
  const staleNonce = process.env.PI_OWNER_LOCK_STALE_NONCE!;
  const snapshot = manager.ownerLockSnapshot(lockPath(manager, owner));
  if (snapshot.record.nonce !== staleNonce) throw new Error("Stale owner changed before barrier");
  const observeOwner = manager.ownerProcessLiveness.bind(manager);
  manager.ownerProcessLiveness = (record: any) => {
    const live = observeOwner(record);
    if (live !== "dead" || record.nonce !== staleNonce) return live;
    writeFileSync(`${resultPath}.ready`, "ready", { mode: 0o600 });
    while (!existsSync(join(barrier, "release-snapshot")))
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    return live;
  };
  const lease = manager.tryOwnerLease(owner);
  let staleReleaseRejected = false;
  try {
    manager.releaseOwnerLease({
      owner,
      lock: lockPath(manager, owner),
      ownerFile: snapshot.name,
      contents: snapshot.contents,
    });
  } catch {
    staleReleaseRejected = true;
  }
  // Existence is the parent's readiness signal. Publish the entire JSON result
  // atomically so it cannot observe the empty file between open and write.
  atomicPrivateJson(resultPath, {
    acquired: Boolean(lease),
    ownerFile: lease?.ownerFile,
    staleReleaseRejected,
  });
  while (!existsSync(join(barrier, "release-hold")))
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  if (lease) manager.releaseOwnerLease(lease);
  writeFileSync(`${resultPath}.done`, "done", { mode: 0o600 });
}

if (activationChildMode) {
  (async () => {
    const manager: any = new TuiNativeManager(
      process.env.PI_OWNER_LOCK_ROOT!,
      () => "native",
      () => false,
      8,
    );
    const tryOwnerLease = manager.tryOwnerLease.bind(manager);
    let failedOnce = false;
    manager.tryOwnerLease = (owner: string, purpose: string) => {
      const lease = tryOwnerLease(owner, purpose);
      if (!lease && !failedOnce) {
        failedOnce = true;
        writeFileSync(`${process.env.PI_OWNER_LOCK_RESULT!}.attempting`, "attempting", {
          mode: 0o600,
        });
      }
      return lease;
    };
    const localReconciliationLease = manager.localReconciliationLease.bind(manager);
    let retrying = false;
    manager.localReconciliationLease = (owner: string) => {
      const available = localReconciliationLease(owner);
      if (available && !retrying) {
        retrying = true;
        writeFileSync(`${process.env.PI_OWNER_LOCK_RESULT!}.retrying`, "retrying", {
          mode: 0o600,
        });
      }
      return available;
    };
    manager.activate(process.env.PI_OWNER_LOCK_OWNER!);
    writeFileSync(process.env.PI_OWNER_LOCK_RESULT!, "activated", { mode: 0o600 });
    await manager.shutdown(false);
  })().catch((error) => {
    writeFileSync(process.env.PI_OWNER_LOCK_RESULT!, String(error), { mode: 0o600 });
    process.exitCode = 1;
  });
} else if (childMode) {
  (async () => {
    const root = process.env.PI_OWNER_LOCK_ROOT!;
    const manager: any = new TuiNativeManager(
      root,
      () => "native",
      () => false,
      8,
    );
    await runLeaseChild(manager);
  })().catch((error) => {
    atomicPrivateJson(process.env.PI_OWNER_LOCK_RESULT!, { error: String(error) });
    process.exitCode = 1;
  });
} else {
  test("linked harness and worker worktrees share the external owner lease", () => {
    const { root, manager } = fixture();
    const cwd = process.cwd();
    const repository = join(root, "repository");
    const harness = join(root, "harness");
    const worker = join(root, "worker");
    const git = (...args: string[]) => {
      const result = spawnSync("git", args, { encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
    };
    try {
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
      git("-C", repository, "worktree", "add", "--detach", harness);
      git("-C", repository, "worktree", "add", "--detach", worker);
      process.chdir(harness);
      const lease = manager.tryOwnerLease("linked-owner");
      assert.ok(lease);
      process.chdir(worker);
      const other: any = new TuiNativeManager(
        root,
        () => "native",
        () => false,
        8,
      );
      assert.equal(other.tryOwnerLease("linked-owner"), undefined);
      manager.releaseOwnerLease(lease);
      const successor = other.tryOwnerLease("linked-owner");
      assert.ok(successor);
      other.releaseOwnerLease(successor);
    } finally {
      process.chdir(cwd);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("same-process reconciliation never blocks synchronous activation", async () => {
    const { root, manager } = fixture();
    const release = manager.observerLease("same-process-reconciliation", true);
    assert.equal(typeof release, "function");
    try {
      assert.throws(() => manager.activate("same-process-reconciliation"), Error);
    } finally {
      release!();
      await manager.shutdown(false);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("activation takes a lease released before its reconciliation check", async () => {
    const { root, manager } = fixture();
    const owner = "release-race";
    const release = manager.observerLease(owner, true);
    assert.equal(typeof release, "function");
    const successor: any = new TuiNativeManager(
      root,
      () => "native",
      () => false,
      8,
    );
    successor.localReconciliationLease = () => {
      release!();
      return false;
    };
    try {
      successor.activate(owner);
      assert.equal(successor.owner, owner);
    } finally {
      await successor.shutdown(false);
      await manager.shutdown(false);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("activation waits briefly for a dead-owner reconciliation lease", async () => {
    const { root, manager } = fixture();
    const owner = "resume-during-reconciliation";
    const resultPath = join(root, "activation-result");
    const release = manager.observerLease(owner, true);
    assert.equal(typeof release, "function");
    const child = spawn(process.execPath, ["--experimental-transform-types", process.argv[1]], {
      env: {
        ...process.env,
        PI_OWNER_LOCK_ACTIVATE_CHILD: "1",
        PI_OWNER_LOCK_ROOT: root,
        PI_OWNER_LOCK_OWNER: owner,
        PI_OWNER_LOCK_RESULT: resultPath,
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let errorOutput = "";
    child.stderr.on("data", (data: Buffer) => {
      errorOutput = `${errorOutput}${data}`.slice(-8192);
    });
    const exit = new Promise<void>((resolve, reject) => {
      child.once("close", (code) =>
        code === 0 ? resolve() : reject(new Error(`Activation child failed: ${errorOutput}`)),
      );
    });
    let released = false;
    const releaseOnce = () => {
      if (released) return;
      released = true;
      release!();
    };
    try {
      await waitForFile(`${resultPath}.attempting`);
      await waitForFile(`${resultPath}.retrying`);
      const timer = setTimeout(releaseOnce, 100);
      await waitForFile(resultPath);
      clearTimeout(timer);
      await exit;
      assert.equal(readFileSync(resultPath, "utf8"), "activated");
    } finally {
      releaseOnce();
      await manager.shutdown(false);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("activation excludes a second live owner and release permits a successor", async () => {
    const { root, manager } = fixture();
    const second: any = new TuiNativeManager(
      root,
      () => "native",
      () => false,
      8,
    );
    try {
      manager.activate("same-session");
      assert.throws(() => second.activate("same-session"), Error);
      assert.equal(existsSync(lockPath(manager, "same-session")), true);
      await manager.shutdown(false);
      second.activate("same-session");
      assert.equal(existsSync(lockPath(manager, "same-session")), true);
      await second.shutdown(false);
      assert.equal(existsSync(lockPath(manager, "same-session")), false);
    } finally {
      await manager.shutdown(false);
      await second.shutdown(false);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("observer lease excludes activation until its exact lease is released", () => {
    const { root, manager } = fixture();
    const owner = "observer-session";
    try {
      const release = manager.observerLease(owner, true);
      assert.equal(typeof release, "function");
      assert.equal(manager.tryOwnerLease(owner), undefined);
      release();
      const lease = manager.tryOwnerLease(owner);
      assert.ok(lease);
      manager.releaseOwnerLease(lease);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("release refuses to remove a different owner generation", () => {
    const { root, manager } = fixture();
    const owner = "generation-session";
    try {
      const lease = manager.tryOwnerLease(owner);
      assert.ok(lease);
      const current = JSON.parse(readFileSync(join(lease.lock, lease.ownerFile), "utf8"));
      const replacement = { ...current, nonce: "f".repeat(32) };
      const ownerFile = join(lease.lock, lease.ownerFile);
      writeFileSync(ownerFile, `${JSON.stringify(replacement)}\n`, { mode: 0o600 });
      assert.throws(() => manager.releaseOwnerLease(lease));
      assert.equal(existsSync(ownerFile), true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("release preserves a successor that acquires at the owner retirement barrier", () => {
    for (const releaseSuccessor of [false, true]) {
      const { root, manager } = fixture();
      const owner = "successor-during-release";
      const other: any = new TuiNativeManager(
        root,
        () => "native",
        () => false,
        8,
      );
      const prior = manager.tryOwnerLease(owner);
      assert.ok(prior);
      const fs = createRequire(import.meta.url)("node:fs");
      const rename = fs.renameSync;
      let successor: any;
      fs.renameSync = (source: string, destination: string) => {
        rename(source, destination);
        if (source !== join(prior.lock, prior.ownerFile)) return;
        // Hold the old release after retirement and before rmdir. Publish a real successor
        // into the empty directory before allowing the old release to continue.
        assert.deepEqual(readdirSync(prior.lock), []);
        successor = other.tryOwnerLease(owner);
        assert.ok(successor);
        assert.notEqual(successor.ownerFile, prior.ownerFile);
        if (releaseSuccessor) other.releaseOwnerLease(successor);
      };
      syncBuiltinESMExports();
      try {
        assert.doesNotThrow(() => manager.releaseOwnerLease(prior));
        assert.ok(successor);
        assert.deepEqual(leftoverRetiredLocks(root), []);
        if (!releaseSuccessor) {
          assert.deepEqual(readdirSync(successor.lock), [successor.ownerFile]);
          assert.equal(
            readFileSync(join(successor.lock, successor.ownerFile), "utf8"),
            successor.contents,
          );
          assert.equal(manager.tryOwnerLease(owner), undefined);
          other.releaseOwnerLease(successor);
        }
        assert.equal(existsSync(prior.lock), false);
      } finally {
        fs.renameSync = rename;
        syncBuiltinESMExports();
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  test("acquisition retries when an owner releases after a failed publish", () => {
    const { root, manager } = fixture();
    const owner = "release-during-publish";
    const prior = manager.tryOwnerLease(owner);
    const publish = manager.publishOwnerCandidate.bind(manager);
    let collisions = 0;
    manager.publishOwnerCandidate = (candidate: string, lock: string) => {
      try {
        publish(candidate, lock);
      } catch (error) {
        assert.equal((error as NodeJS.ErrnoException).code, "ENOTEMPTY");
        collisions++;
        manager.releaseOwnerLease(prior);
        throw error;
      }
    };
    try {
      const lease = manager.tryOwnerLease(owner);
      assert.equal(collisions, 1);
      assert.ok(lease);
      assert.notEqual(lease.ownerFile, prior.ownerFile);
      manager.releaseOwnerLease(lease);
      assert.equal(existsSync(lockPath(manager, owner)), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a stale local new-format owner is recovered", () => {
    const { root, manager } = fixture();
    const owner = "stale-local-session";
    try {
      const prior = installRecord(manager, owner, staleRecord);
      const lease = manager.tryOwnerLease(owner);
      assert.ok(lease);
      assert.notEqual(lease.ownerFile, prior.ownerFile);
      assert.equal(existsSync(prior.lock), true);
      assert.equal(readFileSync(join(lease.lock, lease.ownerFile), "utf8"), lease.contents);
      manager.releaseOwnerLease(lease);
      assert.equal(existsSync(prior.lock), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("unknown, foreign, legacy, and ambiguous owner locks fail closed", () => {
    const { root, manager } = fixture();
    const owners = ["unknown-record", "foreign-record", "legacy-file", "ambiguous"];
    try {
      const unknownLock = installRecord(manager, owners[0], staleRecord);
      writeFileSync(join(unknownLock.lock, unknownLock.ownerFile), '{"unrecognized":true}\n', {
        mode: 0o600,
      });
      installRecord(manager, owners[1], (record) => ({
        ...staleRecord(record),
        hostname: "foreign-host",
      }));
      writeFileSync(lockPath(manager, owners[2]), "legacy", { mode: 0o600 });
      installRecord(manager, owners[3], staleRecord);
      writeFileSync(join(lockPath(manager, owners[3]), "extra"), "{}", {
        mode: 0o600,
      });
      for (const owner of owners) {
        assert.equal(manager.tryOwnerLease(owner), undefined, owner);
        assert.equal(existsSync(lockPath(manager, owner)), true, owner);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a legacy file lock whose owner is gone is reclaimed", () => {
    const { root, manager } = fixture();
    const owner = "legacy-dead";
    try {
      const lock = lockPath(manager, owner);
      writeLegacyLock(lock, { pid: 2147483000, token: "2147483000:1" });
      const lease = manager.tryOwnerLease(owner);
      assert.ok(lease);
      assert.equal(manager.ownerLockSnapshot(lock).record.pid, process.pid);
      assert.deepEqual(leftoverRetiredLocks(root), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a legacy file lock held by a live process is kept", () => {
    const { root, manager } = fixture();
    const owner = "legacy-live";
    try {
      const lock = lockPath(manager, owner);
      const live = { pid: process.pid, token: manager.processToken(process.pid) };
      writeLegacyLock(lock, live);
      assert.equal(manager.tryOwnerLease(owner), undefined);
      assert.deepEqual(JSON.parse(readFileSync(lock, "utf8")), live);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("activation succeeds once a dead legacy owner is reclaimed", () => {
    const { root, manager } = fixture();
    const owner = "legacy-activate";
    try {
      writeLegacyLock(lockPath(manager, owner), { pid: 2147483000, token: "2147483000:1" });
      manager.activate(owner);
      assert.equal(manager.closed, false);
    } finally {
      manager.shutdown(false);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("boot identity supports sandboxes without trusting unknown hosts", () => {
    const { root, manager } = fixture();
    const fs = createRequire(import.meta.url)("node:fs");
    const read = fs.readFileSync;
    fs.readFileSync = (path: unknown, ...args: any[]) => {
      if (path === "/etc/machine-id" || path === "/var/lib/dbus/machine-id") {
        const error: any = new Error("Machine identity unavailable in this sandbox");
        error.code = "ENOENT";
        throw error;
      }
      return read(path, ...args);
    };
    syncBuiltinESMExports();
    try {
      const owner = "boot-identity-session";
      const record = manager.ownerRecord(owner);
      assert.equal(record.machineId, `boot:${record.bootId}`);
      assert.equal(manager.ownerProcessLiveness(staleRecord(record)), "dead");
      assert.equal(
        manager.ownerProcessLiveness({ ...staleRecord(record), machineId: "" }),
        "unknown",
      );
      assert.equal(
        manager.ownerProcessLiveness({
          ...staleRecord(record),
          bootId: "other-boot",
          machineId: "boot:other-boot",
        }),
        "unknown",
      );
      const lease = manager.tryOwnerLease(owner);
      assert.ok(lease);
      manager.releaseOwnerLease(lease);
    } finally {
      fs.readFileSync = read;
      syncBuiltinESMExports();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("two processes racing for a stale owner leave exactly one intact lease", async () => {
    const { root, manager } = fixture();
    const owner = "two-process-stale-owner";
    const prior = installRecord(manager, owner, staleRecord);
    const barrier = join(root, "barrier");
    mkdirSync(barrier, { mode: 0o700 });
    const childPaths = [join(root, "first.json"), join(root, "second.json")];
    const children = childPaths.map((resultPath, index) => {
      const env = envForChild(root, `child-${index}`, prior.record.nonce);
      env.PI_OWNER_LOCK_RESULT = resultPath;
      const child: any = spawn(
        "env",
        [
          "-i",
          ...Object.entries(env).map(([key, value]) => `${key}=${value}`),
          process.execPath,
          "--experimental-transform-types",
          process.argv[1],
        ],
        { env, stdio: ["ignore", "ignore", "pipe"] },
      );
      child.failureOutput = "";
      child.stderr.on("data", (data: Buffer) => {
        child.failureOutput = `${child.failureOutput}${data}`.slice(-64 * 1024);
      });
      child.isolationEnvironment = env;
      return child;
    });
    try {
      await Promise.all(
        childPaths.map(async (path) => {
          try {
            await waitForFile(`${path}.ready`);
          } catch (error) {
            const detail = existsSync(path) ? readFileSync(path, "utf8") : "no child result";
            const diagnostics = children.map((child) => child.failureOutput).join("\n");
            throw new Error(`${String(error)}. Child result ${detail}. ${diagnostics}`);
          }
        }),
      );
      // Ready means env has exec'd Node. Both children still hold at the snapshot barrier.
      for (const child of children) {
        assert.ok(child.pid);
        const environment = readFileSync(`/proc/${child.pid}/environ`, "utf8");
        for (const key of [
          "PI_CODING_AGENT_DIR",
          "XDG_DATA_HOME",
          "XDG_STATE_HOME",
          "PI_BACKGROUND_JOB_STORE_ROOT",
        ]) {
          assert.ok(environment.split("\0").includes(`${key}=${child.isolationEnvironment[key]}`));
        }
      }
      writeFileSync(join(barrier, "release-snapshot"), "go", { mode: 0o600 });
      await Promise.all(childPaths.map((path) => waitForFile(path)));
      const results = childPaths.map((path) => JSON.parse(readFileSync(path, "utf8")));
      assert.equal(
        results.some((result) => result.error),
        false,
        JSON.stringify(results),
      );
      assert.equal(results.filter((result) => result.acquired).length, 1);
      const winner = results.find((result) => result.acquired);
      const loser = results.find((result) => !result.acquired);
      assert.equal(loser.staleReleaseRejected, true);
      const currentNames = readdirSync(lockPath(manager, owner));
      assert.deepEqual(currentNames, [winner.ownerFile]);
      const current = JSON.parse(
        readFileSync(join(lockPath(manager, owner), currentNames[0]), "utf8"),
      );
      assert.equal(current.nonce, winner.ownerFile.slice("owner-".length));
      writeFileSync(join(barrier, "release-hold"), "go", { mode: 0o600 });
      await Promise.all(childPaths.map((path) => waitForFile(`${path}.done`)));
      await Promise.all(children.map((child) => waitForChild(child)));
      assert.equal(existsSync(lockPath(manager, owner)), false);
    } finally {
      writeFileSync(join(barrier, "release-snapshot"), "go", { mode: 0o600 });
      writeFileSync(join(barrier, "release-hold"), "go", { mode: 0o600 });
      for (const child of children) child.kill("SIGTERM");
      rmSync(root, { recursive: true, force: true });
    }
  });
}
