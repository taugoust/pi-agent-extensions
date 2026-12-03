#!/usr/bin/env node
// A pause whose coordinator stop never confirms must not block the goal for good.
// The refused pause names why the stop isn't proven and how to recover, and the
// named recovery (cancel the coordinator) lets the goal pause, resume and reap.
// Usage: stuck-pause.mjs SOURCE_CHECKOUT LABEL
// Stops at the first failed check and keeps all state. Checks of the error's
// content are recorded and the run goes on, so a run on main shows every gap.
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const here = new URL(".", import.meta.url).pathname;
const [source, label] = process.argv.slice(2);
if (!source || !label) throw new Error("usage: stuck-pause.mjs SOURCE LABEL");
const evidence = join(process.env.E2E_EVIDENCE_DIR ?? join(tmpdir(), "pae-goal-lifecycle"), label);
mkdirSync(evidence, { recursive: true });
const logFile = join(evidence, "sequence.log");
const log = (line) => {
  const text = `${new Date().toISOString().slice(11, 19)} ${line}`;
  console.log(text);
  appendFileSync(logFile, text + "\n");
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
process.env.E2E_STOP_HANG = "1";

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
// A failed expectation is recorded and the run goes on. The run fails at the end.
const missed = [];
function expect(condition, message) {
  if (condition) log(`ok   ${message}`);
  else {
    missed.push(message);
    log(`MISS ${message}`);
  }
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
const first = coordinatorRow(goalId);
log(`coordinator job ${first.group.id} attempt ${first.child.attempt}`);

// 1. The coordinator's stop never confirms, so the pause times out.
const hang = join(root, "stop-hangs");
writeFileSync(hang, "armed\n");
r = await call("goal_manage", { action: "pause", scope: "saved", goal_id: goalId });
check(!r.ok, "the seam makes the pause time out");
snapshot("01-timed-out");

// 2. Every later pause is refused while the stop is unproven. The error must say why
// and how to recover.
r = await call("goal_manage", { action: "pause", scope: "saved", goal_id: goalId });
check(!r.ok, "a second pause is refused while the stop is unproven");
expect(/timed out/i.test(r.body), "the refusal names why the stop isn't proven");
expect(r.body.includes(first.group.id), "the refusal names the coordinator job to cancel");
snapshot("02-refused");

// 3. Follow the recovery: cancel the coordinator, then pause again.
r = await call("subagent", { operation: "cancel", job_id: first.group.id });
log(`cancel of the coordinator: ${r.head}`);
await waitFor("the coordinator to end", async () => attemptPids(first.child).length === 0, 60);
r = await call("goal_manage", { action: "pause", scope: "saved", goal_id: goalId });
check(r.ok && json(r.body)?.goal?.status === "paused", "pause after cancelling the coordinator");
check(!ctl("goals").out.includes("INTENTS"), "no intent is left");
snapshot("03-paused");

// 4. The goal isn't blocked any more: it resumes and pauses normally.
rmSync(hang);
r = await call("goal_manage", { action: "resume", scope: "saved", goal_id: goalId });
check(r.ok && json(r.body)?.goal?.status === "active", "resume after recovery");
const resumed = coordinatorRow(goalId).child;
check(resumed.attempt > first.child.attempt, `resume runs attempt ${resumed.attempt}`);
await sleep(15000);
r = await call("goal_manage", { action: "pause", scope: "saved", goal_id: goalId });
check(r.ok && json(r.body)?.goal?.status === "paused", "pause after resume");
await waitFor("the resumed coordinator to end", async () => !attemptPids(resumed).length, 60);
snapshot("04-paused-again");

// 5. Every attempt reaps normally and nothing is left. Background workers outlive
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
snapshot("05-end");
if (missed.length) fail(`missed: ${missed.join("; ")}`);
ctl("stop");
log("PASS");
