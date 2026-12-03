#!/usr/bin/env node
// An active Goal keeps starting turns. When Pi gets SIGHUP, it must still exit instead of
// starting more turns forever.
// Usage: quit-during-goal.mjs SOURCE_CHECKOUT LABEL
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const here = new URL(".", import.meta.url).pathname;
const [source, label] = process.argv.slice(2);
if (!source || !label) throw new Error("usage: quit-during-goal.mjs SOURCE LABEL");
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
function fail(message) {
  log(`FAIL ${message}`);
  writeFileSync(join(evidence, "screen.txt"), ctl("screen").out);
  ctl("stop");
  process.exit(1);
}
function check(condition, message) {
  if (!condition) fail(message);
  log(`ok   ${message}`);
}
function sessionFile() {
  const files = [];
  const walk = (path) => {
    for (const name of readdirSync(path)) {
      const full = join(path, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (name.endsWith(".jsonl")) files.push(full);
    }
  };
  walk(join(root, "sessions"));
  return files[0];
}
function continuations() {
  const file = sessionFile();
  if (!file) return 0;
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.includes('"customType":"goal-continuation"')).length;
}
function parentPid() {
  const row = ctl("procs")
    .out.split("\n")
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return undefined;
      }
    })
    .find((entry) => entry?.child === "parent" && /^pi\b/.test(entry.cmd.trim()));
  return row?.pid;
}
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

await sleep(25000);
const created = ctl(
  "call",
  "update_progress",
  JSON.stringify({
    action: "create",
    objective: "Test fixture. This goal never finishes; keep going.",
    steps: [{ text: "Never finishes", status: "pending" }],
  }),
  "60",
);
log(created.out.split("\n")[0]);
check(created.status === 0, "start a goal");

// 1. The goal keeps starting turns on its own.
const deadline = Date.now() + 120_000;
while (continuations() < 10 && Date.now() < deadline) await sleep(1000);
check(continuations() >= 10, `the goal keeps starting turns (${continuations()})`);

// 2. SIGHUP, as when the terminal or tmux goes away.
const pid = parentPid();
check(pid, "found the parent Pi process");
const before = continuations();
process.kill(pid, "SIGHUP");
let exited = false;
for (let waited = 0; waited < 30_000 && !exited; waited += 500) {
  await sleep(500);
  exited = !alive(pid);
}
const after = continuations() - before;
log(`turns started after SIGHUP: ${after}`);
check(exited, "Pi exits after SIGHUP");
check(after <= 1, "no new turns start once Pi quits");
ctl("stop");
log("PASS");
