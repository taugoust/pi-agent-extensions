// #409: a worker whose watches all ended can be reaped at once. Its own watch runner idles
// for 15 seconds after the last watch and must not block the reap meanwhile.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import backgroundJob from "./index.js";
import { JobStore } from "./store.js";
import { WatchManager } from "./watch.js";
import { LOCAL_JOB_CONTROLLER_KEY } from "../shared/background-job.js";

const tmux = process.env.TEST_TMUX;
assert.ok(tmux, "TEST_TMUX is required");
const worker = "reap-watch-worker";
const work = await mkdtemp(join(tmpdir(), "background-job-reap-watch-"));
const agentDir = join(work, "agent");
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.XDG_RUNTIME_DIR;
const root = join(agentDir, "state", "background-jobs-v1");
const store = new JobStore(root);

const callerSocket = join(work, "caller.sock");
execFileSync(tmux, ["-S", callerSocket, "-f", "/dev/null", "new-session", "-d", "sleep 300"]);
process.env.TMUX = `${callerSocket},0,0`;
process.env.TMUX_PANE = execFileSync(
  tmux,
  ["-S", callerSocket, "display-message", "-p", "#{pane_id}"],
  { encoding: "utf8" },
).trim();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, message, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    assert.ok(Date.now() < deadline, message);
    await sleep(50);
  }
}

const originalSetInterval = globalThis.setInterval;
globalThis.setInterval = (callback, ms, ...args) =>
  ms === 2000 ? { unref() {} } : originalSetInterval(callback, ms, ...args);
let tool;
const handlers = new Map();
const ctx = {
  cwd: work,
  hasUI: false,
  isIdle: () => true,
  hasPendingMessages: () => false,
  sessionManager: { getSessionId: () => worker, getBranch: () => [] },
};
backgroundJob({
  registerTool(value) {
    tool = value;
  },
  registerCommand() {},
  on(name, handler) {
    handlers.set(name, [...(handlers.get(name) ?? []), handler]);
  },
  appendEntry() {},
  sendMessage() {},
});
let callNumber = 0;
const call = (params) =>
  tool.execute(`reap-watch-call-${++callNumber}`, params, undefined, undefined, ctx);

/** The worker's watch runner service job, from the id its watch directory records. */
async function runnerId() {
  const watches = new WatchManager({ store }, worker);
  return (await readFile(join(watches.root, "service"), "utf8")).trim();
}

try {
  for (const handler of handlers.get("session_start") ?? []) await handler({}, ctx);
  const started = await call({ action: "start", command: "echo line-1" });
  const job = started.details.job_id;
  await waitFor(async () => Boolean(await store.readResult(job)), "the job did not finish");
  const watched = await call({
    action: "watch",
    job_id: job,
    from: "start",
    patterns: [{ name: "line", match: "line-" }],
    poll_ms: 250,
  });
  const watchId = watched.details.watch_id;
  const watches = new WatchManager({ store }, worker);
  await waitFor(async () => {
    const all = await watches.list(undefined, true);
    return all.some((watch) => watch.watch_id === watchId && watch.status !== "running");
  }, "the watch did not end with its job");
  const runner = await runnerId();
  assert.equal(await store.readResult(runner), undefined, "the watch runner exited too early");

  // The runner still idles. The reap must not wait for it to exit.
  const controller = globalThis[LOCAL_JOB_CONTROLLER_KEY];
  assert.equal(controller?.sessionId, worker);
  const preparing = Date.now();
  const release = await controller.prepareReap(async () => {});
  release();
  const took = Date.now() - preparing;
  assert.ok(took < 10_000, `the reap waited ${took} ms for the idle watch runner`);
  await assert.rejects(store.readMetadata(runner), { code: "ENOENT" });
  await assert.rejects(store.readMetadata(job), { code: "ENOENT" });
  console.log(`PASS worker with ended watches reaped in ${took} ms`);
  console.log("background-job reap-vs-idle-watch-runner tests passed");
} finally {
  for (const handler of handlers.get("session_shutdown") ?? []) {
    try {
      await handler({ reason: "quit" }, ctx);
    } catch {}
  }
  globalThis.setInterval = originalSetInterval;
  try {
    execFileSync(tmux, ["-S", callerSocket, "kill-server"], { stdio: "ignore" });
  } catch {}
  await rm(work, { recursive: true, force: true, maxRetries: 50, retryDelay: 200 });
}
