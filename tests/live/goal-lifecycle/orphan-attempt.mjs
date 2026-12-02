#!/usr/bin/env node
// Eliza case: a paused Goal with an unrecorded later attempt of its coordinator task.
// Usage: sequence.mjs SOURCE_CHECKOUT LABEL
// Env: E2E_RESUME_DELAY_MS (default 3000) delays each resume's first observation,
// like a slow, loaded parent. Stops at the first failed check and keeps all state.
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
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

let r = await call("goal_manage", {
  action: "create",
  scope: "saved",
  objective:
    "Test fixture. Only delegate, never do the work yourself. A worker runs the bash command " +
    "sleep 90 (timeout 200) in the foreground and reports. Reap it, then complete the goal.",
  steps: [{ text: "A worker runs sleep 90 and reports", status: "pending" }],
});
const goalId = json(r.body)?.goal?.id;
check(r.ok && goalId, "create");
r = await call("goal_manage", { action: "start", scope: "saved", goal_id: goalId });
check(r.ok && json(r.body)?.goal?.status === "active", "start");
await waitFor("the sleep worker", () => sleepWorkerRunning(), 300);
r = await call("goal_manage", { action: "pause", scope: "saved", goal_id: goalId });
check(r.ok && json(r.body)?.goal?.status === "paused", "pause while a worker runs");
const recorded = coordinatorRow(goalId).child;
log(`recorded attempt ${recorded.attempt} task ${recorded.taskId}`);
// On eliza the recorded coordinator is gone, so resume must launch a new attempt.
// Pause ends the coordinator. Kill it only if an older build left it running.
const pids = coordinatorPids(goalId);
if (pids.length) spawnSync("kill", ["-KILL", ...pids.map(String)]);
await sleep(5000);
check(coordinatorPids(goalId).length === 0, "the recorded coordinator is gone");

// Make an attempt the Goal never records, like a resume that failed after launching.
let orphan;
{
  const source = coordinatorRow(goalId).group;
  const copy = structuredClone(source);
  copy.id = `subagent-job-${"e".repeat(24)}`;
  copy.cancelled = true;
  const childId = `subagent-child-${"e".repeat(24)}`;
  const directory = join(root, "tui", "workers", "e".repeat(24));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const sourceDir = source.children[0].directory;
  const text = readFileSync(join(sourceDir, "manifest.json"), "utf8")
    .split(sourceDir)
    .join(directory);
  const manifest = json(text);
  copyFileSync(join(sourceDir, "session.jsonl"), join(directory, "session.jsonl"));
  writeFileSync(
    join(directory, "manifest.json"),
    JSON.stringify({
      ...manifest,
      childId,
      groupId: copy.id,
      attempt: recorded.attempt + 1,
      workerEpoch: "e".repeat(32),
    }),
    { mode: 0o600 },
  );
  copy.children = [
    {
      ...source.children[0],
      childId,
      directory,
      attempt: recorded.attempt + 1,
      state: "cancelled",
      reaped: false,
    },
  ];
  writeFileSync(join(root, "tui", "groups", `${copy.id}.json`), JSON.stringify(copy), {
    mode: 0o600,
  });
  orphan = copy.children[0];
}
log(`orphan attempt ${orphan.attempt} state ${coordinatorRow(goalId).child.state}`);
// Eliza's orphans existed when Pi started, so reload the parent to load this one.
ctl("cmd", "/reload");
await sleep(30000);
snapshot("01-orphan");

r = await call("goal_manage", { action: "resume", scope: "saved", goal_id: goalId });
check(r.ok && json(r.body)?.goal?.status === "active", "resume past the orphan attempt");
const resumed = coordinatorRow(goalId).child;
check(resumed.attempt > orphan.attempt, `new attempt ${resumed.attempt} is past the orphan`);
await sleep(15000);
r = await call("goal_manage", { action: "pause", scope: "saved", goal_id: goalId });
check(r.ok && json(r.body)?.goal?.status === "paused", "pause after resume");
r = await call("goal_manage", { action: "resume", scope: "saved", goal_id: goalId });
check(r.ok && json(r.body)?.goal?.status === "active", "second resume");
r = await call("goal_manage", { action: "pause", scope: "saved", goal_id: goalId });
check(r.ok, "final pause");
snapshot("02-done");
ctl("stop");
log("PASS");
