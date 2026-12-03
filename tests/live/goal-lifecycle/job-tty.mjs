#!/usr/bin/env node
// #254: background jobs get their tmux pane as controlling terminal, so /dev/tty opens
// and the job owns the terminal's foreground (what sudo needs to prompt). A job started by
// the scripted parent and one started by a haiku worker are both checked from their files.
// Cancel must still stop the job's whole process group.
// Usage: job-tty.mjs SOURCE_CHECKOUT LABEL  (E2E_CONTINUE=1 keeps going after failed checks)
// Stops at the first failed check and keeps all state.
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const here = new URL(".", import.meta.url).pathname;
const [source, label] = process.argv.slice(2);
if (!source || !label) throw new Error("usage: job-tty.mjs SOURCE LABEL");
const evidence = join(process.env.E2E_EVIDENCE_DIR ?? join(tmpdir(), "pae-goal-lifecycle"), label);
mkdirSync(evidence, { recursive: true });
const logFile = join(evidence, "job-tty.log");
const log = (line) => {
  const text = `${new Date().toISOString().slice(11, 19)} ${line}`;
  console.log(text);
  appendFileSync(logFile, text + "\n");
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const root = execFileSync("bash", [join(here, "setup.sh"), source], { encoding: "utf8" }).trim();
writeFileSync(join(evidence, "root"), root + "\n");
log(`root ${root} source ${source}`);

function ctl(...args) {
  const result = spawnSync("node", [join(here, "ctl.mjs"), root, ...args], { encoding: "utf8" });
  return { status: result.status, out: (result.stdout ?? "") + (result.stderr ?? "") };
}
async function call(tool, args, timeout = 240) {
  const { status, out } = ctl("call", tool, JSON.stringify(args), String(timeout));
  const [head, ...rest] = out.split("\n");
  const body = rest.join("\n");
  log(`${head}  ${JSON.stringify(args).slice(0, 140)}`);
  if (status !== 0) log(`  ${body.slice(0, 1500).replace(/\n/g, "\n  ")}`);
  return { ok: status === 0, head, body };
}
function json(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
function fail(message) {
  log(`FAIL ${message}`);
  log("Kept state for inspection. Stop it with: node ctl.mjs ROOT stop");
  process.exit(1);
}
// E2E_CONTINUE=1 records failed checks and goes on, to show every symptom (as on main).
let failures = 0;
function check(condition, message) {
  if (!condition && process.env.E2E_CONTINUE === "1") {
    failures++;
    log(`FAIL ${message} (continuing)`);
    return;
  }
  if (!condition) fail(message);
  log(`ok   ${message}`);
}
async function waitFor(what, predicate, seconds) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(2000);
  }
  fail(`timed out after ${seconds}s waiting for ${what}`);
}

// On a loaded host Pi can take long to start, and keys typed before its editor is
// ready turn Enter into a newline. Wait for the editor, then confirm the provider is set.
async function startParent() {
  const screen = () => ctl("screen").out;
  const keys = (...args) =>
    execFileSync("tmux", ["-S", join(root, "tmux.sock"), "send-keys", "-t", "e2e", ...args]);
  await waitFor("the parent's editor", () => screen().includes("(e2e) driver"), 180);
  await sleep(5000);
  for (let attempt = 1; attempt <= 3; attempt++) {
    ctl("cmd", "/subagent-provider claude-bridge");
    await sleep(5000);
    if (screen().includes("claude-bridge (default login)")) {
      log("ok   subagent provider set to claude-bridge");
      return;
    }
    // Clear the editor; one ctrl+c on a non-empty editor only clears it.
    keys("C-c");
    await sleep(2000);
  }
  fail("could not set the subagent provider");
}

const jobsRoot = join(root, "agent", "state", "background-jobs-v1", "jobs");
const read = (id, name) => {
  try {
    return readFileSync(join(jobsRoot, id, name), "utf8");
  } catch {
    return undefined;
  }
};
function jobByMarker(marker) {
  return (existsSync(jobsRoot) ? readdirSync(jobsRoot) : []).find((id) =>
    json(read(id, "metadata.json") ?? "")?.command?.includes(marker),
  );
}
function groups() {
  const dir = join(root, "tui", "groups");
  return (existsSync(dir) ? readdirSync(dir) : []).flatMap((name) => {
    const group = json(readFileSync(join(dir, name), "utf8"));
    return (group?.children ?? []).map((child) => ({ group, child }));
  });
}

