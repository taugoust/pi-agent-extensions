#!/usr/bin/env node
// Pause mid-goal while a worker runs, then resume in a fresh attempt.
// Usage: sequence.mjs SOURCE_CHECKOUT LABEL
// Env: E2E_RESUME_DELAY_MS (default 3000) delays each resume's first observation,
// like a slow, loaded parent. Stops at the first failed check and keeps all state.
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
if (!source || !label) throw new Error("usage: sequence.mjs SOURCE LABEL");
const evidence = join(process.env.E2E_EVIDENCE_DIR ?? join(tmpdir(), "pae-goal-lifecycle"), label);
mkdirSync(evidence, { recursive: true });
const logFile = join(evidence, "sequence.log");
const log = (line) => {
  const text = `${new Date().toISOString().slice(11, 19)} ${line}`;
  console.log(text);
  appendFileSync(logFile, text + "\n");
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
process.env.E2E_RESUME_DELAY_MS ??= "3000";

const root = execFileSync("bash", [join(here, "setup.sh"), source], { encoding: "utf8" }).trim();
writeFileSync(join(evidence, "root"), root + "\n");
log(`root ${root} resume delay ${process.env.E2E_RESUME_DELAY_MS} ms source ${source}`);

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
function assertIdleSince(goalId, since, what) {
  // The claude-bridge keeps its claude process between turns, so check the worker itself.
  const dir = coordinatorRow(goalId).child.directory;
  const manifest = json(readFileSync(join(dir, "manifest.json"), "utf8"));
  const workerState = json(readFileSync(join(dir, "state.json"), "utf8"));
  const turns = readFileSync(manifest.sessionFile, "utf8")
    .split("\n")
    .map(json)
    .filter((entry) => entry?.message?.role === "assistant" && entry.timestamp > since);
  check(
    workerState?.active === false && turns.length === 0,
    `${what} (active=${workerState?.active}, turns=${turns.length})`,
  );
}
function coordinatorPids(goalId) {
  const coordinator = coordinatorRow(goalId)?.child.childId;
  return procs()
    .filter((row) => row.child === coordinator)
    .map((row) => row.pid);
}

await sleep(25000);
ctl("cmd", "/subagent-provider claude-bridge");
await sleep(3000);

const steps = ["echo step-1", "echo step-2", "echo step-3", "sleep 60", "echo step-5"];
let r = await call("goal_manage", {
  action: "create",
  scope: "saved",
  objective:
    "Test fixture. Only delegate. Do the tasks in order, each as a bash command in its own new " +
    "background worker (background true), waiting for each to finish. Give sleep a timeout of " +
    "200. Mark each task done as it finishes, never rerun one, reap every worker, then complete.",
  steps: steps.map((command, i) => ({ text: `Step ${i + 1}: ${command}`, status: "pending" })),
});
const goalId = json(r.body)?.goal?.id;
check(r.ok && goalId, "create");
r = await call("goal_manage", { action: "start", scope: "saved", goal_id: goalId });
check(r.ok && json(r.body)?.goal?.status === "active", "start");

await waitFor(
  "the step 4 sleep worker",
  () => procs().some((row) => /^sleep 60\b/.test(row.cmd.trim())),
  600,
);
const sleeper = procs().find((row) => /^sleep 60\b/.test(row.cmd.trim()));
const sleeperRow = groups().find((row) => row.child.childId === sleeper.child);
const sleeperInBackground = sleeperRow?.kind === "groups";
log(`step 4 runs in a ${sleeperInBackground ? "background" : "foreground"} worker`);
r = await call("goal_manage", { action: "pause", scope: "saved", goal_id: goalId });
check(r.ok && json(r.body)?.goal?.status === "paused", "pause while the step 4 worker runs");
const pausedAttempt = coordinatorRow(goalId).child.attempt;
await sleep(10000);
check(coordinatorPids(goalId).length === 0, "paused coordinator's process has exited");
if (sleeperInBackground)
  check(
    procs().some((row) => row.pid === sleeper.pid),
    "the background step 4 worker keeps running while the goal is paused",
  );
else
  check(
    procs().length === 0,
    "pause cancels the foreground step 4 worker and leaves no process behind",
  );
snapshot("01-paused");

r = await call("goal_manage", { action: "resume", scope: "saved", goal_id: goalId });
check(r.ok && json(r.body)?.goal?.status === "active", "resume");
check(coordinatorRow(goalId).child.attempt > pausedAttempt, "resume starts a fresh attempt");
await waitFor(
  "the goal to complete",
  async () => (await goalStatus(goalId))?.status === "complete",
  900,
);
check(true, "goal completed after resume");
snapshot("02-complete");

// Each step ran in exactly one worker, so the fresh attempt kept its history.
const workers = groups().filter((row) => !row.goal);
for (const [i, command] of steps.entries()) {
  const runs = workers.filter((row) => (row.child.spec?.task ?? "").includes(command)).length;
  // A cancelled foreground step 4 runs again after resume.
  const allowed = !sleeperInBackground && command === "sleep 60" ? 2 : 1;
  check(runs >= 1 && runs <= allowed, `step ${i + 1} ran ${runs} time(s), at most ${allowed}`);
}

for (const row of groups().filter((row) => row.goal === goalId && !row.child.reaped)) {
  r = await call("subagent", { operation: "reap", job_id: row.group.id });
  check(r.ok, `reap of coordinator attempt ${row.child.attempt} (${row.child.state})`);
}
await sleep(5000);
const unreaped = groups().filter((row) => !row.child.reaped);
check(
  unreaped.length === 0,
  `every job is reaped (${unreaped.map((row) => row.group.id).join(" ") || "none left"})`,
);
check(
  procs().length === 0,
  `no stray processes (${
    procs()
      .map((row) => row.cmd)
      .join("; ") || "none"
  })`,
);
ctl("stop");
log("PASS");
