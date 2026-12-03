#!/usr/bin/env node
// The Goal interface as a user meets it: a real haiku parent gets plain prompts and /goal
// commands, and every check reads the result from disk, never from the model's wording.
// Usage: interface.mjs SOURCE_CHECKOUT LABEL
// Scenarios run in order. A failed scenario is recorded and the next one still runs.
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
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
if (!source || !label) throw new Error("usage: interface.mjs SOURCE LABEL");
const evidence = join(process.env.E2E_EVIDENCE_DIR ?? join(tmpdir(), "pae-goal-interface"), label);
mkdirSync(evidence, { recursive: true });
const logFile = join(evidence, "interface.log");
const log = (line) => {
  const text = `${new Date().toISOString().slice(11, 19)} ${line}`;
  console.log(text);
  appendFileSync(logFile, text + "\n");
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
process.env.E2E_PARENT_MODEL ??= "claude-bridge/claude-haiku-5-5";

const root = execFileSync("bash", [join(here, "setup.sh"), source], { encoding: "utf8" }).trim();
const repo = join(root, "repo");
writeFileSync(join(evidence, "root"), root + "\n");
log(`root ${root} parent ${process.env.E2E_PARENT_MODEL} source ${source}`);

class ScenarioFailure extends Error {}

function ctl(...args) {
  const result = spawnSync("node", [join(here, "ctl.mjs"), root, ...args], { encoding: "utf8" });
  return (result.stdout ?? "") + (result.stderr ?? "");
}
function json(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
function check(condition, message) {
  if (!condition) throw new ScenarioFailure(message);
  log(`ok   ${message}`);
}
function tmux(...args) {
  return execFileSync("tmux", ["-S", join(root, "tmux.sock"), ...args], { encoding: "utf8" });
}
// The text still waiting in the editor, between the two rules above the footer.
function editorText() {
  const lines = tmux("capture-pane", "-p", "-t", "e2e").split("\n");
  const rules = lines.flatMap((line, index) => (/^─{20,}/.test(line) ? [index] : []));
  if (rules.length < 2) return "";
  return lines
    .slice(rules.at(-2) + 1, rules.at(-1))
    .join("")
    .trim();
}
// Enter can first accept an autocomplete suggestion, so press it until the editor is empty.
// Never send Escape, because the editor uses vi keys.
async function type(text) {
  tmux("send-keys", "-t", "e2e", "-l", text);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await sleep(700);
    tmux("send-keys", "-t", "e2e", "Enter");
    await sleep(700);
    if (!editorText()) return;
  }
  throw new ScenarioFailure(`the editor kept the input: ${editorText().slice(0, 80)}`);
}

// The parent's session is the first session file; workers keep theirs elsewhere.
let parentSession;
function sessionEntries() {
  if (!parentSession) {
    const files = [];
    const walk = (path) => {
      for (const name of readdirSync(path)) {
        const full = join(path, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (name.endsWith(".jsonl")) files.push(full);
      }
    };
    walk(join(root, "sessions"));
    files.sort((a, b) => statSync(a).birthtimeMs - statSync(b).birthtimeMs);
    parentSession = files[0];
    if (!parentSession) return [];
  }
  return readFileSync(parentSession, "utf8").split("\n").map(json).filter(Boolean);
}
function messages(since = 0) {
  return sessionEntries()
    .slice(since)
    .filter((entry) => entry.type === "message")
    .map((entry) => entry.message);
}
function toolCalls(since) {
  return messages(since)
    .filter((message) => message.role === "assistant")
    .flatMap((message) => (message.content ?? []).filter((part) => part.type === "toolCall"));
}
function toolErrors(since) {
  return messages(since).filter((message) => message.role === "toolResult" && message.isError);
}
function goalStates(since = 0) {
  return sessionEntries()
    .slice(since)
    .filter((item) => item.type === "custom" && item.customType === "goal-state")
    .map((item) => item.data?.goal ?? null);
}
// A completed goal is cleared right after, so look for a complete state since the mark.
function completedSince(mark) {
  return goalStates(mark).find((goal) => goal?.status === "complete");
}
function currentGoal() {
  const entry = sessionEntries()
    .filter((item) => item.type === "custom" && item.customType === "goal-state")
    .pop();
  return entry?.data?.goal ?? null;
}
function savedGoals() {
  const dir = join(root, "goals");
  return (existsSync(dir) ? readdirSync(dir) : [])
    .filter((name) => name.endsWith(".json"))
    .flatMap((name) => {
      const data = json(readFileSync(join(dir, name), "utf8"));
      return data?.registry?.entries ?? data?.entries ?? [];
    });
}
function intents() {
  const dir = join(root, "goals");
  return (existsSync(dir) ? readdirSync(dir) : []).filter((name) => name.endsWith(".intent"));
}
function groups() {
  const rows = [];
  for (const kind of ["groups", "headless-groups"]) {
    const dir = join(root, "tui", kind);
    for (const name of existsSync(dir) ? readdirSync(dir) : []) {
      const group = json(readFileSync(join(dir, name), "utf8"));
      for (const child of group?.children ?? []) rows.push({ group, child });
    }
  }
  return rows;
}
function procs() {
  return ctl("procs").split("\n").map(json).filter(Boolean);
}
function childProcs() {
  return procs().filter((row) => row.child !== "parent");
}
function running(pattern) {
  return procs().some((row) => pattern.test(row.cmd.trim()));
}
function file(name) {
  const path = join(repo, name);
  return existsSync(path) ? readFileSync(path, "utf8").trim() : undefined;
}
// Idle means no tool call is waiting for its result. A turn that ends in goal_complete has
// no closing assistant text, so do not wait for one.
function idle() {
  const all = messages();
  // Only the latest assistant message can still be waiting on a tool. An aborted turn can leave
  // an older sibling call without a recorded result.
  const last = all.findLastIndex((message) => message.role === "assistant");
  if (last < 0) return true;
  const pending = new Set(
    (all[last].content ?? []).filter((part) => part.type === "toolCall").map((part) => part.id),
  );
  for (const message of all.slice(last))
    if (message.role === "toolResult") pending.delete(message.toolCallId);
  return pending.size === 0 || all[last].stopReason === "aborted";
}
async function waitFor(what, predicate, seconds) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(3000);
  }
  throw new ScenarioFailure(`timed out after ${seconds}s waiting for ${what}`);
}
async function settle(seconds = 300) {
  // Quiet for 10 seconds in a row, so a wake or follow-up turn is not mistaken for the end.
  let since;
  let seen = -1;
  await waitFor(
    "the parent to go idle",
    () => {
      const count = sessionEntries().length;
      if (!idle() || count !== seen) since = undefined;
      seen = count;
      since ??= Date.now();
      return Date.now() - since >= 10_000;
    },
    seconds,
  );
}
async function say(text) {
  log(`> ${text}`);
  const mark = sessionEntries().length;
  await type(text);
  return mark;
}
function reportErrors(mark, scenario) {
  for (const error of toolErrors(mark)) {
    const text = (error.content ?? []).map((part) => part.text ?? "").join("");
    log(`note ${scenario}: ${error.toolName} returned an error: ${text.slice(0, 300)}`);
  }
}

