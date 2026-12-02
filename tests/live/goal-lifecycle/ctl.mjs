#!/usr/bin/env node
// Control an isolated parent Pi started by setup.sh.
//   ctl.mjs ROOT call TOOL 'JSON_ARGS' [timeoutSeconds]  issue one tool call, print its result
//   ctl.mjs ROOT cmd '/some-command args'                 type a slash command
//   ctl.mjs ROOT screen                                   print the parent pane
//   ctl.mjs ROOT procs                                    list Pi processes owned by this root
//   ctl.mjs ROOT goals                                    print the parent's saved goals
//   ctl.mjs ROOT groups                                   print subagent groups and children
//   ctl.mjs ROOT stop                                     kill this root's processes and tmux
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [root, action, ...rest] = process.argv.slice(2);
if (!root || !action) throw new Error("usage: ctl.mjs ROOT ACTION ...");
const socket = join(root, "tmux.sock");
const tmux = (...args) => execFileSync("tmux", ["-S", socket, ...args], { encoding: "utf8" });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sessionFile() {
  const dir = join(root, "sessions");
  const files = [];
  const walk = (path) => {
    for (const name of readdirSync(path)) {
      const full = join(path, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (name.endsWith(".jsonl")) files.push(full);
    }
  };
  walk(dir);
  files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  if (!files.length) throw new Error("No parent session file yet");
  return files[0];
}

function entries() {
  let file;
  try {
    file = sessionFile();
  } catch {
    return [];
  }
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function type(text) {
  tmux("send-keys", "-t", "e2e", "-l", text);
  tmux("send-keys", "-t", "e2e", "Enter");
}

function resultText(message) {
  return (message.content ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("");
}

async function call(tool, args, timeoutSeconds) {
  const before = entries().length;
  const dir = join(root, "calls");
  mkdirSync(dir, { recursive: true });
  const number = readdirSync(dir).length + 1;
  writeFileSync(join(dir, `${number}.json`), JSON.stringify({ tool, args }));
  type(`E2E-FILE ${number}`);
  const deadline = Date.now() + timeoutSeconds * 1000;
  while (Date.now() < deadline) {
    await sleep(500);
    const fresh = entries().slice(before);
    const result = fresh.find(
      (entry) =>
        entry.type === "message" &&
        entry.message?.role === "toolResult" &&
        entry.message.toolName === tool,
    );
    if (result) {
      const ms = result.message.durationMs ?? 0;
      const status = result.message.isError ? "ERROR" : "OK";
      console.log(`${status} ${tool} (${Math.round(ms / 100) / 10}s)`);
      console.log(resultText(result.message));
      process.exitCode = result.message.isError ? 2 : 0;
      return;
    }
  }
  console.log(`TIMEOUT ${tool} after ${timeoutSeconds}s`);
  process.exitCode = 3;
}

function ownedPiProcesses() {
  const rows = [];
  for (const pid of readdirSync("/proc").filter((name) => /^\d+$/.test(name))) {
    let environ;
    try {
      environ = readFileSync(`/proc/${pid}/environ`, "utf8");
    } catch {
      continue;
    }
    if (!environ.includes(`PI_CODING_AGENT_DIR=${root}/agent\0`)) continue;
    let cmd = "";
    try {
      cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").slice(0, 90);
    } catch {}
    const env = Object.fromEntries(
      environ
        .split("\0")
        .filter(Boolean)
        .map((line) => [line.split("=")[0], line.slice(line.indexOf("=") + 1)]),
    );
    rows.push({
      pid: Number(pid),
      child: env.PI_SUBAGENT_ID ?? "parent",
      name: env.PI_SUBAGENT_NAME ?? "",
      cmd,
    });
  }
  return rows;
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function goals() {
  const dir = join(root, "goals");
  for (const name of existsSync(dir) ? readdirSync(dir) : []) {
    if (!name.endsWith(".json")) continue;
    const data = readJson(join(dir, name));
    for (const entry of data?.registry?.entries ?? data?.entries ?? [])
      console.log(
        JSON.stringify({
          id: entry.id,
          status: entry.status,
          revision: entry.revision,
          child: entry.child
            ? `${entry.child.childId.slice(15, 23)} attempt ${entry.child.attempt}`
            : null,
          tasks: (entry.tasks ?? []).map((task) => task.status).join(","),
        }),
      );
    const intent = join(dir, name + ".intent");
    if (existsSync(intent)) console.log("INTENTS", readFileSync(intent, "utf8"));
  }
}

function groups() {
  for (const kind of ["groups", "headless-groups"]) {
    const dir = join(root, "tui", kind);
    for (const name of existsSync(dir) ? readdirSync(dir).sort() : []) {
      const group = readJson(join(dir, name));
      if (!group) continue;
      for (const child of group.children ?? [])
        console.log(
          JSON.stringify({
            job: group.id.slice(13, 21),
            owner: group.owner.slice(0, 8),
            cancelled: group.cancelled,
            child: child.childId.slice(15, 23),
            attempt: child.attempt,
            state: child.state,
            reaped: child.reaped ?? false,
            goal: child.spec?.assignedGoal?.entryId?.slice(0, 8) ?? null,
            error: child.error ?? null,
            kind,
          }),
        );
    }
  }
}

if (action === "call") await call(rest[0], JSON.parse(rest[1] ?? "{}"), Number(rest[2] ?? 120));
else if (action === "cmd") type(rest[0]);
else if (action === "screen") console.log(tmux("capture-pane", "-p", "-t", "e2e"));
else if (action === "procs")
  console.log(
    ownedPiProcesses()
      .map((row) => JSON.stringify(row))
      .join("\n") || "none",
  );
else if (action === "goals") goals();
else if (action === "groups") groups();
else if (action === "stop") {
  for (const row of ownedPiProcesses()) {
    try {
      process.kill(row.pid, "SIGKILL");
    } catch {}
  }
  try {
    tmux("kill-server");
  } catch {}
  console.log("stopped");
} else throw new Error(`unknown action ${action}`);
