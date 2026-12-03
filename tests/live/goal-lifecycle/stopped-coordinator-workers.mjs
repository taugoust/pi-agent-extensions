#!/usr/bin/env node
// A Goal coordinator stops before its Goal is done, once by pause and once by SIGKILL, while its
// background worker runs. The parent must be able to cancel that worker by child_id, and the
// worker's command must stop.
// Usage: stopped-coordinator-workers.mjs SOURCE_CHECKOUT LABEL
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
if (!source || !label) throw new Error("usage: stopped-coordinator-workers.mjs SOURCE LABEL");
const evidence = join(process.env.E2E_EVIDENCE_DIR ?? join(tmpdir(), "pae-goal-lifecycle"), label);
mkdirSync(evidence, { recursive: true });
const logFile = join(evidence, "stopped-coordinator-workers.log");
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
      for (const child of group?.children ?? []) rows.push({ group, child, kind });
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
async function waitFor(what, predicate, seconds) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(3000);
  }
  fail(`timed out after ${seconds}s waiting for ${what}`);
}
function taskRows(taskId) {
  return groups()
    .filter((row) => row.child.taskId === taskId)
    .sort((a, b) => (a.child.attempt ?? 1) - (b.child.attempt ?? 1));
}
function pidsOf(childId) {
  return procs()
    .filter((row) => row.child === childId)
    .map((row) => row.pid);
}

function coordinatorRows(goalId) {
  return groups()
    .filter((row) => row.child.spec?.assignedGoal?.entryId === goalId)
    .sort((a, b) => (b.child.attempt ?? 1) - (a.child.attempt ?? 1));
}
function sleeper(pattern) {
  return procs().find((row) => pattern.test(row.cmd.trim()));
}
function workerState(childId) {
  const row = groups().find((item) => item.child.childId === childId);
  return row && json(readFileSync(join(row.child.directory, "state.json"), "utf8"));
}

await sleep(25000);
ctl("cmd", "/subagent-provider claude-bridge");
await sleep(3000);

/** A saved Goal whose coordinator starts one long background worker, then waits. */
async function goalWithWorker(seconds) {
  const command = `sleep ${seconds}`;
  let r = await call("goal_manage", {
    action: "create",
    scope: "saved",
    objective:
      "Test fixture. Only delegate. Start one new background worker (background true, " +
      `worktree false) whose task is to run the bash command \`${command}\` with a timeout of ` +
      "900 and report. Do not wait for it with subagent wait. Once it has started, call " +
      "goal_wait until it reports, then complete.",
    steps: [{ text: `Run ${command} in a background worker`, status: "pending" }],
  });
  const goalId = json(r.body)?.goal?.id;
  check(r.ok && goalId, `create a Goal for ${command}`);
  r = await call("goal_manage", { action: "start", scope: "saved", goal_id: goalId });
  check(r.ok && json(r.body)?.goal?.status === "active", "start it");
  const pattern = new RegExp(`^${command}\\b`);
  await waitFor(`the ${command} worker`, () => !!sleeper(pattern), 600);
  const worker = sleeper(pattern).child;
  check(worker !== coordinatorRows(goalId)[0]?.child.childId, "the sleep runs in a worker");
  return { goalId, pattern, worker };
}

/** The parent cancels the worker by child_id. Its turn and its command stop. */
async function cancelWorker({ pattern, worker }, what) {
  const r = await call("subagent", { operation: "cancel", child_id: worker });
  check(r.ok, `the parent cancels the worker of a ${what} coordinator`);
  await waitFor("the worker's command to stop", () => !sleeper(pattern), 60);
  check(true, "the worker's command stopped");
  const state = workerState(worker);
  check(
    state?.active === false && state?.parentCancelledIdle === true,
    `the worker is idle and records the parent's cancellation (active=${state?.active})`,
  );
}

// 1. The Goal is paused. Its coordinator exits and its worker keeps running.
const paused = await goalWithWorker(400);
let r = await call("goal_manage", { action: "pause", scope: "saved", goal_id: paused.goalId });
check(r.ok && json(r.body)?.goal?.status === "paused", "pause the Goal");
await waitFor(
  "the paused coordinator to exit",
  () => pidsOf(coordinatorRows(paused.goalId)[0].child.childId).length === 0,
  60,
);
check(!!sleeper(paused.pattern), "the worker keeps running while the Goal is paused");
snapshot("01-paused");
await cancelWorker(paused, "paused");
snapshot("02-cancelled-paused");

// 2. A coordinator dies without warning. Its worker keeps running.
const killed = await goalWithWorker(401);
const coordinator = coordinatorRows(killed.goalId)[0].child.childId;
for (const pid of pidsOf(coordinator)) {
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
}
await waitFor("the coordinator's processes to end", () => pidsOf(coordinator).length === 0, 30);
check(!!sleeper(killed.pattern), "the worker keeps running after its coordinator died");
snapshot("03-killed");
await cancelWorker(killed, "dead");
snapshot("04-cancelled-killed");
log("PASS");
ctl("stop");