const results = [];
async function scenario(name, body) {
  log(`=== ${name}`);
  const mark = sessionEntries().length;
  try {
    await body();
    results.push({ name, ok: true });
    log(`PASS ${name}`);
  } catch (error) {
    const message = error instanceof ScenarioFailure ? error.message : String(error?.stack);
    results.push({ name, ok: false, message });
    log(`FAIL ${name}: ${message}`);
    for (const what of ["goals", "groups", "procs", "screen"])
      writeFileSync(join(evidence, `${name.replace(/\W+/g, "-")}-${what}.txt`), ctl(what));
    // Leave a clean slate for the next scenario.
    if (currentGoal()?.status && currentGoal().status !== "complete")
      await type("/goal clear").catch(() => {});
    await sleep(5000);
    await settle(120).catch(() => {});
  } finally {
    reportErrors(mark, name);
  }
}

await sleep(25000);
await type("/subagent-provider claude-bridge");
await sleep(3000);

await scenario("current goal runs to completion", async () => {
  const mark = await say(
    "/goal Create one.txt, two.txt and three.txt in the current directory, each containing " +
      "its own file name. Track each file as its own task.",
  );
  await waitFor("the goal to complete", () => completedSince(mark), 300);
  for (const name of ["one.txt", "two.txt", "three.txt"])
    check(file(name)?.includes(name), `${name} has its name`);
  const tasks = completedSince(mark).tasks ?? [];
  check(tasks.length >= 3, `the goal has ${tasks.length} tasks`);
  check(
    tasks.every((task) => task.status === "completed"),
    "every task is completed",
  );
  const names = toolCalls(mark).map((call) => call.name);
  check(names.includes("goal_complete"), "the model completed it with goal_complete");
  await settle();
});

