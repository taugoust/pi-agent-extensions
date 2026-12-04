// One parent Pi epoch for the differential adapter (tui.mjs). It runs the real launch code
// and stops at every step of the model, so the adapter can compare, continue, inject a
// failure or kill it as a parent crash.
//
//   node --experimental-transform-types --import ./stubs.mjs launcher.mjs MAILBOX
//
// Real code it runs:
//   TuiWorkerTmux.launch, waitReady, stopFailedStartup and inspect, on a private tmux server
//   TaskNameStore.claim, through launch
//   TuiNativeManager.startPrompt, stopFailedLaunch, observe, workerGone and the decision
//   functions, called on a manager object made from the real prototype
// The launch pipeline around them mirrors the scheduling loop of TuiNativeManager.refresh
// (subagent/tui-native.ts, the `c.state = "launching"` block). Group records are saved as
// plain JSON files, like the manager's `save`.
//
// Mailbox protocol, all files in MAILBOX:
//   cmd.json      { seq, action, ... } written by the adapter
//   status.json   { seq, point, cmd, result?, error? } written here
// A pause point blocks this whole process synchronously until the next command.
import fs from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";

const mailbox = process.argv[2];
const repo = join(dirname(new URL(import.meta.url).pathname), "../../..");
const config = JSON.parse(fs.readFileSync(join(mailbox, "config.json"), "utf8"));

// ---------------------------------------------------------------- Mailbox
let statusSeq = 0;
let lastCmd = 0;
const tick = new Int32Array(new SharedArrayBuffer(4));
const nap = (ms) => Atomics.wait(tick, 0, 0, ms);
const realRename = fs.renameSync;
const realWriteSync = fs.writeFileSync;

function report(fields) {
  statusSeq++;
  const path = join(mailbox, "status.json");
  realWriteSync(`${path}.tmp`, JSON.stringify({ seq: statusSeq, cmd: lastCmd, ...fields }));
  realRename(`${path}.tmp`, path);
}

function waitCommand() {
  for (;;) {
    try {
      const cmd = JSON.parse(fs.readFileSync(join(mailbox, "cmd.json"), "utf8"));
      if (cmd.seq > lastCmd) {
        lastCmd = cmd.seq;
        return cmd;
      }
    } catch {}
    nap(5);
  }
}

// ---------------------------------------------------------------- Pause points
// Writes that end a model step. The pause comes right after the write.
const POINTS = new Set([
  "launch.lock",
  "session.jsonl",
  "launch-intent.json",
  "launch-pane.json",
  "manifest.json",
  "launch-ready",
]);
let pausing = false;
let pendingFail = false;

function pause(point) {
  if (!pausing) return;
  report({ point });
  const cmd = waitCommand();
  if (cmd.action !== "fail") return;
  // Nothing in the real launch can throw after it wrote launch-ready. A failure there is a
  // startup timeout, which the pipeline raises once launch returns.
  if (point === "launch-ready") pendingFail = true;
  else throw new Error(`Injected failure at ${point}`);
}

function pointOf(path) {
  if (path.includes(`${join(config.root, "task-names")}/`) && path.endsWith(".json"))
    return "claim";
  return POINTS.has(basename(path)) ? basename(path) : undefined;
}

fs.renameSync = function renameSync(from, to) {
  realRename(from, to);
  const point = typeof to === "string" ? pointOf(to) : undefined;
  if (point) pause(point);
};
const realWriteFile = fsp.writeFile;
fsp.writeFile = async function writeFile(path, ...rest) {
  await realWriteFile(path, ...rest);
  const point = typeof path === "string" ? pointOf(path) : undefined;
  if (point) pause(point);
};
const realCopyFile = fsp.copyFile;
fsp.copyFile = async function copyFile(from, to, ...rest) {
  await realCopyFile(from, to, ...rest);
  const point = typeof to === "string" ? pointOf(to) : undefined;
  if (point) pause(point);
};
syncBuiltinESMExports();

const { TuiWorkerTmux } = await import(join(repo, "subagent/tui-worker-tmux.ts"));
const { TuiNativeManager } = await import(join(repo, "subagent/tui-native.ts"));

// ---------------------------------------------------------------- Real objects
const tmux = new TuiWorkerTmux();
const manager = Object.create(TuiNativeManager.prototype);
const groupFile = (id) => join(config.root, "groups", `${id}.json`);
const persisted = new Map();

