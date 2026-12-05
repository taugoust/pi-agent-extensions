// A launch that fails after its runner exited closes the runner's dead pane (#404).
// tmux 3.8 reports an empty pane_pid for a dead pane, so the cleanup must not need it.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { JobStore } from "./store.js";
import { TmuxBackend } from "./tmux.js";

const exec = promisify(execFile);
const tmux = process.env.TEST_TMUX;
if (!tmux) throw new Error("TEST_TMUX is required");
const root = await fs.mkdtemp(path.join(os.tmpdir(), "failed-launch-"));
const socket = path.join(root, "caller.sock");
const call = async (...args) =>
  (await exec(tmux, ["-S", socket, ...args], { timeout: 5000 })).stdout.trim();

// The runner publishes its identity only after it has exited. The pane is dead by then, so
// the launch fails its identity check and has to clean up a dead pane.
const runner = path.join(root, "exiting-runner.mjs");
await fs.writeFile(
  runner,
  `import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const jobDir = process.argv[2];
await new Promise((resolve) => setTimeout(resolve, 300));
const stat = readFileSync("/proc/" + process.pid + "/stat", "utf8");
const start = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\\s+/)[19];
const identity = {
  schemaVersion: 1,
  pid: process.pid,
  startToken: "linux-proc:" + start,
  startedAt: new Date().toISOString(),
};
const temporary = join(jobDir, "runner-ready.tmp");
writeFileSync(temporary, JSON.stringify(identity));
const publish = 'sleep 0.5; mv "$0" "$1"';
spawn("/bin/sh", ["-c", publish, temporary, join(jobDir, "runner-ready")], {
  detached: true,
  stdio: "ignore",
}).unref();
process.exit(0);
`,
);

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
  process.env.TMUX = `${socket},1,0`;
  process.env.TMUX_PANE = pane;
  const store = new JobStore(path.join(root, "state"), path.join(root, "runtime"));
  await store.initialize();
  const id = "job-000000000000000000000404";
  const jobDir = store.jobDir(id);
  await fs.mkdir(jobDir, { recursive: true });
  const backend = new TmuxBackend(store, tmux, process.execPath, runner);
  await assert.rejects(backend.launch(id, root, jobDir, "/bin/sh"));

  const panes = await call("list-panes", "-a", "-F", "#{pane_id}|#{@pi_background_job_id}");
  const left = panes.split("\n").filter((line) => line.endsWith(`|${id}`));
  assert.deepEqual(left, [], "the failed launch left its dead pane behind");
  console.log("failed-launch: ok");
} finally {
  await exec(tmux, ["-S", socket, "kill-server"]).catch(() => undefined);
  await fs.rm(root, { recursive: true, force: true });
}
