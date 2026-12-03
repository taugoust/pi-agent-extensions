#!/usr/bin/env node
// Full saved-Goal lifecycle on real Pi with claude-bridge haiku coordinators and workers.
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

// 1. Create and start.
let r = await call("goal_manage", {
  action: "create",
  scope: "saved",
  objective:
    "Test fixture. Only delegate, never do the work yourself. First a worker runs the bash " +
    "command echo hi and reports its output, changing no files. Then a second worker runs " +
    "sleep 90 (timeout 200) in the foreground and reports. Reap both, then complete the goal.",
  steps: [
    { text: "A worker runs echo hi and reports", status: "pending" },
    { text: "A second worker runs sleep 90 and reports", status: "pending" },
  ],
});
const goalId = json(r.body)?.goal?.id;
check(r.ok && goalId, "create");
r = await call("goal_manage", { action: "start", scope: "saved", goal_id: goalId });
check(r.ok && json(r.body)?.goal?.status === "active", "start makes the goal active");
snapshot("01-started");

// 2. Live cancel while active, with a worker running.
await waitFor("the sleep worker", () => sleepWorkerRunning(), 300);
r = await call("subagent", { operation: "cancel", job_id: coordinatorRow(goalId).group.id });
check(r.ok, "live cancel of an active coordinator");
const cancelledAt = new Date().toISOString();
await sleep(10000);
assertIdleSince(goalId, cancelledAt, "cancelled coordinator stays idle for 10 s");
check(coordinatorPids(goalId).length === 0, "cancelled coordinator's process has exited");
check((await goalStatus(goalId))?.status === "paused", "goal is paused after live cancel");

// 3. Pause again is a no-op.
r = await call("goal_manage", { action: "pause", scope: "saved", goal_id: goalId });
check(r.ok, "pause of an already paused goal");

// 4. Resume after a live cancel.
r = await call("goal_manage", { action: "resume", scope: "saved", goal_id: goalId });
check(r.ok && json(r.body)?.goal?.status === "active", "resume after live cancel");
let coordinator = coordinatorRow(goalId);
check(
  !coordinator.group.cancelled && coordinator.child.state !== "cancelled",
  "resumed coordinator is not marked cancelled",
);
snapshot("04-resumed-after-cancel");

// 5. Hard kill (loss), cancel the dead coordinator, then resume.
await waitFor(
  "the coordinator to be busy again",
  () =>
    procs().some(
      (row) => row.child === coordinatorRow(goalId).child.childId && /claude/.test(row.cmd),
    ),
  180,
);
const attemptBefore = coordinatorRow(goalId).child.attempt;
const killed = coordinatorPids(goalId);
for (const pid of killed)
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
log(`killed coordinator processes ${killed.join(" ")}`);
await sleep(5000);
check(coordinatorPids(goalId).length === 0, "the killed coordinator is gone");
r = await call("subagent", { operation: "cancel", job_id: coordinatorRow(goalId).group.id });
check(r.ok, "cancel of a dead coordinator");
check((await goalStatus(goalId))?.status === "paused", "goal is paused after dead cancel");
check(coordinatorPids(goalId).length === 0, "dead cancel starts nothing");
r = await call("goal_manage", { action: "resume", scope: "saved", goal_id: goalId });
check(r.ok && json(r.body)?.goal?.status === "active", "resume after hard kill");
coordinator = coordinatorRow(goalId);
check(coordinator.child.attempt === attemptBefore + 1, "resume after loss starts the next attempt");
check(coordinatorPids(goalId).length > 0, "the new coordinator is running");
snapshot("05-resumed-after-kill");

// 6. Live pause while active, then resume.
await sleep(15000);
r = await call("goal_manage", { action: "pause", scope: "saved", goal_id: goalId });
check(r.ok, "live pause of an active coordinator");
const paused = await goalStatus(goalId);
check(paused?.status === "paused", "goal is paused after live pause");
const pausedAttempt = coordinatorRow(goalId).child.attempt;
await sleep(10000);
check(coordinatorPids(goalId).length === 0, "paused coordinator's process has exited");
r = await call("goal_manage", { action: "resume", scope: "saved", goal_id: goalId });
check(r.ok && json(r.body)?.goal?.status === "active", "resume after live pause");
check(coordinatorRow(goalId).child.attempt > pausedAttempt, "resume starts a fresh attempt");
snapshot("06-resumed-after-pause");

// 7. Finish.
await waitFor(
  "the goal to complete",
  async () => (await goalStatus(goalId))?.status === "complete",
  900,
);
check(true, "goal completed");
snapshot("07-complete");

// 8. Reap every coordinator attempt normally, then nothing may remain.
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
const intents = readdirSync(join(root, "goals")).filter((name) => name.endsWith(".intent"));
check(intents.length === 0, "no leftover goal intents");
snapshot("08-end");
log("PASS");
ctl("stop");