// Prints the job's terminal, whether /dev/tty opens and whether it owns the foreground.
const probe = (marker) =>
  [
    `echo ${marker}`,
    "tty",
    "if { : </dev/tty; } 2>/dev/null; then echo TTY-OPEN; else echo TTY-CLOSED; fi",
    "set -- $(ps -o pgid=,tpgid= -p $$)",
    'if [ "$1" = "$2" ]; then echo FOREGROUND; else echo BACKGROUND; fi',
    "exit 7",
  ].join("; ");

/** Checks a finished probe job from its own files, not from any model's report. */
function checkProbe(id, who) {
  const lines = (read(id, "output.log") ?? "").split("\n");
  const launch = json(read(id, "launch.json") ?? "");
  const result = json(read(id, "result.json") ?? "");
  log(`${who} job ${id} output: ${JSON.stringify(lines.slice(0, 6))}`);
  log(`${who} terminal.json: ${read(id, "terminal.json")?.trim() ?? "(none)"}`);
  const paneTty = execFileSync(
    "tmux",
    ["-S", launch.socketPath, "display-message", "-p", "-t", launch.paneId, "#{pane_tty}"],
    { encoding: "utf8" },
  ).trim();
  check(result?.exitCode === 7, `${who}: the job's exit code 7 is kept`);
  check(lines.includes(paneTty), `${who}: tty reports the job's own pane ${paneTty}`);
  check(lines.includes("TTY-OPEN"), `${who}: /dev/tty opens in the job`);
  check(lines.includes("FOREGROUND"), `${who}: the job owns the terminal's foreground`);
}

await startParent();
const repo = join(root, "repo");

// 1. A job started by the parent.
let r = await call("background_job", { action: "start", command: probe("parent-254") });
check(r.ok, "the parent starts a probe job");
await waitFor(
  "the parent's job to finish",
  () => {
    const id = jobByMarker("parent-254");
    return id && read(id, "result.json");
  },
  60,
);
checkProbe(jobByMarker("parent-254"), "parent");

// 2. A job started by a haiku worker.
r = await call("subagent", {
  task:
    "Use the background_job tool to start exactly this command, unchanged: " +
    `\`${probe("worker-254")}\`. Wait until it finishes, read its output with ` +
    "background_job output, and report the output. Change no files.",
  acceptance: ["The job's output is reported"],
  background: true,
  worktree: false,
  cwd: repo,
});
const jobId = r.body.match(/job_id=(subagent-job-[0-9a-f]{24})/)?.[1];
check(r.ok && jobId, "launch a background worker");
await waitFor(
  "the worker's job to finish",
  () => {
    const id = jobByMarker("worker-254");
    return id && read(id, "result.json");
  },
  300,
);
checkProbe(jobByMarker("worker-254"), "worker");
await waitFor(
  "the worker to finish",
  () => groups().find((row) => row.group.id === jobId)?.child.state === "completed",
  300,
);
check(true, "worker completed");

// 3. Cancel still stops the whole process group of a job holding the terminal.
r = await call("background_job", {
  action: "start",
  command: "echo cancel-254; sleep 120 & sleep 120",
});
check(r.ok, "the parent starts a job with a background child");
const cancelId = r.body.match(/job-[0-9a-f]{24}/)?.[0];
await waitFor("the job's process record", () => read(cancelId, "process.json"), 30);
const pgid = json(read(cancelId, "process.json")).pid;
const alive = () => {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
};
check(alive(), "the job's process group runs");
r = await call("background_job", { action: "cancel", job_id: cancelId });
check(r.ok, "cancel succeeds");
await waitFor("the process group to end", () => !alive(), 15);
check(true, "cancel stopped every process in the job's group");

ctl("stop");
if (failures) fail(`${failures} checks failed`);
log("PASS");
