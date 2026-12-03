#!/usr/bin/env node
// #332: reap a coordinator right after it completes. The saved Goal must still complete.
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
if (!source || !label) throw new Error("usage: reap-after-complete.mjs SOURCE LABEL");
const evidence = join(process.env.E2E_EVIDENCE_DIR ?? join(tmpdir(), "pae-goal-lifecycle"), label);
mkdirSync(evidence, { recursive: true });
const logFile = join(evidence, "reap.log");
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

await sleep(25000);
ctl("cmd", "/subagent-provider claude-bridge");
await sleep(3000);

// Never list or read status before the reap, so the parent has not observed the completion.
async function reapRightAfterCompletion(name, pauseFirst) {
  let r = await call("goal_manage", {
    action: "create",
    scope: "saved",
    objective:
      `Test fixture. Do it yourself, do not delegate. Run the bash command sleep 20, ` +
      `then create ${name}.txt containing done. Then complete the goal.`,
    steps: [{ text: `Create ${name}.txt`, status: "pending" }],
  });
  const goalId = json(r.body)?.goal?.id;
  check(r.ok && goalId, `${name}: create`);
  r = await call("goal_manage", { action: "start", scope: "saved", goal_id: goalId });
  check(r.ok, `${name}: start`);
  if (pauseFirst) {
    await sleep(8000);
    r = await call("goal_manage", { action: "pause", scope: "saved", goal_id: goalId });
    check(r.ok && json(r.body)?.goal?.status === "paused", `${name}: pause`);
    r = await call("goal_manage", { action: "resume", scope: "saved", goal_id: goalId });
    check(r.ok && json(r.body)?.goal?.status === "active", `${name}: resume`);
  }
  await waitFor(
    `${name}: the coordinator to complete`,
    () => {
      return coordinatorRow(goalId)?.child.state === "completed";
    },
    300,
  );
  const row = coordinatorRow(goalId);
  r = await call("subagent", { operation: "reap", job_id: row.group.id });
  check(r.ok, `${name}: reap the completed coordinator at once`);
  snapshot(`${name}-reaped`);
  r = await call("goal_manage", { action: "status", scope: "saved", goal_id: goalId }, 60);
  const goal = json(r.body)?.goal;
  log(`${name}: ${r.body.slice(0, 1500)}`);
  check(goal?.status === "complete", `${name}: the saved goal is complete (${goal?.status})`);
}

await reapRightAfterCompletion("plain", false);
await reapRightAfterCompletion("resumed", true);
snapshot("done");
ctl("stop");
log("PASS");
