#!/usr/bin/env node
// A completed Goal's coordinator ends after the finished-worker grace period, and its attempt is
// then reaped on its own, so it doesn't stay idle in the Agents list. Its report stays readable.
// Usage: complete-attempt-reap.mjs SOURCE_CHECKOUT LABEL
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
if (!source || !label) throw new Error("usage: complete-attempt-reap.mjs SOURCE LABEL");
const evidence = join(process.env.E2E_EVIDENCE_DIR ?? join(tmpdir(), "pae-goal-lifecycle"), label);
mkdirSync(evidence, { recursive: true });
const logFile = join(evidence, "complete-attempt-reap.log");
const log = (line) => {
  const text = `${new Date().toISOString().slice(11, 19)} ${line}`;
  console.log(text);
  appendFileSync(logFile, text + "\n");
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A short grace period, so the test doesn't wait five minutes.
process.env.PI_SUBAGENT_FINISHED_EXIT_MS ??= "20000";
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
async function goalStatus(goalId) {
  const result = await call(
    "goal_manage",
    { action: "status", scope: "saved", goal_id: goalId },
    60,
  );
  return json(result.body)?.goal;
}

await sleep(25000);
ctl("cmd", "/subagent-provider claude-bridge");
await sleep(3000);

// 1. A small Goal the coordinator finishes by itself.
let r = await call("goal_manage", {
  action: "create",
  scope: "saved",
  objective:
    "Test fixture. Do not delegate. Run the bash command `echo done > complete-reap.txt`, " +
    "mark the step done and complete the goal.",
  steps: [{ text: "Write complete-reap.txt", status: "pending" }],
});
const goalId = json(r.body)?.goal?.id;
check(r.ok && goalId, "create the Goal");
r = await call("goal_manage", { action: "start", scope: "saved", goal_id: goalId });
check(r.ok && json(r.body)?.goal?.status === "active", "start it");
await waitFor(
  "the Goal to complete",
  async () => (await goalStatus(goalId))?.status === "complete",
  600,
);
check(true, "the Goal completed");
const done = coordinatorRows(goalId)[0];
snapshot("01-complete");

// 2. After the grace period the coordinator ends and its attempt is reaped on its own.
await waitFor(
  "the completed coordinator to exit",
  () => pidsOf(done.child.childId).length === 0,
  180,
);
check(true, "the completed coordinator's process ended");
await waitFor(
  "the completed attempt to be reaped on its own",
  () => groups().find((row) => row.child.childId === done.child.childId)?.child.reaped === true,
  120,
);
check(true, "the completed attempt was reaped without a reap call");
r = await call("subagent", { operation: "result", job_id: done.group.id });
check(r.ok, "its report is still readable");
check((await goalStatus(goalId))?.status === "complete", "the Goal still reads complete");

// 3. Nothing is left behind.
await sleep(3000);
const unreaped = groups().filter((row) => !row.child.reaped);
check(unreaped.length === 0, `every job is reaped (${unreaped.length} left)`);
const stray = procs();
check(
  stray.length === 0,
  `no stray processes (${stray.map((row) => row.pid + " " + row.cmd).join(", ") || "none"})`,
);
snapshot("02-end");
log("PASS");
ctl("stop");
