#!/usr/bin/env node
// A saved goal whose coordinator reported it blocked can be completed by the parent.
// The coordinator waits for a file that never appears and reports the goal blocked after
// three checks. The parent then completes the blocked goal with task evidence, and the
// coordinator reaps with nothing left behind.
// Usage: blocked-complete.mjs SOURCE_CHECKOUT LABEL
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
if (!source || !label) throw new Error("usage: blocked-complete.mjs SOURCE LABEL");
const evidence = join(process.env.E2E_EVIDENCE_DIR ?? join(tmpdir(), "pae-goal-lifecycle"), label);
mkdirSync(evidence, { recursive: true });
const logFile = join(evidence, "sequence.log");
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
function attemptPids(child) {
  return procs()
    .filter((row) => row.child === child.childId)
    .map((row) => row.pid);
}

await sleep(25000);
ctl("cmd", "/subagent-provider claude-bridge");
await sleep(3000);

const approval = join(root, "APPROVED");
let r = await call("goal_manage", {
  action: "create",
  scope: "saved",
  // A real external blocker: the coordinator won't report a made-up one.
  objective:
    "Live test fixture with a real external blocker. Work alone: don't delegate and don't " +
    `create files. You can only proceed once the file ${approval} exists. Only the user can ` +
    "create it, and nothing will wake you, so never call goal_wait. Each turn, check once with " +
    `the bash command \`test -f ${approval} && echo present || echo missing\`. Once it has ` +
    "printed missing on three consecutive turns, call goal_blocked with the reason " +
    `"The required file ${approval} is missing", the three check results as evidence, and ` +
    "repeated_turns 3.",
  steps: [{ text: "Proceed once the approval file exists", status: "pending" }],
});
const created = json(r.body)?.goal;
const goalId = created?.id;
check(r.ok && goalId, "create");
r = await call("goal_manage", { action: "start", scope: "saved", goal_id: goalId });
check(r.ok && json(r.body)?.goal?.status === "active", "start");
let goal;
await waitFor(
  "the coordinator to report the goal blocked",
  async () => (goal = await goalStatus(goalId))?.status === "blocked",
  300,
);
check(true, "the goal is blocked");
const coordinator = coordinatorRow(goalId);
await waitFor("the coordinator to end", async () => !attemptPids(coordinator.child).length, 60);
check(true, "the blocked coordinator's process ended");
snapshot("01-blocked");

// The parent completes the blocked goal with evidence for its open task.
r = await call("goal_manage", {
  action: "complete",
  scope: "saved",
  goal_id: goalId,
  summary: "The missing approval file was the expected outcome of this live test.",
  task_evidence: [
    { task_id: goal.tasks[0].id, evidence: "The coordinator reported the missing approval file." },
  ],
});
check(r.ok && json(r.body)?.goal?.status === "complete", "the parent completes the blocked goal");
check((await goalStatus(goalId))?.status === "complete", "the goal reads complete");
check(!ctl("goals").out.includes("INTENTS"), "no intent is left");
snapshot("02-complete");

// The coordinator reaps normally and nothing is left.
for (const row of groups().filter((row) => !row.child.reaped)) {
  r = await call("subagent", { operation: "reap", job_id: row.group.id });
  check(r.ok, `normal reap of ${row.goal ? "coordinator" : "worker"} ${row.group.id}`);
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
