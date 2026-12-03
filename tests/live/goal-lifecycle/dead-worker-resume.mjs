#!/usr/bin/env node
// A finished worker in its own worktree is killed with SIGKILL. Resuming its task must start a
// new attempt in the same worktree, and that attempt must run the follow-up.
// Usage: dead-worker-resume.mjs SOURCE_CHECKOUT LABEL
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
if (!source || !label) throw new Error("usage: dead-worker-resume.mjs SOURCE LABEL");
const evidence = join(process.env.E2E_EVIDENCE_DIR ?? join(tmpdir(), "pae-goal-lifecycle"), label);
mkdirSync(evidence, { recursive: true });
const logFile = join(evidence, "dead-worker-resume.log");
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

await sleep(25000);
ctl("cmd", "/subagent-provider claude-bridge");
await sleep(3000);
const repo = join(root, "repo");

// 1. A background worker in its own worktree finishes. It stays up for its grace period.
let r = await call("subagent", {
  task: "Run the bash command `echo first-295` and report its output. Change no files.",
  acceptance: ["The output first-295 is reported"],
  background: true,
  worktree: true,
  cwd: repo,
});
const jobId = r.body.match(/job_id=(subagent-job-[0-9a-f]{24})/)?.[1];
check(r.ok && jobId, "launch a background worker in a worktree");
const first = () => groups().find((row) => row.group.id === jobId);
await waitFor("the worker to finish", () => first()?.child.state === "completed", 300);
const firstChild = first().child.childId;
const taskId = first().child.taskId;
const worktree = first().child.spec.worktreeInfo?.path;
check(!!worktree, `the worker ran in a worktree (${worktree})`);
const pids = pidsOf(firstChild);
check(pids.length > 0, "the finished worker is still up");
snapshot("01-finished");

// 2. Its process dies without warning.
for (const pid of pids) {
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
}
await waitFor("the worker's processes to end", () => pidsOf(firstChild).length === 0, 30);
check(true, "the worker was killed with SIGKILL");

// 3. Resuming its task starts a new attempt in the same worktree.
r = await call("subagent", {
  operation: "resume",
  task_id: taskId,
  message: "Now run `echo second-295` and report its output. Change no files.",
});
check(r.ok, "resume of the killed worker's task is accepted");
await waitFor(
  "the new attempt to finish",
  () =>
    taskRows(taskId).some((row) => (row.child.attempt ?? 1) > 1 && row.child.state === "completed"),
  300,
);
const second = taskRows(taskId).at(-1);
check(second.child.spec.worktreeInfo?.path === worktree, "the new attempt uses the same worktree");
r = await call("subagent", { operation: "result", job_id: second.group.id });
check(r.ok && /second-295/.test(r.body), "the new attempt ran the follow-up");
snapshot("02-resumed");

// 4. Both attempts reap and nothing is left behind.
for (const row of taskRows(taskId).filter((row) => !row.child.reaped)) {
  r = await call("subagent", { operation: "reap", job_id: row.group.id });
  check(r.ok, `reap of attempt ${row.child.attempt ?? 1} (${row.child.state})`);
}
await sleep(3000);
const unreaped = groups().filter((row) => !row.child.reaped);
check(unreaped.length === 0, `every job is reaped (${unreaped.length} left)`);
const stray = procs();
check(
  stray.length === 0,
  `no stray processes (${stray.map((row) => row.pid + " " + row.name).join(", ") || "none"})`,
);
snapshot("03-end");
log("PASS");
ctl("stop");
