#!/usr/bin/env node
// #265 stress test: many sessions run output, reap, expiry and session cleanup on one
// shared job store at once, while lock waiters are killed mid-wait. Each session is its
// own process, like separate Pi sessions on one host. tmux is replaced by a backend whose
// reap takes 300 ms, and one session's cleanup preserves slowly, as on a loaded host.
//
// Usage: background-job-lock-stress.mjs BUILT_BACKGROUND_JOB_DIR [seconds] [sessions]
// BUILT_BACKGROUND_JOB_DIR holds compiled store.js, manager.js and tmux.js (for example the
// out/background-job directory of the background-job check build).
// Prints a JSON summary and exits 1 when any operation hit a lock timeout or a killed
// waiter's candidate survived the next lock.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [built, secondsRaw = "40", sessionsRaw = "8", role, roleArg] = process.argv.slice(2);
if (!built) throw new Error("usage: background-job-lock-stress.mjs BUILT_DIR [seconds] [sessions]");
const modules = resolve(built);
const { JobStore } = await import(join(modules, "store.js"));
const { BackgroundJobManager } = await import(join(modules, "manager.js"));
const { processStartToken } = await import(join(modules, "tmux.js"));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function backend() {
  return {
    async launch() {
      throw new Error("not used");
    },
    async paneState() {
      return { exists: true, dead: false };
    },
    // A tmux kill-pane under load.
    async reap() {
      await sleep(300);
    },
  };
}

async function finishedJob(store, sessionId, token) {
  const id = `job-${randomBytes(12).toString("hex")}`;
  const now = new Date().toISOString();
  await store.create(
    {
      schemaVersion: 1,
      id,
      command: ":",
      cwd: tmpdir(),
      shell: "/bin/sh",
      createdAt: now,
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
    paneId: "%1",
    panePid: process.pid,
    paneStartToken: token,
    launchedAt: now,
  });
  await store.publishResult(id, {
    schemaVersion: 1,
    status: "completed",
    exitCode: 0,
    finishedAt: now,
  });
  await writeFile(store.path(id, "output.log"), "done\n", { mode: 0o600 });
  return id;
}

/** One session: output, reap and expiry of its own jobs until the deadline. */
async function sessionRole(root, index, until) {
  const store = new JobStore(root);
  await store.initialize();
  const manager = new BackgroundJobManager(store, backend());
  const token = await processStartToken(process.pid);
  const session = `session-${index}`;
  const counts = {};
  const count = (kind, error) => {
    const key = error
      ? `${kind}:${/Timed out acquiring/.test(String(error)) ? "lock-timeout" : "error"}`
      : `${kind}:ok`;
    counts[key] = (counts[key] ?? 0) + 1;
    if (error && !/Timed out acquiring/.test(String(error)))
      counts.lastError = String(error).slice(0, 300);
  };
  const attempt = async (kind, operation) => {
    try {
      await operation();
      count(kind);
    } catch (error) {
      count(kind, error);
    }
  };
  while (Date.now() < until) {
    const id = await finishedJob(store, session, token);
    await attempt("output", () => manager.output(id));
    if (Math.random() < 0.5) await attempt("reap", () => manager.reap(id));
    else {
      await store.markRetrieved(id, 1);
      await attempt("expire", () => manager.reapExpired(id, Date.now(), 1_000));
    }
    // One session in four cleans up all its jobs with a slow preservation step.
    if (index % 4 === 0 && Math.random() < 0.2) {
      await finishedJob(store, session, token);
      await attempt("session-reap", () => manager.reapSession(session, () => sleep(2_000)));
    }
  }
  process.stdout.write(`${JSON.stringify(counts)}\n`);
}

/** Waits for the retention lock; the parent kills it mid-wait. */
async function waiterRole(root) {
  const store = new JobStore(root);
  await store.initialize();
  await store.withRetentionLock(async () => {});
}

if (role === "session") {
  const [rootPath, index, until] = roleArg.split("|");
  await sessionRole(rootPath, Number(index), Number(until));
  process.exit(0);
}
if (role === "waiter") {
  await waiterRole(roleArg);
  process.exit(0);
}

function child(roleName, argument) {
  const script = new URL(import.meta.url).pathname;
  const processHandle = spawn(process.execPath, [script, built, "0", "0", roleName, argument], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  let output = "";
  processHandle.stdout.on("data", (chunk) => (output += chunk));
  const done = new Promise((finish) =>
    processHandle.once("exit", (code, signal) => finish({ code, signal, output })),
  );
  return { processHandle, done };
}

async function candidates(root) {
  return (await readdir(root)).filter((name) => name.includes("-candidate-"));
}

const seconds = Number(secondsRaw);
const sessions = Number(sessionsRaw);
const root = await mkdtemp(join(tmpdir(), "bg-lock-stress-"));
const store = new JobStore(root);
await store.initialize();
const until = Date.now() + seconds * 1000;
const workers = Array.from({ length: sessions }, (_, index) =>
  child("session", `${root}|${index}|${until}`),
);
// Every 400 ms a retention-lock waiter is killed while it waits behind a short hold.
let killed = 0;
let driverLockTimeouts = 0;
while (Date.now() < until) {
  const before = new Set(await candidates(root));
  await store
    .withRetentionLock(async () => {
      const waiter = child("waiter", root);
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        if ((await candidates(root)).some((name) => !before.has(name))) break;
        await sleep(10);
      }
      waiter.processHandle.kill("SIGKILL");
      const { signal } = await waiter.done;
      if (signal === "SIGKILL") killed++;
    })
    .catch((error) => {
      if (!/Timed out acquiring/.test(String(error))) throw error;
      driverLockTimeouts++;
    });
  await sleep(400);
}
const results = await Promise.all(workers.map((worker) => worker.done));
const totals = {};
let lastError;
for (const { output } of results) {
  const counts = JSON.parse(output.trim() || "{}");
  if (counts.lastError) lastError = counts.lastError;
  delete counts.lastError;
  for (const [key, value] of Object.entries(counts)) totals[key] = (totals[key] ?? 0) + value;
}
const leftBefore = (await candidates(root)).length;
// A fresh process takes a lock once, which sweeps abandoned candidates.
await child("waiter", root).done;
const leftAfter = await candidates(root);
const sum = (suffix) =>
  Object.entries(totals)
    .filter(([key]) => key.endsWith(suffix))
    .reduce((total, [, value]) => total + value, 0);
const lockTimeouts = sum(":lock-timeout");
const operationErrors = sum(":error");
const failedSessions = results.filter(({ code, signal }) => code !== 0 || signal).length;
const summary = {
  seconds,
  sessions,
  killedWaiters: killed,
  driverLockTimeouts,
  totals,
  lockTimeouts,
  operationErrors,
  failedSessions,
  candidatesAfterRun: leftBefore,
  candidatesAfterSweep: leftAfter.length,
  ...(lastError ? { lastError } : {}),
};
console.log(JSON.stringify(summary, null, 2));
await rm(root, { recursive: true, force: true });
process.exit(
  lockTimeouts === 0 && operationErrors === 0 && failedSessions === 0 && leftAfter.length === 0
    ? 0
    : 1,
);
