// One parent Pi epoch for the differential adapter (tui.mjs). It runs the real launch code
// and stops at every step of the model, so the adapter can compare, continue, inject a
// failure or kill it as a parent crash.
//
//   node --experimental-transform-types --import ./stubs.mjs launcher.mjs MAILBOX
//
// Real code it runs:
//   TuiWorkerTmux.launch, waitReady, stopFailedStartup and inspect, on a private tmux server
//   TaskNameStore.claim, through launch
//   TuiNativeManager.startPrompt, stopFailedLaunch, observe, workerGone, relaunchUnstarted
//   and the decision functions, called on a manager object made from the real prototype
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

// The same pause for the async writes. While it waits, it can also answer a probe of the
// worker, which needs the event loop. A sync pause can't, but only async writes pause a launch
// whose worker may already run.
async function pauseAsync(point) {
  if (!pausing) return;
  report({ point });
  for (;;) {
    const cmd = await nextCommand();
    if (cmd.action === "probeReady") {
      report({ point, result: await probeReady(load(cmd.group)) });
      continue;
    }
    if (cmd.action !== "fail") return;
    if (point === "launch-ready") pendingFail = true;
    else throw new Error(`Injected failure at ${point}`);
    return;
  }
}

async function nextCommand() {
  for (;;) {
    try {
      const cmd = JSON.parse(fs.readFileSync(join(mailbox, "cmd.json"), "utf8"));
      if (cmd.seq > lastCmd) {
        lastCmd = cmd.seq;
        return cmd;
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function pointOf(path) {
  if (path.includes(`${join(config.root, "task-names")}/`) && path.endsWith(".json"))
    return "claim";
  return POINTS.has(basename(path)) ? basename(path) : undefined;
}

// The name claim writes its record while it holds the name lock. The model's claim is the
// whole claim, so it pauses once the lock is released.
let claimWritten = false;
const nameLock = () => join(config.root, "task-names", ".write-lock");
fs.renameSync = function renameSync(from, to) {
  realRename(from, to);
  const point = typeof to === "string" ? pointOf(to) : undefined;
  if (point === "claim") claimWritten = true;
  else if (point) pause(point);
};
const realUnlink = fs.unlinkSync;
fs.unlinkSync = function unlinkSync(path) {
  realUnlink(path);
  if (!claimWritten || path !== nameLock()) return;
  claimWritten = false;
  pause("claim");
};
const realWriteFile = fsp.writeFile;
fsp.writeFile = async function writeFile(path, ...rest) {
  await realWriteFile(path, ...rest);
  const point = typeof path === "string" ? pointOf(path) : undefined;
  if (point) await pauseAsync(point);
};
const realCopyFile = fsp.copyFile;
fsp.copyFile = async function copyFile(from, to, ...rest) {
  await realCopyFile(from, to, ...rest);
  const point = typeof to === "string" ? pointOf(to) : undefined;
  if (point) await pauseAsync(point);
};
syncBuiltinESMExports();

const { TuiWorkerTmux } = await import(join(repo, "subagent/tui-worker-tmux.ts"));
const { TuiNativeManager } = await import(join(repo, "subagent/tui-native.ts"));
const { LaunchFailedBeforeProcess, doBegin, setLaunchRecord } = await import(
  join(repo, "subagent/launch-record.ts")
);

// ---------------------------------------------------------------- Real objects
const tmux = new TuiWorkerTmux();
const manager = Object.create(TuiNativeManager.prototype);
const groupFile = (id) => join(config.root, "groups", `${id}.json`);

function save(g) {
  const text = JSON.stringify(g);
  realWriteSync(`${groupFile(g.id)}.tmp`, text, { mode: 0o600 });
  realRename(`${groupFile(g.id)}.tmp`, groupFile(g.id));
}

Object.assign(manager, {
  tmux,
  owner: config.owner,
  groups: new Map(),
  closed: false,
  reapReserved: false,
  ready: () => true,
  disposition: () => "native",
  notify: () => true,
  verificationObservations: new WeakMap(),
  verificationObservationTurns: new WeakMap(),
  failingLaunches: new WeakSet(),
  promptsAfterStartFlights: new WeakMap(),
  save,
  // Guidance and verification are outside the launch protocol.
  rebindStaleGuidance: async () => undefined,
  observeVerification: () => undefined,
});

function load(id) {
  const g = JSON.parse(fs.readFileSync(groupFile(id), "utf8"));
  // The model has no clock. Its fail move, not wall time, expires the deadline.
  for (const child of g.children)
    if (child.launch?.rec === "launching") child.launch.deadline = Number.MAX_SAFE_INTEGER;
  manager.groups.set(g.id, g);
  return g;
}

// ---------------------------------------------------------------- Commands
// What the scheduling loop passes to the real launch.
function launchInput(g, c) {
  return {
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
  };
}

async function launch(g) {
  const c = g.children[0];
  // Mirrors TuiNativeManager.refresh, from `c.state = "launching"` to the save after catch.
  fs.mkdirSync(c.directory, { recursive: true, mode: 0o700 });
  c.state = "launching";
  setLaunchRecord(c, doBegin(manager.processToken(process.pid), Number.MAX_SAFE_INTEGER).launch);
  save(g);
  let launchRequested = false;
  try {
    pause("begin");
    launchRequested = true;
    const manifest = await tmux.launch(launchInput(g, c));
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
    const failure = launchRequested ? error : new LaunchFailedBeforeProcess(error);
    c.error = (await manager.failLaunch(c, failure)).slice(0, 1000);
  }
  save(g);
}

async function observe(g) {
  // One refresh tick for this child.
  await manager.observe(g, g.children[0]);
  save(g);
}

// relaunchUnstarted ends in launchSuccessor. Return what it was asked to resume.
manager.launchSuccessor = async (_owner, _group, _child, _signal, resume) => resume;

// The real answers to the questions the resume path asks about an attempt.
async function decide(g) {
  const c = g.children[0];
  let manifest;
  try {
    manifest = manager.manifest(c);
  } catch (error) {
    manifest = { error: String(error) };
  }
  // The no-manifest branch of the resume operation.
  let unstarted;
  if (!manifest || (c.launch?.rec === "failed" && c.launch.noEffect))
    unstarted = await manager.relaunchUnstarted(g.owner, g, c, {}).then(
      (resume) => ({ sessionFile: resume.sessionFile ?? null }),
      (error) => ({ refused: String(error.message ?? error) }),
    );
  return {
    noEffect: c.launch?.rec === "failed" && c.launch.noEffect,
    manifest: manifest ? (manifest.error ?? manifest.sessionFile) : null,
    unstarted,
  };
}

// Whether the real startup wait lets the first prompt out. The adapter asks while the model
// says the worker isn't ready, so the answer must be no. The timeout leaves a diagnosis
// file, which the adapter doesn't model, so it goes again.
async function probeReady(g) {
  const m = manager.manifest(g.children[0]);
  if (!m) return { ready: false, error: "no manifest" };
  try {
    await tmux.waitReady(m, 300);
    return { ready: true };
  } catch (error) {
    return { ready: false, error: String(error).slice(0, 300) };
  } finally {
    fs.rmSync(join(g.children[0].directory, "startup-failure.json"), { force: true });
  }
}

// A restarted parent must never launch a worker directory again. The real launch, run again
// on the same directory, has to stop at launch.lock before it writes anything.
async function relaunch(g) {
  try {
    await tmux.launch(launchInput(g, g.children[0]));
    return { accepted: true };
  } catch (error) {
    return { accepted: false, code: error?.code, path: error?.path, error: String(error) };
  }
}

// The deadline is not wired into observe yet. Drive the real stop decision directly.
async function giveUp(g) {
  const c = g.children[0];
  // fail was accepted on the earlier model step. Its stop may run after worker death.
  manager.failingLaunches.add(c);
  c.error = await manager.failLaunch(c, new Error("Gave up on the launch"));
  save(g);
}

async function beginFail(g) {
  pause("failing");
  await giveUp(g);
}

let expiring = false;
const stopFailedStartup = tmux.stopFailedStartup.bind(tmux);
tmux.stopFailedStartup = async (manifest) => {
  if (expiring) pause("failing");
  await stopFailedStartup(manifest);
};

async function expire(g) {
  g.children[0].launch.deadline = 0;
  save(g);
  expiring = true;
  try {
    await manager.observe(g, g.children[0]);
    save(g);
  } finally {
    expiring = false;
  }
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

// Each command, by its action. A relaunch must run straight through, so it never pauses.
const COMMANDS = {
  caller: (cmd) => tmux.resolveCaller(cmd.env),
  launch: (cmd) => launch(load(cmd.group)),
  observe: (cmd) => observe(load(cmd.group)),
  decide: (cmd) => decide(load(cmd.group)),
  probeReady: (cmd) => probeReady(load(cmd.group)),
  giveUp: (cmd) => giveUp(load(cmd.group)),
  beginFail: (cmd) => beginFail(load(cmd.group)),
  expire: (cmd) => expire(load(cmd.group)),
  relaunch: (cmd) => {
    pausing = false;
    return relaunch(load(cmd.group));
  },
  inspect: (cmd) => inspect(load(cmd.group)),
  workerGone: (cmd) => workerGone(load(cmd.group)),
  go: () => "nothing to continue",
  fail: () => "nothing to continue",
};

report({ point: "idle" });
for (;;) {
  const cmd = waitCommand();
  pausing = true;
  try {
    const run = COMMANDS[cmd.action];
    if (!run) throw new Error(`Unknown command ${cmd.action}`);
    const result = await run(cmd);
    pausing = false;
    report({ point: "idle", result });
  } catch (error) {
    pausing = false;
    report({ point: "idle", error: String(error?.stack ?? error) });
  }
}
