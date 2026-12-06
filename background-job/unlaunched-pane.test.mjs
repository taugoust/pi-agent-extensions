// A job's pane is closed however far its launch got (#394), on a real tmux server.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { BackgroundJobManager } from "./manager.js";
import { JobStore } from "./store.js";
import { TmuxBackend } from "./tmux.js";

const exec = promisify(execFile);
const tmux = process.env.TEST_TMUX;
const runner = process.env.TEST_RUNNER;
if (!tmux || !runner) throw new Error("TEST_TMUX and TEST_RUNNER are required");
const root = await fs.mkdtemp(path.join(os.tmpdir(), "unlaunched-pane-"));
const socket = path.join(root, "caller.sock");
const state = path.join(root, "state");
const runtime = path.join(root, "runtime");
const call = async (...args) =>
  (await exec(tmux, ["-S", socket, ...args], { timeout: 5000 })).stdout.trim();
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function panesOf(id) {
  const panes = await call("list-panes", "-a", "-F", "#{pane_id}|#{@pi_background_job_id}");
  return panes.split("\n").filter((line) => line.endsWith(`|${id}`));
}

async function waitForResult(manager, id) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if ((await manager.get(id)).result) return;
    await sleep(50);
  }
  throw new Error(`job ${id} never got a result`);
}

try {
  const pane = await call(
    "-f",
    "/dev/null",
    "new-session",
    "-d",
    "-P",
    "-F",
    "#{pane_id}",
    "-s",
    "caller",
    "sleep 600",
  );
  await call("resize-window", "-t", "caller", "-x", "200", "-y", "60");
  process.env.TMUX = `${socket},1,0`;
  process.env.TMUX_PANE = pane;
  const store = new JobStore(state, runtime);
  const manager = new BackgroundJobManager(
    store,
    new TmuxBackend(store, tmux, process.execPath, runner),
  );

  // The starter dies between backend.launch and launch.json. It saves its launch beside the
  // store first, so a test can still land launch.json late.
  const sibling = (name) => JSON.stringify(new URL(name, import.meta.url).href);
  const starter = `
import { writeFileSync } from "node:fs";
import { BackgroundJobManager } from ${sibling("./manager.js")};
import { JobStore } from ${sibling("./store.js")};
import { TmuxBackend } from ${sibling("./tmux.js")};
class CrashingBackend extends TmuxBackend {
  async launch(id, ...args) {
    const launch = await super.launch(id, ...args);
    writeFileSync(${JSON.stringify(root)} + "/" + id + ".launch", JSON.stringify(launch));
    process.kill(process.pid, "SIGKILL");
  }
}
const store = new JobStore(${JSON.stringify(state)}, ${JSON.stringify(runtime)});
const backend = new CrashingBackend(store, ${JSON.stringify(tmux)}, process.execPath, \
${JSON.stringify(runner)});
const manager = new BackgroundJobManager(store, backend);
await manager.start({ command: "true", cwd: ${JSON.stringify(root)} });
`;
  async function crashedStart() {
    const before = new Set(await store.listIds());
    const child = spawn(process.execPath, ["--input-type=module", "-e", starter], {
      stdio: "inherit",
    });
    const exit = await new Promise((resolve) =>
      child.once("exit", (code, signal) => resolve(signal)),
    );
    assert.equal(exit, "SIGKILL", "the starter did not crash after its launch");
    const id = (await store.listIds()).find((candidate) => !before.has(candidate));
    assert.ok(id, "the crashed start left no job");
    assert.equal(await store.readLaunch(id), undefined);
    assert.equal((await panesOf(id)).length, 1, "the crashed launch made no pane");
    // The runner gives up at its gate once its starter is gone and publishes a result.
    await waitForResult(manager, id);
    return id;
  }

  // The reap still closes the pane of the crashed launch.
  const crashed = await crashedStart();
  await manager.reap(crashed);
  assert.deepEqual(await panesOf(crashed), [], "reap left the crashed launch's pane");

  // launch.json lands after the reap checked the job and closed its pane. The reap checks the
  // job again and removes it.
  const late = await crashedStart();
  const remove = store.remove.bind(store);
  store.remove = async (id, verification) => {
    store.remove = remove;
    const launch = JSON.parse(await fs.readFile(path.join(root, `${id}.launch`), "utf8"));
    await store.writeLaunch(id, launch);
    return await remove(id, verification);
  };
  await manager.reap(late);
  assert.equal(await store.exists(store.jobDir(late)), false, "the late launch kept the job");
  assert.deepEqual(await panesOf(late), [], "reap left the late launch's pane");

  // The job is reaped while its launch runs, so launch.json can't be written. The start
  // closes the pane it launched.
  let reaped;
  class ReapedBackend extends TmuxBackend {
    async launch(id, ...args) {
      const launch = await super.launch(id, ...args);
      reaped = id;
      await store.remove(id);
      return launch;
    }
  }
  const racing = new BackgroundJobManager(
    store,
    new ReapedBackend(store, tmux, process.execPath, runner),
  );
  await assert.rejects(racing.start({ command: "true", cwd: root }));
  assert.ok(reaped, "the launch did not run");
  assert.deepEqual(await panesOf(reaped), [], "start left the pane of its reaped job");
  console.log("unlaunched-pane: ok");
} finally {
  await exec(tmux, ["-S", socket, "kill-server"]).catch(() => undefined);
  await fs.rm(root, { recursive: true, force: true });
}
