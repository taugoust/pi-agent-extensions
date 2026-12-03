// #253: a worker's own poll must not hold up its reap while it probes other sessions'
// jobs. Here every probe of the parent's jobs hangs on an unresponsive tmux server.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import backgroundJob from "./index.js";
import { JobStore } from "./store.js";
import { processStartToken } from "./tmux.js";
import { LOCAL_JOB_CONTROLLER_KEY } from "../shared/background-job.js";

const worker = "worker-session";
const parent = "parent-session";
const work = await mkdtemp(join(tmpdir(), "background-job-reap-poll-"));
const agentDir = join(work, "agent");
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.XDG_RUNTIME_DIR;
const root = join(agentDir, "state", "background-jobs-v1");

// Accepts tmux clients and never answers, like a wedged server: each probe waits
// for the client timeout.
const hungSocket = join(work, "hung.sock");
let probes = 0;
const clients = new Set();
const hung = createServer((client) => {
  probes++;
  clients.add(client);
  client.on("error", () => {});
  client.on("close", () => clients.delete(client));
});
await new Promise((resolve) => hung.listen(hungSocket, resolve));

const store = new JobStore(root);
await store.initialize();
const token = await processStartToken(process.pid);
async function parentJob(index) {
  const id = `job-${randomBytes(12).toString("hex")}`;
  await store.create(
    {
      schemaVersion: 1,
      id,
      command: `parent job ${index}`,
      cwd: work,
      shell: "/bin/sh",
      createdAt: new Date().toISOString(),
      ownerPid: process.pid,
      ownerToken: token,
      sessionId: parent,
    },
    ":",
    Buffer.alloc(0),
  );
  await store.writeLaunch(id, {
    schemaVersion: 1,
    socketPath: hungSocket,
    sessionId: "$1",
    serverPid: process.pid,
    serverStartToken: token,
    ownershipToken: randomBytes(16).toString("hex"),
    windowId: "@1",
    paneId: `%${index + 1}`,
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
  // Output read long ago: due for expiry, which reaps its pane on the hung server.
  await store.markRetrieved(id, 1);
}
for (let index = 0; index < 6; index++) await parentJob(index);

const originalSetInterval = globalThis.setInterval;
globalThis.setInterval = (callback, ms, ...args) =>
  ms === 2000 ? { unref() {} } : originalSetInterval(callback, ms, ...args);
const handlers = new Map();
const ctx = {
  cwd: work,
  hasUI: false,
  isIdle: () => true,
  hasPendingMessages: () => false,
  sessionManager: { getSessionId: () => worker, getBranch: () => [] },
};
backgroundJob({
  registerTool() {},
  registerCommand() {},
  on(name, handler) {
    handlers.set(name, [...(handlers.get(name) ?? []), handler]);
  },
  appendEntry() {},
  sendMessage() {},
});

function within(promise, ms) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`did not settle within ${ms} ms`)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

let shutDown = false;
try {
  // session_start runs the first poll right away.
  for (const handler of handlers.get("session_start") ?? []) await handler({}, ctx);
  const busySince = Date.now();
  while (probes === 0) {
    assert.ok(Date.now() - busySince < 10_000, "the poll never probed the parent's jobs");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const controller = globalThis[LOCAL_JOB_CONTROLLER_KEY];
  assert.equal(controller?.sessionId, worker);
  const started = Date.now();
  const release = await within(
    controller.prepareReap(async () => {}),
    10_000,
  );
  release();
  console.log(`PASS worker reap prepared in ${Date.now() - started} ms while its poll was busy`);
  // After reap the worker shuts down; the other sessions' probes must not keep it alive.
  const stopping = Date.now();
  await within(
    (async () => {
      for (const handler of handlers.get("session_shutdown") ?? [])
        await handler({ reason: "quit" }, ctx);
    })(),
    8_000,
  );
  shutDown = true;
  console.log(`PASS worker session shut down in ${Date.now() - stopping} ms`);
  console.log("background-job reap-vs-poll tests passed");
} finally {
  for (const client of clients) client.destroy();
  hung.close();
  for (const handler of shutDown ? [] : (handlers.get("session_shutdown") ?? [])) {
    try {
      await handler({ reason: "quit" }, ctx);
    } catch {}
  }
  globalThis.setInterval = originalSetInterval;
  // Shutdown waits only briefly for the stopped expiry; let its last probe end first.
  await rm(work, { recursive: true, force: true, maxRetries: 50, retryDelay: 200 });
}
