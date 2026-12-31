import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, readFile, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BackgroundJobManager } from "./manager.js";
import { JobStore } from "./store.js";
import { SystemdBackend } from "./systemd.js";

// The fixture runs private Herdr, fake-systemd and hc, with hc on its own XDG_RUNTIME_DIR.
const env = process.env;
env.HERDR_ENV = "1";
const run = (file, ...args) => execFileSync(file, args, { encoding: "utf8" }).trim();
const hc = (...args) => JSON.parse(run("hc", ...args, "--json"));
const herdr = (...args) => JSON.parse(run(env.HERDR_BIN, ...args)).result;
const panes = () => herdr("api", "snapshot").snapshot.panes;
const root = await mkdtemp(join(tmpdir(), "herdr-job-"));
const store = new JobStore(join(root, "state"), join(root, "runtime"));
await store.initialize();
const runner = fileURLToPath(new URL("./runner.mjs", import.meta.url));
const backend = new SystemdBackend(store, "tmux", process.execPath, runner);
const jobs = new BackgroundJobManager(store, backend);

test("closing the Herdr viewer leaves the job and its follower running", async () => {
  const before = panes().map((pane) => pane.pane_id);
  const caller = herdr("pane", "get", env.HERDR_PANE_ID).pane;
  const placement = {
    backend: "hc",
    socketPath: await realpath(env.HC_SOCKET),
    paneId: "worker-address",
    ownershipNonce: "f".repeat(64),
    windowId: caller.tab_id,
    herdr: {
      socketPath: await realpath(env.HERDR_SOCKET_PATH),
      workspaceId: caller.workspace_id,
      paneId: caller.pane_id,
    },
  };
  const socket = env.HC_SOCKET;
  env.HC_SOCKET = join(root, "wrong-main-socket");
  let job;
  try {
    job = await jobs.start({
      command: "while :; do echo tick; sleep 0.1; done",
      cwd: root,
      placement,
    });
  } finally {
    env.HC_SOCKET = socket;
  }
  const [viewer, ...extra] = panes().filter((pane) => !before.includes(pane.pane_id));
  assert.deepEqual(extra, []);
  assert.equal(viewer.tab_id, herdr("pane", "get", env.HERDR_PANE_ID).pane.tab_id);
  const [follower, ...others] = hc("ls", "--label", `pi.job=${job.metadata.id}`).terminals;
  assert.deepEqual(others, []);
  assert.deepEqual((await store.readLaunch(job.metadata.id)).presentation, {
    backend: "hc",
    socketPath: await realpath(env.HC_SOCKET),
    address: follower.address,
    herdr: {
      backend: "herdr",
      socketPath: await realpath(env.HERDR_SOCKET_PATH),
      socketInode: (await stat(env.HERDR_SOCKET_PATH, { bigint: true })).ino.toString(),
      workspaceId: viewer.workspace_id,
      tabId: viewer.tab_id,
      paneId: viewer.pane_id,
    },
  });
  const environ = await readFile(`/proc/${hc("get", follower.address).pid}/environ`, "utf8");
  assert.ok(environ.split("\0").includes(`XDG_RUNTIME_DIR=${env.XDG_RUNTIME_DIR}`));
  herdr("pane", "wait-output", viewer.pane_id, "--match", "tick");
  herdr("pane", "close", viewer.pane_id);
  assert.ok(!panes().some((pane) => pane.pane_id === viewer.pane_id));
  assert.equal((await jobs.get(job.metadata.id)).status, "running");
  assert.equal(hc("wait", follower.address, "--output", "tick").reason, "output");
  await jobs.cancel(job.metadata.id);
  assert.equal(hc("wait", follower.address).reason, "exit");
  await jobs.reap(job.metadata.id);
});

test("unreachable hc refuses the job before its unit starts", async () => {
  const units = await readdir(env.TEST_SYSTEMD_STATE);
  const terminals = hc("ls").terminals;
  const socket = env.HC_SOCKET;
  env.HC_SOCKET = join(root, "missing.sock");
  await assert.rejects(jobs.start({ command: "true", cwd: root }), /HC_SOCKET/);
  env.HC_SOCKET = socket;
  assert.deepEqual(await readdir(env.TEST_SYSTEMD_STATE), units);
  assert.deepEqual(hc("ls").terminals, terminals);
});
