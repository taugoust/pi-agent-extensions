#!/usr/bin/env node
// A Goal coordinator waits on its own background job with goal_wait. While it waits, the parent
// must not get a "Background subagent finished" notice for it.
// Usage: goal-wait-notice.mjs SOURCE_CHECKOUT LABEL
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
if (!source || !label) throw new Error("usage: goal-wait-notice.mjs SOURCE LABEL");
const evidence = join(process.env.E2E_EVIDENCE_DIR ?? join(tmpdir(), "pae-goal-lifecycle"), label);
mkdirSync(evidence, { recursive: true });
const logFile = join(evidence, "goal-wait-notice.log");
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
/** How the worker's latest model turn ended. */
function lastStopReason(childId) {
  const row = groups().find((item) => item.child.childId === childId);
  const manifest = json(readFileSync(join(row.child.directory, "manifest.json"), "utf8"));
  return readFileSync(manifest.sessionFile, "utf8")
    .split("\n")
    .map(json)
    .filter((entry) => entry?.message?.role === "assistant")
    .at(-1)?.message.stopReason;
}
// Wake notices the parent received, from its own session files.
function finishedNotices() {
  const dir = join(root, "sessions");
  return (existsSync(dir) ? readdirSync(dir) : [])
    .filter((name) => name.endsWith(".jsonl"))
    .flatMap((name) => readFileSync(join(dir, name), "utf8").split("\n").map(json))
    .filter((entry) => entry?.type === "custom_message")
    .filter((entry) => String(entry.content ?? "").startsWith("Background subagent finished"));
}
/** Finished notices that name this worker. */
function noticesFor(childId) {
  return finishedNotices().filter((entry) =>
    (entry.details?.updates ?? []).some((update) => update.child_id === childId),
  );
}

await sleep(25000);
ctl("cmd", "/subagent-provider claude-bridge");
await sleep(3000);

// 1. The coordinator starts a background job and waits on it with goal_wait.
let r = await call("goal_manage", {
  action: "create",
  scope: "saved",
  objective:
    "Test fixture. Do not delegate. Start one background job with background_job that runs " +
    "`sleep 90; echo done-258 > done-258.txt`. Do not poll it. Call goal_wait and let the job's " +
    "completion notification wake you, then check done-258.txt and complete the goal.",
  steps: [{ text: "Wait for the sleep 90 job, then check done-258.txt", status: "pending" }],
});
const goalId = json(r.body)?.goal?.id;
check(r.ok && goalId, "create the Goal");
r = await call("goal_manage", { action: "start", scope: "saved", goal_id: goalId });
check(r.ok && json(r.body)?.goal?.status === "active", "start it");
const job = /^sleep 90\b/;
await waitFor("the coordinator's background job", () => !!sleeper(job), 300);
const coordinator = coordinatorRows(goalId)[0].child.childId;
await waitFor(
  "the coordinator's turn to end while its job runs",
  () => workerState(coordinator)?.active === false && !!sleeper(job),
  120,
);
check(true, "the coordinator waits on its job");
log(`the waiting turn ended with stop reason ${lastStopReason(coordinator)}`);
// The parent polls every few seconds and batches wakes for up to 15 s.
await sleep(30000);
check(!!sleeper(job), "the job still runs");
check(
  finishedNotices().length === 0,
  `the waiting coordinator is not reported finished (${finishedNotices().length} notices)`,
);
snapshot("01-waiting");

// 2. The job ends and wakes the coordinator, which completes the Goal.
await waitFor(
  "the goal to complete",
  async () => {
    const status = await call(
      "goal_manage",
      { action: "status", scope: "saved", goal_id: goalId },
      60,
    );
    return json(status.body)?.goal?.status === "complete";
  },
  400,
);
check(true, "the Goal completed after its job ended");
// A coordinator is never reaped on its own, so its notice must not say it is.
await waitFor("the coordinator's finished notice", () => noticesFor(coordinator).length > 0, 60);
const notice = noticesFor(coordinator).at(-1);
const update = notice.details.updates.find((item) => item.child_id === coordinator);
check(
  update.auto_reap !== true && !/reaped on its own/.test(String(notice.content)),
  "the coordinator's finished notice asks for an explicit reap",
);
snapshot("02-complete");
for (const row of coordinatorRows(goalId).filter((row) => !row.child.reaped)) {
  r = await call("subagent", { operation: "reap", job_id: row.group.id });
  check(r.ok, `reap of coordinator attempt ${row.child.attempt ?? 1}`);
}
await sleep(3000);
const stray = procs();
check(
  stray.length === 0,
  `no stray processes (${stray.map((row) => row.pid + " " + row.cmd).join(", ") || "none"})`,
);
log("PASS");
ctl("stop");