await scenario("pause stops a goal and resume finishes it", async () => {
  const mark = await say(
    "/goal First run the bash command `sleep 45` with a timeout of 120. After it returns, " +
      "create after-pause.txt containing done.",
  );
  await waitFor("sleep 45 to run", () => running(/^sleep 45\b/), 120);
  await type("/goal pause");
  await waitFor("the goal to pause", () => currentGoal()?.status === "paused", 30);
  check(true, "the goal is paused");
  await settle(120);
  await sleep(20000);
  check(file("after-pause.txt") === undefined, "nothing more happens while paused");
  check(currentGoal()?.status === "paused", "the goal stays paused");
  await type("/goal resume");
  await waitFor("the goal to complete", () => completedSince(mark), 300);
  check(file("after-pause.txt") === "done", "after-pause.txt is written after resume");
  await settle();
});

await scenario("goal_wait sleeps until a background job finishes", async () => {
  const mark = await say(
    "/goal Start a background job that runs `sleep 20; echo waited > waited.txt`. Do not " +
      "poll it. Call goal_wait and let its completion notification wake you, then check " +
      "waited.txt and complete the goal.",
  );
  let sawWaiting = false;
  await waitFor(
    "the goal to complete",
    () => {
      sawWaiting ||= Boolean(currentGoal()?.waiting);
      return completedSince(mark);
    },
    300,
  );
  check(file("waited.txt") === "waited", "the job wrote waited.txt");
  const names = toolCalls(mark).map((call) => call.name);
  check(names.includes("goal_wait"), "the model called goal_wait");
  check(sawWaiting, "the goal was recorded as waiting");
  await settle();
});

await scenario("clear drops a running goal", async () => {
  await say(
    "/goal Run the bash command `sleep 40` with a timeout of 120, then create cleared.txt.",
  );
  await waitFor("sleep 40 to run", () => running(/^sleep 40\b/), 120);
  await type("/goal clear");
  await waitFor(
    "the goal to clear",
    () => {
      const goal = currentGoal();
      return goal === null || goal.status === "cleared";
    },
    30,
  );
  check(true, "the goal is cleared");
  await settle(120);
  await sleep(15000);
  check(file("cleared.txt") === undefined, "nothing more happens after clear");
});

