#!/usr/bin/env node
// A worker command that leaves the worker's process group, like `timeout`, ends when its
// worker is stopped and reaped. Pausing the goal stops the worker mid-command.
// Usage: escaped-command.mjs SOURCE_CHECKOUT LABEL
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
if (!source || !label) throw new Error("usage: escaped-command.mjs SOURCE LABEL");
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
// The escaped command and its sleep, wherever they run.
function escapedCommand() {
  return procs().filter((row) => /^(timeout 200 )?sleep 150\b/.test(row.cmd.trim()));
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
    "Test fixture. Only delegate, never do the work yourself. A worker runs exactly this " +
    "bash command in the foreground and reports: timeout 200 sleep 150. Then complete the goal.",
  steps: [{ text: "A worker runs timeout 200 sleep 150 and reports", status: "pending" }],
});
const goalId = json(r.body)?.goal?.id;
check(r.ok && goalId, "create");
r = await call("goal_manage", { action: "start", scope: "saved", goal_id: goalId });
check(r.ok && json(r.body)?.goal?.status === "active", "start");
await waitFor("the worker command", () => escapedCommand().length > 0, 300);
const started = Date.now();
snapshot("01-running");
r = await call("goal_manage", { action: "pause", scope: "saved", goal_id: goalId });
check(r.ok && json(r.body)?.goal?.status === "paused", "pause while the command runs");
const coordinator = coordinatorRow(goalId).child;
await waitFor(
  "the coordinator to end",
  () => procs().every((row) => row.child !== coordinator.childId),
  60,
);
check(true, "pause ends the coordinator");
const workersReaped = () => groups().every((row) => row.goal || row.child.reaped);
await waitFor("the stopped workers to be reaped", workersReaped, 60);
check(true, "the stopped workers are reaped");
await sleep(3000);
snapshot("02-reaped");
const left = escapedCommand();
check(Date.now() - started < 140_000, "the check ran while the command would still be sleeping");
const leftText = left.map((row) => `${row.pid} ${row.cmd.trim()}`).join(", ");
check(left.length === 0, `no worker command is left (${leftText || "none"})`);
ctl("stop");
log("PASS");
