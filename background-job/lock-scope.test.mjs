// #265: reap must not hold the host-wide retention lock across one session's slow
// cleanup, and waiters killed while waiting must not leave candidate directories forever.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BackgroundJobManager } from "./manager.js";
import { JobStore } from "./store.js";
import { processStartToken } from "./tmux.js";

const storeModule = fileURLToPath(new URL("./store.js", import.meta.url));
const work = await mkdtemp(join(tmpdir(), "background-job-lock-scope-"));
const token = await processStartToken(process.pid);
let sequence = 0;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fakeBackend() {
  return {
    async launch() {
      throw new Error("not used");
    },
    async paneState() {
      return { exists: true, dead: false };
    },
    async reap() {},
  };
}

async function finishedJob(store, sessionId) {
  const id = `job-${(++sequence).toString(16).padStart(24, "0")}`;
  await store.create(
    {
      schemaVersion: 1,
      id,
      command: ":",
      cwd: work,
      shell: "/bin/sh",
      createdAt: new Date().toISOString(),
      ownerPid: process.pid,
      ownerToken: token,
      sessionId,
    },
    ":",
    Buffer.alloc(0),
  );
  await store.writeLaunch(id, {
    schemaVersion: 1,
    windowId: "@1",
    paneId: `%${sequence}`,
    panePid: process.pid,
    paneStartToken: token,
    launchedAt: new Date().toISOString(),
  });
  await store.publishResult(id, {
    schemaVersion: 1,
    status: "completed",
    exitCode: 0,
    finishedAt: new Date().toISOString(),
  });
  await writeFile(store.path(id, "output.log"), "done\n", { mode: 0o600 });
  return id;
}

async function timed(operation) {
  const started = Date.now();
  await operation();
  return Date.now() - started;
}

// Build sandboxes have no machine id, and dead owners are only provable with one.
const machineIdStub =
  `import { createRequire, syncBuiltinESMExports } from "node:module";\n` +
  `const nativeFs = createRequire(import.meta.url)("node:fs/promises");\n` +
  `const readFile = nativeFs.readFile;\n` +
  `nativeFs.readFile = async (path, ...args) =>\n` +
  `  path === "/etc/machine-id" ? "lock-scope-machine\\n" : await readFile(path, ...args);\n` +
  `syncBuiltinESMExports();\n`;

/** Runs one store lock operation in a fresh process (its own sweep schedule). */
function lockProcess(root, body, publicationDelayMs = 0) {
  const publicationDelayStub =
    `const mkdir = nativeFs.mkdir;\n` +
    `nativeFs.mkdir = async (path, ...args) => {\n` +
    `  const result = await mkdir(path, ...args);\n` +
    `  if (String(path).includes("-candidate-"))\n` +
    `    await new Promise(resolve => setTimeout(resolve, ${publicationDelayMs}));\n` +
    `  return result;\n` +
    `};\n` +
    `syncBuiltinESMExports();\n`;
  const script =
    machineIdStub +
    (publicationDelayMs ? publicationDelayStub : "") +
    `const { JobStore } = await import(${JSON.stringify(storeModule)});\n` +
    `const store = new JobStore(${JSON.stringify(root)});\n` +
    `await store.initialize();\n${body}\n`;
  return spawn(process.execPath, ["--input-type=module", "-e", script], {
    stdio: ["ignore", "inherit", "inherit"],
  });
}

function exited(child) {
  return new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
}

async function candidates(root) {
  return (await readdir(root)).filter((name) => name.includes("-candidate-"));
}

async function hasPublishedCandidate(root, pid) {
  for (const name of await candidates(root)) {
    const token = name.slice(name.lastIndexOf("-candidate-") + "-candidate-".length);
    try {
      const owner = JSON.parse(await readFile(join(root, name, `owner-${token}`), "utf8"));
      if (owner.pid === pid && owner.token === token) return true;
    } catch {
      // The directory can be visible before the owner file is written completely.
    }
  }
  return false;
}

async function liveCandidate(root, ageMs) {
  const owner = {
    hostname: hostname(),
    machineId: "lock-scope-test",
    bootId: "lock-scope-test",
    pidNamespace: "lock-scope-test",
    pid: process.pid,
    startToken: token,
    token: randomBytes(16).toString("hex"),
    createdAt: Date.now() - ageMs,
  };
  const path = join(root, `.retention-lock-candidate-${owner.token}`);
  await mkdir(path, { mode: 0o700 });
  await writeFile(join(path, `owner-${owner.token}`), `${JSON.stringify(owner)}\n`);
  const when = new Date(owner.createdAt);
  await utimes(path, when, when);
  return path;
}

try {
  {
    // One session's slow preservation must not stop another session's reaps.
    const root = join(work, "scope");
    const store = new JobStore(root);
    await store.initialize();
    const manager = new BackgroundJobManager(store, fakeBackend());
    await finishedJob(store, "slow-session");
    const other = await finishedJob(store, "other-session");
    const expiring = await finishedJob(store, "other-session");
    await store.markRetrieved(expiring, 1);
    let preserving;
    const preserved = new Promise((resolve) => {
      preserving = resolve;
    });
    const slow = manager.reapSession("slow-session", async () => {
      preserving();
      await sleep(7_000);
    });
    await preserved;
    const reapMs = await timed(() => manager.reap(other));
    assert.ok(reapMs < 3_000, `reap waited ${reapMs} ms behind another session's cleanup`);
    assert.equal(await store.exists(store.jobDir(other)), false);
    const expiryMs = await timed(() => manager.reapExpired(expiring, Date.now(), 1_000));
    assert.ok(expiryMs < 3_000, `expiry waited ${expiryMs} ms behind another session's cleanup`);
    assert.equal(await store.exists(store.jobDir(expiring)), false);
    await slow;
    assert.deepEqual(await store.listIds(), []);
    console.log("PASS reap and expiry do not wait behind another session's slow cleanup");
  }
  for (const publicationDelayMs of [0, 500]) {
    // A waiter killed while waiting leaves a candidate; the next locker removes it.
    // Delay owner publication to exercise directory visibility before the owner exists.
    const root = join(work, `candidates-${publicationDelayMs}`);
    const store = new JobStore(root);
    await store.initialize();
    let waiter;
    await store.withRetentionLock(async () => {
      waiter = lockProcess(
        root,
        "await store.withRetentionLock(async () => {});",
        publicationDelayMs,
      );
      const deadline = Date.now() + 10_000;
      while (!(await hasPublishedCandidate(root, waiter.pid))) {
        assert.ok(Date.now() < deadline, "the waiter never published a candidate");
        await sleep(20);
      }
      waiter.kill("SIGKILL");
      await exited(waiter);
    });
    assert.equal((await candidates(root)).length, 1, "the killed waiter left its candidate");
    const stale = await liveCandidate(root, 20 * 60_000);
    const fresh = await liveCandidate(root, 0);
    const sweeper = lockProcess(root, "await store.withRetentionLock(async () => {});");
    assert.deepEqual(await exited(sweeper), { code: 0, signal: null });
    assert.deepEqual(
      await candidates(root),
      [fresh.slice(root.length + 1)],
      "dead and stale candidates must go; a live waiter's must stay",
    );
    assert.ok(!(await candidates(root)).includes(stale.slice(root.length + 1)));
    console.log("PASS abandoned lock candidates are swept");
  }
  console.log("background-job lock scope tests passed");
} finally {
  await rm(work, { recursive: true, force: true });
}
