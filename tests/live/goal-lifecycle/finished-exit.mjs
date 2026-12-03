#!/usr/bin/env node
// A finished worker ends its process once its report is saved and is then reaped on its own.
// Its completion notice carries its summary, its report stays readable, and a prompt starts
// a new attempt from its session.
// Usage: finished-exit.mjs SOURCE_CHECKOUT LABEL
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
if (!source || !label) throw new Error("usage: finished-exit.mjs SOURCE LABEL");
const evidence = join(process.env.E2E_EVIDENCE_DIR ?? join(tmpdir(), "pae-goal-lifecycle"), label);
mkdirSync(evidence, { recursive: true });
const logFile = join(evidence, "finished-exit.log");
const log = (line) => {
  const text = `${new Date().toISOString().slice(11, 19)} ${line}`;
  console.log(text);
  appendFileSync(logFile, text + "\n");
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A short grace period, so the test sees the worker stay up, then exit.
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
// Completion notices the parent received, from its own session files.
function completionNotices() {
  const dir = join(root, "sessions");
  return (existsSync(dir) ? readdirSync(dir) : [])
    .filter((name) => name.endsWith(".jsonl"))
    .flatMap((name) => readFileSync(join(dir, name), "utf8").split("\n").map(json))
    .filter((entry) => entry?.type === "custom_message")
    .map((entry) => String(entry.content ?? ""))
    .filter((text) => text.startsWith("Background subagent finished"));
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

// 1. A background worker finishes, then its process ends.
let r = await call("subagent", {
  task: "Run the bash command `echo hello-exit` and report its output. Change no files.",
  acceptance: ["The output hello-exit is reported"],
  background: true,
  worktree: false,
  cwd: repo,
});
const jobId = r.body.match(/job_id=(subagent-job-[0-9a-f]{24})/)?.[1];
check(r.ok && jobId, "launch a background worker");
const first = () => groups().find((row) => row.group.id === jobId);
await waitFor("the worker to finish", () => first()?.child.state === "completed", 300);
check(true, "worker completed");
const firstChild = first().child.childId;
const taskId = first().child.taskId;
check(pidsOf(firstChild).length > 0, "the finished worker stays up for its grace period");
await waitFor("the finished worker to exit", () => first()?.child.exited === true, 60);
check(pidsOf(firstChild).length === 0, "the finished worker's process has ended");
check(first().child.state === "completed", "it still counts as completed, not lost");
check(
  completionNotices().some((text) => /hello-exit/.test(text)),
  "the completion notice carries the worker's summary",
);
await waitFor("the finished worker to be reaped on its own", () => first()?.child.reaped, 60);
check(true, "the finished worker was reaped without a reap call");
snapshot("01-exited");

// 2. Its report is still readable.
r = await call("subagent", { operation: "result", job_id: jobId });
check(r.ok && /hello-exit/.test(r.body), "result reads the report after it was reaped");

// 3. A prompt starts a new attempt from the same session.
r = await call("subagent", {
  operation: "prompt",
  child_id: firstChild,
  message: "Now run `echo second-run` and report its output. Change no files.",
});
check(r.ok, "prompt to a reaped worker is accepted");
await waitFor(
  "the new attempt to finish",
  () =>
    taskRows(taskId).some((row) => (row.child.attempt ?? 1) > 1 && row.child.state === "completed"),
  300,
);
const second = taskRows(taskId).at(-1);
r = await call("subagent", { operation: "result", job_id: second.group.id });
check(r.ok && /second-run/.test(r.body), "the new attempt ran the follow-up");
await waitFor("the new attempt to exit", () => taskRows(taskId).at(-1)?.child.exited === true, 60);
check(pidsOf(second.child.childId).length === 0, "the new attempt's process ended too");
await waitFor(
  "the new attempt to be reaped on its own",
  () => taskRows(taskId).at(-1)?.child.reaped,
  60,
);
snapshot("02-resumed");

// 4. Nothing is left behind, and both reports stay readable.
r = await call("subagent", { operation: "result", job_id: jobId });
check(r.ok && /hello-exit/.test(r.body), "the first report is still readable");
r = await call("subagent", { operation: "result", job_id: second.group.id });
check(r.ok && /second-run/.test(r.body), "the second report is still readable");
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