function save(g) {
  const before = persisted.get(g.id);
  // startPrompt saves `started` once the worker acknowledged the first prompt. Pause before
  // that save lands, so the model's `confirm` decides when it becomes durable.
  for (const c of g.children) {
    const was = before?.children.find((x) => x.childId === c.childId);
    if (c.started && c.state === "running" && !was?.started) pause("confirm");
  }
  const text = JSON.stringify(g);
  realWriteSync(`${groupFile(g.id)}.tmp`, text, { mode: 0o600 });
  realRename(`${groupFile(g.id)}.tmp`, groupFile(g.id));
  persisted.set(g.id, JSON.parse(text));
}

Object.assign(manager, {
  tmux,
  owner: config.owner,
  closed: false,
  reapReserved: false,
  ready: () => true,
  disposition: () => "native",
  notify: () => true,
  verificationObservations: new WeakMap(),
  verificationObservationTurns: new WeakMap(),
  save,
  // Guidance and verification are outside the launch protocol.
  rebindStaleGuidance: async () => undefined,
  observeVerification: () => undefined,
});

function load(id) {
  const g = JSON.parse(fs.readFileSync(groupFile(id), "utf8"));
  persisted.set(g.id, structuredClone(g));
  return g;
}

// ---------------------------------------------------------------- Commands
async function launch(g) {
  const c = g.children[0];
  // Mirrors TuiNativeManager.refresh, from `c.state = "launching"` to the save after catch.
  c.state = "launching";
  save(g);
  try {
    pause("begin");
    const manifest = await tmux.launch({
      directory: c.directory,
      ownerSessionId: g.owner,
      taskId: c.taskId,
      groupId: g.id,
      childId: c.childId,
      attempt: c.attempt ?? 1,
      caller: g.caller,
      cwd: c.spec.cwd,
      activityCwd: c.spec.cwd,
      foreground: !g.background,
      windowName: "agt-launch-diff",
      paneTitle: "agt-launch-diff",
      displayName: c.spec.displayName,
      nameWindow: false,
      parentDisposition: "native",
      launcher: config.launcher,
      launchMode: g.launchMode,
      tools: c.spec.tools,
      acceptance: c.spec.acceptance,
      cleanupWorktreesOnReap: false,
      automaticWorktrees: false,
      resumeSessionFile: c.resumeSessionFile,
      operatorCapabilityHash: "0".repeat(64),
      workerExtension: config.extension,
    });
    if (pendingFail) {
      pendingFail = false;
      throw new Error("Injected startup timeout");
    }
    c.activityCwd = manifest.activityCwd;
    save(g);
    await tmux.waitReady(manifest);
    await manager.startPrompt(g, c, manifest);
  } catch (error) {
    pause("failing");
    c.state = "failed";
    c.error = (await manager.stopFailedLaunch(c, String(error))).slice(0, 1000);
  }
  save(g);
}

async function observe(g) {
  // One refresh tick for this child.
  await manager.observe(g, g.children[0]);
  save(g);
}

// The real answers to the questions the resume path asks about an attempt.
function decide(g) {
  const c = g.children[0];
  let manifest;
  try {
    manifest = manager.manifest(c);
  } catch (error) {
    manifest = { error: String(error) };
  }
  return {
    neverStarted: manager.neverStarted(c),
    launchGateNotReleased: manager.launchGateNotReleased(c),
    manifest: manifest ? (manifest.error ?? manifest.sessionFile) : null,
  };
}

async function inspect(g) {
  const m = manager.manifest(g.children[0]);
  if (!m) return { manifest: false };
  const inspected = await tmux.inspect(m);
  return { manifest: true, dead: inspected.dead === true, gone: inspected.gone === true };
}

// The dead worker branch of the prompt/resume operation, up to the successor launch, which
// the adapter makes. Marks the old attempt gone like the real branch does.
function workerGone(g) {
  manager.workerGone(g, g.children[0]);
  save(g);
}

report({ point: "idle" });
for (;;) {
  const cmd = waitCommand();
  pausing = true;
  try {
    let result;
    if (cmd.action === "caller") result = await tmux.resolveCaller(cmd.env);
    else if (cmd.action === "launch") result = await launch(load(cmd.group));
    else if (cmd.action === "observe") result = await observe(load(cmd.group));
    else if (cmd.action === "decide") result = decide(load(cmd.group));
    else if (cmd.action === "inspect") result = await inspect(load(cmd.group));
    else if (cmd.action === "workerGone") result = workerGone(load(cmd.group));
    else if (cmd.action === "go" || cmd.action === "fail") result = "nothing to continue";
    else throw new Error(`Unknown command ${cmd.action}`);
    pausing = false;
    report({ point: "idle", result });
  } catch (error) {
    pausing = false;
    report({ point: "idle", error: String(error?.stack ?? error) });
  }
}
