#!/usr/bin/env node
// #253: a finished worker that ran a background job is reaped while its job poll is busy.
// Other sessions' jobs in the shared store sit on a tmux server that never answers, so
// every probe of them waits for the tmux timeout. The reap must not wait for that.
// Usage: reap-busy-poll.mjs SOURCE_CHECKOUT LABEL
// Stops at the first failed check and keeps all state.
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const here = new URL(".", import.meta.url).pathname;
const [source, label] = process.argv.slice(2);
if (!source || !label) throw new Error("usage: reap-busy-poll.mjs SOURCE LABEL");
const evidence = join(process.env.E2E_EVIDENCE_DIR ?? join(tmpdir(), "pae-goal-lifecycle"), label);
mkdirSync(evidence, { recursive: true });
const logFile = join(evidence, "reap-busy-poll.log");
const log = (line) => {
  const text = `${new Date().toISOString().slice(11, 19)} ${line}`;
  console.log(text);
  appendFileSync(logFile, text + "\n");
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Keep the finished worker up, so this test reaps it explicitly.
process.env.PI_SUBAGENT_FINISHED_EXIT_MS ??= "900000";
const root = execFileSync("bash", [join(here, "setup.sh"), source], { encoding: "utf8" }).trim();
writeFileSync(join(evidence, "root"), root + "\n");
log(`root ${root} source ${source}`);

// A tmux server that accepts clients and never answers.
let probes = 0;
const hungSocket = join(root, "hung.sock");
const hung = createServer((client) => {
  probes++;
  client.on("error", () => {});
});
await new Promise((resolve) => hung.listen(hungSocket, resolve));
hung.unref();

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
  snapshot("fail");
  log("Kept state for inspection. Stop it with: node ctl.mjs ROOT stop");
  process.exit(1);
}
function check(condition, message) {
  if (!condition) fail(message);
  log(`ok   ${message}`);
}
function snapshot(name) {
  for (const what of ["groups", "procs"])
    writeFileSync(join(evidence, `${name}-${what}.txt`), ctl(what).out);
}
function groups() {
  const rows = [];
  const dir = join(root, "tui", "groups");
  for (const name of existsSync(dir) ? readdirSync(dir) : []) {
    const group = json(readFileSync(join(dir, name), "utf8"));
    for (const child of group?.children ?? []) rows.push({ group, child });
  }
  return rows;
}
function procs() {
  return ctl("procs")
    .out.split("\n")
    .map(json)
    .filter((row) => row && row.child !== "parent");
}
async function waitFor(what, predicate, seconds) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(3000);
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
function jobs() {
  return (existsSync(jobsRoot) ? readdirSync(jobsRoot) : [])
    .filter((name) => /^job-[0-9a-f]{24}$/.test(name))
    .map((id) => ({ id, metadata: json(readFileSync(join(jobsRoot, id, "metadata.json"))) }))
    .filter((job) => job.metadata);
}
function startToken(pid) {
  const text = readFileSync(`/proc/${pid}/stat`, "utf8");
  return `linux-proc:${text.slice(text.lastIndexOf(")") + 2).split(/\s+/)[19]}`;
}
// Another session's finished job, read long ago, on the hung tmux server.
function otherSessionJob(index) {
  const id = `job-${randomBytes(12).toString("hex")}`;
  const dir = join(jobsRoot, id);
  mkdirSync(dir, { mode: 0o700 });
  const file = (name, value) => writeFileSync(join(dir, name), value, { mode: 0o600 });
  const now = new Date().toISOString();
  const token = startToken(process.pid);
  file("command", ":");
  file("environment", "");
  file(
    "metadata.json",
    JSON.stringify({
      schemaVersion: 1,
      id,
      command: `other session job ${index}`,
      cwd: root,
      shell: "/bin/sh",
      createdAt: now,
      ownerPid: process.pid,
      ownerToken: token,
      sessionId: "other-session",
    }) + "\n",
  );
  file(
    "launch.json",
    JSON.stringify({
      schemaVersion: 1,
      socketPath: hungSocket,
      sessionId: "$1",
      serverPid: process.pid,
      serverStartToken: token,
      ownershipToken: randomBytes(16).toString("hex"),
      windowId: "@1",
      paneId: `%${900 + index}`,
      panePid: process.pid,
      paneStartToken: token,
      launchedAt: now,
    }) + "\n",
  );
  file(
    "result.json",
    JSON.stringify({ schemaVersion: 1, status: "completed", exitCode: 0, finishedAt: now }) + "\n",
  );
  file("retrieved-at", "1\n");
}

await startParent();
const repo = join(root, "repo");
await waitFor("the job store", () => existsSync(jobsRoot), 60);
for (let index = 0; index < 8; index++) otherSessionJob(index);
check(true, "8 other-session jobs on a hung tmux server");

// 1. A worker starts a background job, reads its output and finishes.
const r = await call("subagent", {
  task:
    "Use the background_job tool to start the command `echo live-253-job`, wait until it " +
    "finishes, then read its output with background_job output. Report the output. " +
    "Change no files.",
  acceptance: ["The job output live-253-job is reported"],
  background: true,
  worktree: false,
  cwd: repo,
});
const jobId = r.body.match(/job_id=(subagent-job-[0-9a-f]{24})/)?.[1];
check(r.ok && jobId, "launch a background worker");
const row = () => groups().find((item) => item.group.id === jobId);
await waitFor("the worker to finish", () => row()?.child.state === "completed", 300);
check(true, "worker completed");
const workerJobs = () => jobs().filter((job) => job.metadata.command.includes("live-253-job"));
check(workerJobs().length > 0, "the worker started its background job");
check(probes > 0, `the job polls are probing the hung server (${probes} probes)`);
snapshot("01-finished");

// 2. Reap the finished worker while polls keep probing the hung server.
const before = probes;
const started = Date.now();
const reaped = await call("subagent", { operation: "reap", job_id: jobId }, 120);
const seconds = Math.round((Date.now() - started) / 1000);
log(`reap took ${seconds}s; ${probes - before} probes of the hung server meanwhile`);
check(reaped.ok, "reap of the finished worker succeeds");
check(row()?.child.reaped === true, "the worker is marked reaped");
await waitFor("the worker's process to end", () => procs().length === 0, 60);
check(true, "no worker process is left");
check(workerJobs().length === 0, "the worker's background job was reaped with it");
snapshot("02-reaped");

log("PASS");
hung.close();
ctl("stop");
