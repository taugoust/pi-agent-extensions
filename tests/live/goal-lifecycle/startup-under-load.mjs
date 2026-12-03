#!/usr/bin/env node
// Background workers start on a host loaded with CPU hogs this test starts and stops itself.
// Every worker that comes up must be accepted and finish. A startup that fails (forced once by
// a test-only seam) must leave no live worker, stay failed, and its notice must say failed.
// Usage: startup-under-load.mjs SOURCE_CHECKOUT LABEL
// Stops at the first failed check and keeps all state, but always stops the load.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, loadavg, tmpdir } from "node:os";
import { join } from "node:path";

const here = new URL(".", import.meta.url).pathname;
const [source, label] = process.argv.slice(2);
if (!source || !label) throw new Error("usage: startup-under-load.mjs SOURCE LABEL");
const evidence = join(process.env.E2E_EVIDENCE_DIR ?? join(tmpdir(), "pae-goal-lifecycle"), label);
mkdirSync(evidence, { recursive: true });
const logFile = join(evidence, "startup-under-load.log");
const log = (line) => {
  const text = `${new Date().toISOString().slice(11, 19)} ${line}`;
  console.log(text);
  appendFileSync(logFile, text + "\n");
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// CPU hogs: twice as many as cores, so the load stays well above the core count.
const hogs = Number(process.env.E2E_LOAD_HOGS ?? availableParallelism() * 2);
const stressNg = execFileSync(
  "nix",
  ["build", "--no-link", "--print-out-paths", "nixpkgs#stress-ng"],
  { encoding: "utf8" },
).trim();
let load;
function startLoad() {
  load = spawn(
    join(stressNg, "bin/stress-ng"),
    ["--cpu", String(hogs), "--timeout", "1200s", "--quiet"],
    { detached: true, stdio: "ignore" },
  );
  log(`load started: ${hogs} CPU hogs, pid ${load.pid}`);
}
function stopLoad() {
  if (!load) return;
  try {
    process.kill(-load.pid, "SIGKILL");
  } catch {}
  load = undefined;
  log("load stopped");
}
function loadLeft() {
  return readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .filter((pid) => {
      try {
        return readFileSync(`/proc/${pid}/cmdline`, "utf8").startsWith(join(stressNg, "bin"));
      } catch {
        return false;
      }
    });
}
process.on("exit", stopLoad);
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => {
    stopLoad();
    process.exit(1);
  });

// E2E_LOAD_ONLY=1 skips the forced failure and runs only the launches under load.
const loadOnly = process.env.E2E_LOAD_ONLY === "1";
if (!loadOnly) process.env.E2E_STARTUP_FAIL_ONCE = "1";
const root = execFileSync("bash", [join(here, "setup.sh"), source], { encoding: "utf8" }).trim();
writeFileSync(join(evidence, "root"), root + "\n");
log(`root ${root} source ${source}`);

function ctl(...args) {
  const result = spawnSync("node", [join(here, "ctl.mjs"), root, ...args], { encoding: "utf8" });
  return { status: result.status, out: (result.stdout ?? "") + (result.stderr ?? "") };
}
async function call(tool, args, timeout = 300) {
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
  stopLoad();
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
function group(jobId) {
  const file = join(root, "tui", "groups", `${jobId}.json`);
  return existsSync(file) ? json(readFileSync(file, "utf8")) : undefined;
}
function children(jobId) {
  return group(jobId)?.children ?? [];
}
function procs() {
  return ctl("procs")
    .out.split("\n")
    .map(json)
    .filter((row) => row && row.child !== "parent");
}
function pidsOf(childId) {
  return procs()
    .filter((row) => row.child === childId)
    .map((row) => row.pid);
}
async function waitFor(what, predicate, seconds) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(3000);
  }
  fail(`timed out after ${seconds}s waiting for ${what}`);
}
// Terminal states the parent was told about, per child, from its own session files.
function noticeStates(childId) {
  const dir = join(root, "sessions");
  return (existsSync(dir) ? readdirSync(dir) : [])
    .filter((name) => name.endsWith(".jsonl"))
    .flatMap((name) => readFileSync(join(dir, name), "utf8").split("\n").map(json))
    .filter((entry) => entry?.type === "custom_message")
    .flatMap((entry) => entry.details?.updates ?? [])
    .filter((update) => update.completion && update.child_id === childId)
    .map((update) => update.state);
}
// When the worker's own state says it came up, if it did.
function readyAt(child) {
  const file = join(child.directory, "state.json");
  if (!existsSync(file)) return undefined;
  const state = json(readFileSync(file, "utf8"));
  return state?.events?.find((event) => event.kind === "ready")?.timestamp;
}
const terminal = (state) => ["completed", "failed", "lost", "cancelled"].includes(state);
const jobOf = (body) => body.match(/job_id=(subagent-job-[0-9a-f]{24})/)?.[1];

