#!/usr/bin/env node
// A resume that fails after launching its coordinator leaves no process behind,
// and the goal can still be resumed, paused and reaped.
// Usage: failed-resume.mjs SOURCE_CHECKOUT LABEL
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
if (!source || !label) throw new Error("usage: failed-resume.mjs SOURCE LABEL");
const evidence = join(process.env.E2E_EVIDENCE_DIR ?? join(tmpdir(), "pae-goal-lifecycle"), label);
mkdirSync(evidence, { recursive: true });
const logFile = join(evidence, "sequence.log");
const log = (line) => {
  const text = `${new Date().toISOString().slice(11, 19)} ${line}`;
  console.log(text);
  appendFileSync(logFile, text + "\n");
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
process.env.E2E_RESUME_FAIL_ONCE = "1";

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
  snapshot("fail");
  log("Kept state for inspection. Stop it with: node ctl.mjs ROOT stop");
  process.exit(1);
}
function check(condition, message) {
  if (!condition) fail(message);
  log(`ok   ${message}`);
}
function snapshot(name) {
  for (const what of ["goals", "groups", "procs"])
    writeFileSync(join(evidence, `${name}-${what}.txt`), ctl(what).out);
}
function groups() {
  const rows = [];
  for (const kind of ["groups", "headless-groups"]) {
    const dir = join(root, "tui", kind);
    for (const name of existsSync(dir) ? readdirSync(dir) : []) {
      const group = json(readFileSync(join(dir, name), "utf8"));
      for (const child of group?.children ?? [])
        rows.push({ group, child, kind, goal: child.spec?.assignedGoal?.entryId });
    }
  }
  return rows;
}
function procs() {
  return ctl("procs")
    .out.split("\n")
    .map(json)
    .filter((row) => row && row.child !== "parent");
}
function coordinatorRow(goalId) {
  return groups()
    .filter((row) => row.goal === goalId)
    .sort((a, b) => b.child.attempt - a.child.attempt)[0];
}
async function goalStatus(goalId) {
  const result = await call(
    "goal_manage",
    { action: "status", scope: "saved", goal_id: goalId },
    60,
  );
  return json(result.body)?.goal;
}
async function waitFor(what, predicate, seconds) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(5000);
  }
  fail(`timed out after ${seconds}s waiting for ${what}`);
}
function sleepWorkerRunning() {
  return procs().some((row) => /^sleep (90|60)\b/.test(row.cmd.trim()));
}

function attemptPids(child) {
  return procs()
    .filter((row) => row.child === child.childId)
    .map((row) => row.pid);
}

await sleep(25000);
ctl("cmd", "/subagent-provider claude-bridge");
await sleep(3000);

let r = await call("goal_manage", {
  action: "create",
  scope: "saved",
  objective:
    "Test fixture. Only delegate, never do the work yourself. A worker runs the bash command " +
    "sleep 60 (timeout 200) in the foreground and reports. Reap it, then complete the goal.",
  steps: [{ text: "A worker runs sleep 60 and reports", status: "pending" }],
});
const goalId = json(r.body)?.goal?.id;
check(r.ok && goalId, "create");
r = await call("goal_manage", { action: "start", scope: "saved", goal_id: goalId });
check(r.ok && json(r.body)?.goal?.status === "active", "start");
await waitFor("the sleep worker", () => sleepWorkerRunning(), 300);
r = await call("goal_manage", { action: "pause", scope: "saved", goal_id: goalId });
check(r.ok && json(r.body)?.goal?.status === "paused", "pause while a worker runs");
const first = coordinatorRow(goalId).child;
await sleep(5000);
check(attemptPids(first).length === 0, "pause ends the first coordinator");

// 1. A resume that fails after launching a new coordinator.
r = await call("goal_manage", { action: "resume", scope: "saved", goal_id: goalId });
check(!r.ok, "the seam makes the resume fail");
check(existsSync(join(root, "resume-failed")), "the failure came after launch");
const failed = coordinatorRow(goalId).child;
check(failed.attempt > first.attempt, `the failed resume launched attempt ${failed.attempt}`);
snapshot("01-failed");
const failedGone = async () => attemptPids(failed).length === 0;
await waitFor("the failed attempt's process to end", failedGone, 60);
check(true, "the failed attempt left no process");

// 2. Cancelling the failed attempt works and keeps it gone.
const failedRow = coordinatorRow(goalId);
r = await call("subagent", { operation: "cancel", job_id: failedRow.group.id });
log(`cancel of the failed attempt: ${r.head}`);
await sleep(5000);
check(attemptPids(failed).length === 0, "after cancel the failed attempt is still gone");

// 3. The goal resumes, runs and pauses normally afterwards.
r = await call("goal_manage", { action: "resume", scope: "saved", goal_id: goalId });
check(r.ok && json(r.body)?.goal?.status === "active", "resume after the failed one");
const resumed = coordinatorRow(goalId).child;
check(resumed.attempt > failed.attempt, `resume runs attempt ${resumed.attempt}`);
await sleep(15000);
r = await call("goal_manage", { action: "pause", scope: "saved", goal_id: goalId });
check(r.ok && json(r.body)?.goal?.status === "paused", "pause after resume");
await sleep(5000);
check(attemptPids(resumed).length === 0, "pause ends the resumed coordinator");
snapshot("02-paused");

// 4. Every attempt reaps normally and nothing is left. Background workers outlive
// a pause, and their coordinator can't be reaped while they run, so let them finish.
const workerRunning = () =>
  groups().some((row) => !row.goal && !row.child.reaped && row.child.state === "running");
await waitFor("background workers to finish", async () => !workerRunning(), 300);
for (const row of groups().filter((row) => !row.goal && !row.child.reaped)) {
  r = await call("subagent", { operation: "reap", job_id: row.group.id });
  log(`reap worker ${row.group.id}: ${r.head}`);
}
for (const row of groups().filter((row) => row.goal === goalId && !row.child.reaped)) {
  r = await call("subagent", { operation: "reap", job_id: row.group.id });
  check(r.ok, `normal reap of coordinator attempt ${row.child.attempt} (${row.child.state})`);
}
await sleep(5000);
const unreaped = groups().filter((row) => !row.child.reaped);
check(
  unreaped.length === 0,
  `every job is reaped (${
    unreaped.map((row) => `${row.group.id}:${row.child.state}`).join(" ") || "none left"
  })`,
);
const stray = procs();
check(
  stray.length === 0,
  `no stray processes (${stray.map((row) => row.pid + " " + row.name).join(", ") || "none"})`,
);
snapshot("03-end");
ctl("stop");
log("PASS");
