#!/usr/bin/env node
// A worker finishes while its parent Pi is down, then its own process ends. When the
// parent comes back, the worker must count as completed with its report, not lost.
// Usage: parent-away.mjs SOURCE_CHECKOUT LABEL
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
if (!source || !label) throw new Error("usage: parent-away.mjs SOURCE LABEL");
const evidence = join(process.env.E2E_EVIDENCE_DIR ?? join(tmpdir(), "pae-goal-lifecycle"), label);
mkdirSync(evidence, { recursive: true });
const logFile = join(evidence, "sequence.log");
const log = (line) => {
  const text = `${new Date().toISOString().slice(11, 19)} ${line}`;
  console.log(text);
  appendFileSync(logFile, text + "\n");
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Keep the finished worker up, so the test decides when it ends.
process.env.PI_SUBAGENT_FINISHED_EXIT_MS = "3600000";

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
    await sleep(5000);
  }
  fail(`timed out after ${seconds}s waiting for ${what}`);
}

function workerPids(childId) {
  return procs()
    .filter((row) => row.child === childId)
    .map((row) => row.pid);
}
function parentPid() {
  const rows = ctl("procs")
    .out.split("\n")
    .map(json)
    .filter((row) => row?.child === "parent" && /^pi\b/.test(row.cmd.trim()));
  return rows[0]?.pid;
}
function parentSession() {
  const files = execFileSync("find", [join(root, "sessions"), "-name", "*.jsonl"], {
    encoding: "utf8",
  })
    .trim()
    .split("\n")
    .filter(Boolean);
  return files[0];
}
function workerState(child) {
  const file = join(child.directory, "state.json");
  return existsSync(file) ? json(readFileSync(file, "utf8")) : undefined;
}

await sleep(25000);
ctl("cmd", "/subagent-provider claude-bridge");
await sleep(3000);

let r = await call("subagent", {
  task: "Run the bash command `sleep 40 && echo away-done` and report its output. Change no files.",
  acceptance: ["The output away-done is reported"],
  background: true,
});
check(r.ok, "launch a background worker");
const row = groups()[0];
check(row, "the worker has a group");
const jobId = row.group.id;
const session = parentSession();
check(session, "the parent has a session file");

// 1. The parent goes away while the worker runs. It sends the worker its task just after
// launch, so wait until the worker is working.
await waitFor("the worker to start its task", async () => workerState(row.child)?.active, 120);
const pid = parentPid();
check(pid, "found the parent Pi process");
spawnSync("kill", ["-KILL", String(pid)]);
await sleep(3000);
check(!parentPid(), "the parent Pi is gone");

// 2. The worker finishes on its own, then its process ends too.
await waitFor(
  "the worker to settle",
  async () => {
    const state = workerState(row.child);
    return state?.phase === "settled" && state.active === false && state.lastReport;
  },
  400,
);
check(true, "the worker settled with a saved report while the parent was away");
spawnSync("kill", ["-KILL", ...workerPids(row.child.childId).map(String)]);
await sleep(3000);
check(workerPids(row.child.childId).length === 0, "the worker's process has ended");
snapshot("01-away");

// 3. The parent comes back on the same session.
const pi = process.env.E2E_PI_BIN;
execFileSync("tmux", [
  "-S",
  join(root, "tmux.sock"),
  "respawn-pane",
  "-k",
  "-t",
  "e2e",
  "-c",
  join(root, "repo"),
  `${pi} -e ${join(root, "e2e-driver.ts")} --session ${session}; echo PI-EXITED $?; sleep 86400`,
]);
await sleep(30000);
check(parentPid(), "the parent Pi is back");
r = await call("subagent", { operation: "status", job_id: jobId });
check(r.ok, "status of the worker's job");
const after = groups().find((entry) => entry.group.id === jobId)?.child;
check(
  after?.state === "completed",
  `the worker counts as completed (state ${after?.state}, error ${after?.error ?? "none"})`,
);
r = await call("subagent", { operation: "result", job_id: jobId });
check(r.ok && /away-done/.test(r.body), "its report is readable and has the output");

// 4. It reaps normally and nothing is left.
r = await call("subagent", { operation: "reap", job_id: jobId });
check(r.ok, "normal reap");
await sleep(3000);
const unreaped = groups().filter((entry) => !entry.child.reaped);
check(unreaped.length === 0, `every job is reaped (${unreaped.length} left)`);
const stray = procs();
check(
  stray.length === 0,
  `no stray processes (${stray.map((entry) => entry.pid + " " + entry.name).join(", ") || "none"})`,
);
snapshot("02-end");
ctl("stop");
log("PASS");
