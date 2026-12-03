#!/usr/bin/env node
// #304: goal_manage results must show the user a short summary, not raw JSON.
// Usage: goal-manage-view.mjs SOURCE_CHECKOUT LABEL
// Creates a saved goal and a paused current goal on the scripted parent, reads them with
// goal_manage, and checks the parent pane after each call. No coordinator is started.
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const here = new URL(".", import.meta.url).pathname;
const [source, label] = process.argv.slice(2);
if (!source || !label) throw new Error("usage: goal-manage-view.mjs SOURCE LABEL");
const evidence = join(process.env.E2E_EVIDENCE_DIR ?? join(tmpdir(), "pae-goal-lifecycle"), label);
mkdirSync(evidence, { recursive: true });
const logFile = join(evidence, "view.log");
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
function json(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
let failed = false;
function check(condition, message) {
  log(`${condition ? "ok  " : "FAIL"} ${message}`);
  if (!condition) failed = true;
}
/** Issues one call and keeps the pane from that call's prompt onwards. */
async function call(name, tool, args) {
  const { status, out } = ctl("call", tool, JSON.stringify(args), "60");
  const [head, ...rest] = out.split("\n");
  log(`${head}  ${JSON.stringify(args).slice(0, 140)}`);
  await sleep(1500);
  const pane = ctl("screen").out;
  const screen = pane.slice(pane.lastIndexOf("E2E-FILE"));
  writeFileSync(join(evidence, `${name}.screen.txt`), screen);
  log(`pane after ${name}:\n${screen.trimEnd()}`);
  return { ok: status === 0, body: rest.join("\n"), screen };
}
/** The pane shows the summary and none of the machine fields. */
function readable(name, screen, objective, done) {
  const flat = screen.replace(/\s+/g, " ");
  check(flat.includes(objective), `${name}: the pane shows the objective`);
  check(flat.includes(done), `${name}: the pane shows ${done} tasks done`);
  for (const field of ['"revision"', '"policyRevision"', '"tasks"', '"scope"'])
    check(!screen.includes(field), `${name}: the pane hides ${field}`);
}

await sleep(25000);
const savedObjective = "Saved view fixture";
let r = await call("saved-create", "goal_manage", {
  action: "create",
  scope: "saved",
  objective: savedObjective,
  steps: [
    { text: "First step", status: "completed" },
    { text: "Second step", status: "pending" },
  ],
});
const goalId = json(r.body)?.goal?.id;
check(r.ok && goalId, "saved create returns the goal id to the model");
r = await call("saved-status", "goal_manage", {
  action: "status",
  scope: "saved",
  goal_id: goalId,
});
check(json(r.body)?.goal?.revision !== undefined, "saved status keeps JSON for the model");
readable("saved-status", r.screen, savedObjective, "1 of 2");
r = await call("saved-list", "goal_manage", { action: "list", scope: "saved" });
check(json(r.body)?.goals?.length === 1, "saved list keeps JSON for the model");
readable("saved-list", r.screen, savedObjective, "1 of 2");

const currentObjective = "Current view fixture";
r = await call("current-create", "update_progress", {
  action: "create",
  objective: currentObjective,
  start: false,
  steps: [{ text: "Only step", status: "pending" }],
});
check(r.ok, "current paused goal created");
r = await call("current-status", "goal_manage", { action: "status" });
check(json(r.body)?.revision !== undefined, "current status keeps JSON for the model");
readable("current-status", r.screen, currentObjective, "0 of 1");

ctl("stop");
log(failed ? "FAIL" : "PASS");
process.exitCode = failed ? 1 : 0;
