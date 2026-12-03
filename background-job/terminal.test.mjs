// #254: a background job gets its tmux pane as controlling terminal, so /dev/tty opens
// and prompts like sudo's can ask for input. Signals, exit codes and capture still work.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import backgroundJob from "./index.js";
import { BackgroundJobManager, resolveExecutable } from "./manager.js";
import { JobStore } from "./store.js";
import { TmuxBackend } from "./tmux.js";

const tmux = process.env.TEST_TMUX;
const runner = process.env.TEST_RUNNER;
assert.ok(tmux, "TEST_TMUX must point at the tmux executable");
assert.ok(runner, "TEST_RUNNER must point at the background-job runner");
process.env.PI_BACKGROUND_JOB_PYTHON =
  process.env.TEST_PYTHON ?? (await resolveExecutable("python3"));
const session = "terminal-session";
const work = await mkdtemp(join(tmpdir(), "background-job-terminal-"));
const agentDir = join(work, "agent");
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.XDG_RUNTIME_DIR;
const root = join(agentDir, "state", "background-jobs-v1");
const runtimeRoot = join(
  "/tmp",
  `pi-bg-${process.getuid?.() ?? process.pid}-${createHash("sha256")
    .update(root)
    .digest("hex")
    .slice(0, 16)}`,
);
const socket = join(work, "caller.sock");
const tmuxCall = (...args) => execFileSync(tmux, ["-S", socket, ...args], { encoding: "utf8" });
tmuxCall("new-session", "-d", "-x", "240", "-y", "200", "-s", "caller", "sleep 300");
const callerPane = tmuxCall("display-message", "-p", "#{pane_id}").trim();
process.env.TMUX = `${socket},0,0`;
process.env.TMUX_PANE = callerPane;

const originalSetInterval = globalThis.setInterval;
globalThis.setInterval = (callback, ms, ...args) =>
  ms === 2000 ? { unref() {} } : originalSetInterval(callback, ms, ...args);
const handlers = new Map();
let tool;
const ctx = {
  cwd: process.cwd(),
  hasUI: false,
  isIdle: () => true,
  hasPendingMessages: () => false,
  sessionManager: { getSessionId: () => session, getBranch: () => [] },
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
const call = (params) => tool.execute("terminal-test", params, undefined, undefined, ctx);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function start(command) {
  const response = await call({ action: "start", command });
  return response.details.job_id;
}

async function finished(id, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const status = await call({ action: "status", job_id: id });
    if (!["running", "starting"].includes(status.details.status)) return status;
    if (Date.now() >= deadline) assert.fail(`job ${id} did not finish`);
    await sleep(100);
  }
}

async function outputOf(id) {
  return (await call({ action: "output", job_id: id })).content[0].text;
}

async function waitForOutput(id, text, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (hasLine(await outputOf(id), text)) return;
    await sleep(100);
  }
  assert.fail(`job ${id} never printed ${text}`);
}

// The output response also previews the command, so markers must be whole lines.
function hasLine(text, line) {
  return text.split("\n").includes(line);
}

function groupAlive(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

const probe = [
  "tty",
  "if { : </dev/tty; } 2>/dev/null; then echo TTY-OPEN; else echo TTY-CLOSED; fi",
  "set -- $(ps -o pgid=,tpgid= -p $$)",
  'if [ "$1" = "$2" ]; then echo FOREGROUND; else echo BACKGROUND; fi',
  "echo to-stderr >&2",
  "exit 7",
].join("; ");

try {
  for (const handler of handlers.get("session_start") ?? []) await handler({}, ctx);

  // The job's terminal is its own pane, /dev/tty opens, and the job is in the foreground.
  const id = await start(probe);
  const status = await finished(id);
  assert.equal(status.details.status, "failed");
  assert.equal(status.details.exit_code, 7, "the job's exit code must be kept");
  const paneTty = tmuxCall("display-message", "-p", "-t", status.details.pane_id, "#{pane_tty}");
  const text = await outputOf(id);
  assert.ok(hasLine(text, "TTY-OPEN"), `/dev/tty must open in the job:\n${text}`);
  assert.ok(hasLine(text, paneTty.trim()), `tty must report the job's pane ${paneTty}:\n${text}`);
  assert.ok(hasLine(text, "FOREGROUND"), "the job must own the terminal's foreground");
  assert.ok(hasLine(text, "to-stderr"), "stderr must still be captured");
  assert.doesNotMatch(status.content[0].text, /No controlling terminal/);
  console.log("PASS job gets its pane as controlling terminal");

  // SIGINT still reaches the job's process group.
  const interrupted = await start("trap 'echo GOT-INT; exit 3' INT; echo ready; sleep 30 & wait");
  await waitForOutput(interrupted, "ready");
  await call({ action: "signal", job_id: interrupted, signal: "SIGINT" });
  const afterInt = await finished(interrupted);
  assert.equal(afterInt.details.exit_code, 3);
  assert.ok(hasLine(await outputOf(interrupted), "GOT-INT"));
  console.log("PASS SIGINT reaches the job");

  // Cancel stops the whole process group, a background child included.
  const cancelled = await start("echo ready; sleep 60 & sleep 60");
  await waitForOutput(cancelled, "ready");
  const store = new JobStore(root, runtimeRoot);
  const { pid } = JSON.parse(await readFile(store.path(cancelled, "process.json"), "utf8"));
  assert.ok(groupAlive(pid), "the job's process group must be running");
  const stopped = await call({ action: "cancel", job_id: cancelled });
  assert.equal(stopped.details.status, "cancelled");
  const deadline = Date.now() + 5_000;
  while (groupAlive(pid) && Date.now() < deadline) await sleep(50);
  assert.equal(groupAlive(pid), false, "cancel must stop every process in the job's group");
  console.log("PASS cancel stops the job's process group");

  // Without the helper the job runs as before, and status says why it cannot prompt.
  const manager = new BackgroundJobManager(
    store,
    new TmuxBackend(store, tmux, process.execPath, runner),
  );
  const plain = await manager.start({ command: probe, cwd: process.cwd(), sessionId: session });
  const plainStatus = await finished(plain.metadata.id);
  assert.equal(plainStatus.details.exit_code, 7);
  assert.ok(hasLine(await outputOf(plain.metadata.id), "TTY-CLOSED"));
  assert.match(plainStatus.content[0].text, /No controlling terminal: .*python3 helper/);
  console.log("PASS fallback without the helper is recorded in status");
  console.log("background-job controlling terminal tests passed");
} finally {
  for (const handler of handlers.get("session_shutdown") ?? []) {
    try {
      await handler({ reason: "quit" }, ctx);
    } catch {}
  }
  try {
    tmuxCall("kill-server");
  } catch {}
  try {
    execFileSync(tmux, ["-S", join(runtimeRoot, "tmux.sock"), "kill-server"], { stdio: "ignore" });
  } catch {}
  globalThis.setInterval = originalSetInterval;
  await rm(work, { recursive: true, force: true });
  await rm(runtimeRoot, { recursive: true, force: true });
}