await sleep(25000);
ctl("cmd", "/subagent-provider claude-bridge");
await sleep(3000);
const repo = join(root, "repo");
startLoad();
await sleep(15000);
log(
  `load average ${loadavg()
    .map((n) => n.toFixed(1))
    .join(" ")}`,
);

// 1. A startup that fails leaves no live worker, stays failed, and the notice says so.
const task = (word) =>
  `Run the bash command \`echo ${word}\` and report its output. Change no files.`;
let r;
let failedJob;
async function forcedFailure() {
  r = await call("subagent", {
    task: task("forced-fail"),
    acceptance: ["The output is reported"],
    agent: "reviewer",
    background: true,
    worktree: false,
    cwd: repo,
  });
  failedJob = jobOf(r.body);
  check(r.ok && failedJob, "launch a background worker whose startup is forced to fail");
  await waitFor("the forced startup to fail", () => terminal(children(failedJob)[0]?.state), 300);
  const failedChild = children(failedJob)[0];
  log(`forced: state ${failedChild.state} error ${JSON.stringify(failedChild.error)}`);
  check(failedChild.state === "failed", "the forced startup fails");
  await waitFor(
    "the failed worker's process to end",
    () => !pidsOf(failedChild.childId).length,
    30,
  );
  check(true, "no live worker is left after the failed startup");
  await sleep(45000);
  const later = children(failedJob)[0];
  check(later.state === "failed" && !later.started, "the failed launch stays failed and unstarted");
  check(!pidsOf(failedChild.childId).length, "its worker is still not running");
  const forcedNotices = noticeStates(failedChild.childId);
  check(
    forcedNotices.length > 0 && forcedNotices.every((state) => state === "failed"),
    `the parent was told it failed (${forcedNotices.join(",") || "nothing"})`,
  );
  check(
    /\((no-ready-report|status-unanswered|not-ready-for-prompts)\)/.test(failedChild.error ?? ""),
    "the error names the startup condition that was never met",
  );
  snapshot("01-forced");
}
if (!loadOnly) await forcedFailure();

// 2. Several background launches under load, single and parallel, all start and finish.
log(
  `load average ${loadavg()
    .map((n) => n.toFixed(1))
    .join(" ")}`,
);
const jobs = [];
for (const word of ["load-one", "load-two"]) {
  r = await call("subagent", {
    task: task(word),
    acceptance: ["The output is reported"],
    agent: "reviewer",
    background: true,
    worktree: false,
    cwd: repo,
  });
  check(r.ok && jobOf(r.body), `launch background single ${word}`);
  jobs.push(jobOf(r.body));
}
r = await call("subagent", {
  tasks: ["load-three", "load-four"].map((word) => ({
    task: task(word),
    acceptance: ["The output is reported"],
    agent: "reviewer",
    worktree: false,
    cwd: repo,
  })),
  background: true,
});
check(r.ok && jobOf(r.body), "launch a background parallel pair");
jobs.push(jobOf(r.body));
const all = () => jobs.flatMap((job) => children(job).map((child) => ({ job, child })));
await waitFor(
  "every loaded launch to finish",
  () => all().length === 4 && all().every(({ child }) => terminal(child.state)),
  900,
);
log(
  `load average ${loadavg()
    .map((n) => n.toFixed(1))
    .join(" ")}`,
);
for (const { job, child } of all())
  log(
    `  ${child.childId.slice(15, 23)} ${child.state} launched ${group(job)?.createdAt} ` +
      `ready ${readyAt(child) ?? "never"} ` +
      `error ${JSON.stringify(child.error ?? null)}`,
  );
const failedUnderLoad = all().filter(({ child }) => child.state !== "completed");
for (const { child } of failedUnderLoad)
  check(!pidsOf(child.childId).length, `failed ${child.childId.slice(15, 23)} left no live worker`);
check(
  failedUnderLoad.length === 0,
  `every worker started under load completed (${failedUnderLoad.length} did not)`,
);
snapshot("02-loaded");
stopLoad();

// 3. Everything reaps and nothing is left behind.
// Finished workers reap on their own. The rest are reaped here.
for (const job of [failedJob, ...jobs].filter(Boolean)) {
  if (children(job).every((child) => child.reaped)) continue;
  r = await call("subagent", { operation: "reap", job_id: job });
  check(r.ok, `reap ${job.slice(13, 21)}`);
}
await waitFor(
  "every job to be reaped",
  () => [failedJob, ...jobs].filter(Boolean).every((job) => children(job).every((c) => c.reaped)),
  120,
);
await sleep(3000);
const stray = procs();
check(
  stray.length === 0,
  `no stray processes (${stray.map((row) => row.pid + " " + row.name).join(", ") || "none"})`,
);
check(loadLeft().length === 0, "the load processes are gone");
snapshot("03-end");
log("PASS");
ctl("stop");