let savedId;
await scenario("saved goal through plain prompts", async () => {
  await say(
    "Create a saved goal, not a current goal, with the objective: A worker runs the bash " +
      "command `sleep 40` with a timeout of 120, then creates saved.txt containing saved. " +
      "Give it one step. Then start it.",
  );
  await waitFor("a started saved goal", () => savedGoals().some((goal) => goal.child), 180);
  savedId = savedGoals().find((goal) => goal.child).id;
  check(true, `saved goal ${savedId.slice(0, 8)} started`);
  await waitFor("its worker to run sleep 40", () => running(/^sleep 40\b/), 240);
  await settle(120);

  await say("Pause that saved goal.");
  const saved = () => savedGoals().find((goal) => goal.id === savedId);
  await waitFor("the saved goal to pause", () => saved()?.status === "paused", 120);
  check(true, "the saved goal is paused");
  const coordinator = () => saved()?.child?.childId;
  await waitFor(
    "the coordinator process to exit",
    () => !childProcs().some((row) => row.child === coordinator()),
    30,
  );
  check(true, "the paused coordinator's process exited");
  await settle(120);

  await say("Resume it.");
  // The goals file is only written when the parent observes the coordinator, as list does.
  const coordinatorState = () => groups().find((row) => row.child.childId === coordinator());
  await waitFor(
    "the resumed coordinator to finish",
    () => coordinatorState()?.child.state === "completed",
    480,
  );
  check(file("saved.txt") === "saved", "saved.txt is written");
  await settle();

  const mark = await say("List my saved goals with their status.");
  await settle();
  check(
    toolCalls(mark).some(
      (call) => call.name === "goal_manage" && call.arguments?.action === "list",
    ),
    "the model listed saved goals",
  );
  check(saved()?.status === "complete", `the saved goal is complete (${saved()?.status})`);

  await say("Reap the finished coordinator and every worker it left.");
  await settle();
  const left = groups().filter((row) => !row.child.reaped && !row.group.reaped);
  check(left.length === 0, `every subagent is reaped (${left.length} left)`);
});

await scenario("saved goal create, update and delete", async () => {
  const before = new Set(savedGoals().map((goal) => goal.id));
  await say(
    "Create a saved goal 'Write notes.md' with two steps, Draft notes and Proofread notes, " +
      "but do not start it.",
  );
  await waitFor("the new saved goal", () => savedGoals().some((goal) => !before.has(goal.id)), 120);
  const id = savedGoals().find((goal) => !before.has(goal.id)).id;
  const notes = () => savedGoals().find((goal) => goal.id === id);
  check(!notes().child, "it is not started");
  check(notes().tasks?.length === 2, `it has ${notes().tasks?.length} steps`);
  await settle();

  await say("Add a third step to it: Publish notes.");
  await waitFor("the third step", () => notes()?.tasks?.length === 3, 120);
  check(true, "the step was added");
  await settle();

  await say("Now delete that notes goal.");
  await waitFor("the goal to be deleted", () => !notes() || notes().status === "cleared", 120);
  check(true, "the goal is deleted");
  await settle();
});

function sessionFiles(path) {
  if (!existsSync(path)) return [];
  return readdirSync(path).flatMap((name) => {
    const full = join(path, name);
    if (statSync(full).isDirectory()) return sessionFiles(full);
    return name.endsWith(".jsonl") ? [full] : [];
  });
}

await scenario("every model turn is haiku", async () => {
  const models = new Map();
  for (const path of [...sessionFiles(join(root, "sessions")), ...sessionFiles(join(root, "tui"))])
    for (const entry of readFileSync(path, "utf8").split("\n").map(json)) {
      const message = entry?.type === "message" ? entry.message : undefined;
      if (message?.role !== "assistant") continue;
      const model = `${message.provider}/${message.model}`;
      models.set(model, (models.get(model) ?? 0) + 1);
    }
  log(`models ${JSON.stringify(Object.fromEntries(models))}`);
  check(models.size > 0, "the sessions have model turns");
  check(
    [...models.keys()].every((model) => model === process.env.E2E_PARENT_MODEL),
    `every turn used ${process.env.E2E_PARENT_MODEL}`,
  );
});

await scenario("nothing is left behind", async () => {
  check(childProcs().length === 0, `no stray processes (${JSON.stringify(childProcs())})`);
  check(intents().length === 0, `no leftover goal intents (${intents().join(" ")})`);
});

for (const what of ["goals", "groups", "procs"])
  writeFileSync(join(evidence, `final-${what}.txt`), ctl(what));
const failed = results.filter((result) => !result.ok);
log(`${results.length - failed.length}/${results.length} scenarios passed`);
for (const result of failed) log(`  failed: ${result.name}: ${result.message}`);
if (failed.length) {
  log(`Kept state for inspection. Stop it with: node ctl.mjs ${root} stop`);
  process.exit(1);
}
ctl("stop");
log("PASS");
