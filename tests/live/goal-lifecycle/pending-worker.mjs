#!/usr/bin/env node
// A parallel launch of five workers leaves the fifth pending behind the four-worker limit.
// A prompt to it is held and reaches it with its task (#355), and a pending worker does not
// block the worktree reap of an unrelated finished worker (#354).
// Usage: pending-worker.mjs SOURCE_CHECKOUT LABEL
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
if (!source || !label) throw new Error("usage: pending-worker.mjs SOURCE LABEL");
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

// 1. A finished worker in its own worktree, to reap later.
let r = await call("subagent", {
  task: "Run the bash command `echo tree-done` and report its output. Change no files.",
  acceptance: ["The output tree-done is reported"],
  background: true,
  worktree: true,
});
check(r.ok, "launch a worker in its own worktree");
const treeJob = groups().find((row) => row.child.spec?.worktreeInfo)?.group.id;
check(treeJob, "that worker has a worktree");
await waitFor(
  "the worktree worker to finish",
  async () => groups().some((row) => row.group.id === treeJob && row.child.state === "completed"),
  300,
);
check(true, "the worktree worker finished");

// 2. Five parallel workers; the fifth waits for a free slot.
const slow = (n) => ({
  task:
    `Run the bash command \`sleep 90 && echo slot-${n}\` with timeout 200 and report its ` +
    "output. Change no files. Also follow any later instruction from the parent.",
  acceptance: [`The output slot-${n} is reported`],
});
r = await call("subagent", { tasks: [1, 2, 3, 4, 5].map(slow), background: true });
check(r.ok, "launch five parallel workers");
const parallel = () => groups().filter((row) => row.group.mode === "parallel");
await waitFor(
  "four running and one pending",
  async () => {
    const states = parallel().map((row) => row.child.state);
    return states.filter((state) => state === "running").length === 4 && states.includes("pending");
  },
  180,
);
const pending = parallel().find((row) => row.child.state === "pending").child;
check(true, `the fifth worker is pending (${pending.childId})`);

// 3. Reaping the unrelated worktree worker works while one is pending (#354).
check(
  parallel().some((row) => row.child.childId === pending.childId && row.child.state === "pending"),
  "the fifth worker is still pending",
);
// Coordinators clean up their worktree on reap; cleanup_worktree takes the same path.
r = await call("subagent", { operation: "reap", job_id: treeJob, cleanup_worktree: true });
check(r.ok, "reap with worktree cleanup succeeds while a worker is pending");

// 4. A prompt to the pending worker is held (#355).
r = await call("subagent", {
  operation: "prompt",
  child_id: pending.childId,
  message: "Also run the bash command `echo held-ok` and include its output in your report.",
});
check(r.ok && /hasn't started yet/.test(r.body), "the prompt to the pending worker is held");

// 5. The held prompt reached the fifth worker with its task.
await waitFor(
  "the parallel workers to finish",
  async () => parallel().every((row) => ["completed", "failed"].includes(row.child.state)),
  600,
);
const fifth = parallel().find((row) => row.child.childId === pending.childId).child;
check(fifth.state === "completed", "the fifth worker completed");
const session = readFileSync(join(fifth.directory, "session.jsonl"), "utf8");
check(/held-ok/.test(session), "its session got the held instruction and ran it");

// 6. Clean up.
const leftJobs = new Set(
  groups()
    .filter((entry) => !entry.child.reaped)
    .map((e) => e.group.id),
);
for (const jobId of leftJobs) {
  r = await call("subagent", { operation: "reap", job_id: jobId });
  log(`reap ${jobId}: ${r.head}`);
}
await sleep(5000);
const unreaped = groups().filter((row) => !row.child.reaped);
check(unreaped.length === 0, `every job is reaped (${unreaped.length} left)`);
const stray = procs();
check(
  stray.length === 0,
  `no stray processes (${stray.map((row) => row.pid + " " + row.name).join(", ") || "none"})`,
);
snapshot("end");
ctl("stop");
log("PASS");
