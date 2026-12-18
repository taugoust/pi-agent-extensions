// One Pi process for the differential test. It runs the real JobStore and
// BackgroundJobManager on a shared state directory and stops at named file operations, so the
// test can interleave several processes exactly like a model trace.
//
//   node --experimental-transform-types actor.mjs ROOT CTL REPO
//
// Messages from the test:
//   { type: "op", op, args, until }   start an operation and run it until `until`
//   { type: "continue", until }       run the paused operation until the next `until`
// Messages to the test:
//   { type: "ready", pid }
//   { type: "paused", event, data }   stopped right after the named event
//   { type: "done", ok, value, error }
//
// `until` is { event, nth } or null. Events (each right after the operation succeeded):
//   locked:state|session|job|retention   a flock was acquired
//   intent        rename to .<id>.removal.json        tombstone  rename to <id>.removing-*
//   delete        rm of a tombstone                   readMeta   open of metadata.json
//   launchWritten rename to launch.json               launching  backend.launch entered
//   spawned       backend.launch started the runner   probe      backend.paneState returned
//   signalling    backend.signal entered
import { spawn } from "node:child_process";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";

const [root, ctl, repo] = process.argv.slice(2);
const require = createRequire(import.meta.url);
const fsp = require("node:fs/promises");
const fs = require("node:fs");

let until = null;
let counts = new Map();
let resume = null;

async function event(name, data) {
  const n = (counts.get(name) ?? 0) + 1;
  counts.set(name, n);
  if (!until || until.event !== name || until.nth !== n) return;
  until = null;
  await new Promise((resolve) => {
    resume = resolve;
    process.send({ type: "paused", event: name, data });
  });
}

// The nix sandbox has no machine id. Lock recovery needs one to prove a holder ran here.
const realReadFile = fsp.readFile;
fsp.readFile = async (path, ...rest) =>
  path === "/etc/machine-id" ? "job-store-diff\n" : await realReadFile(path, ...rest);

const realRename = fsp.rename;
fsp.rename = async (from, to) => {
  await realRename(from, to);
  const name = basename(String(to));
  if (name.includes("-candidate-") || name.includes("-retired-")) return;
  if (name.endsWith(".removal.json")) await event("intent");
  else if (/^job-[0-9a-f]{24}\.removing-/.test(name)) await event("tombstone");
  else if (name === "launch.json") await event("launchWritten");
};

const realRm = fsp.rm;
fsp.rm = async (path, ...rest) => {
  await realRm(path, ...rest);
  if (/^job-[0-9a-f]{24}\.removing-/.test(basename(String(path)))) await event("delete");
};

const realOpen = fsp.open;
fsp.open = async (path, ...rest) => {
  const handle = await realOpen(path, ...rest);
  if (basename(String(path)) === "metadata.json") await event("readMeta");
  return handle;
};
syncBuiltinESMExports();

const moduleUrl = (name) => pathToFileURL(join(repo, "background-job", name)).href;
const { JobStore } = await import(moduleUrl("store.ts"));
const { worktreeLock } = await import(pathToFileURL(join(repo, "shared/worktree-lock.ts")));
// Observational holder records project kernel crash release onto the model's stale owner state.
// Live-holder observations also probe flock, so this cannot hide a missing kernel lock.
const withOwnedLockAt = JobStore.prototype.withOwnedLockAt;
JobStore.prototype.withOwnedLockAt = async function (path, label, operation) {
  return await withOwnedLockAt.call(this, path, label, async (assertOwned) => {
    fs.writeFileSync(`${path}.observed`, JSON.stringify({ pid: process.pid }));
    await event(`locked:${label}`);
    try {
      return await operation(assertOwned);
    } finally {
      fs.rmSync(`${path}.observed`, { force: true });
    }
  });
};
const { BackgroundJobManager } = await import(moduleUrl("manager.ts"));
const { processStartToken } = await import(moduleUrl("tmux.ts"));
const runnerPath = join(repo, "background-job", "runner.mjs");
const hookPath = pathToFileURL(join(import.meta.dirname, "runner-hook.mjs")).href;

function procState(pid) {
  try {
    const text = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return text.slice(text.lastIndexOf(")") + 2).split(" ")[0];
  } catch {
    return undefined;
  }
}
const alive = (pid) => {
  const state = procState(pid);
  return state !== undefined && state !== "Z";
};
const panePath = (id) => join(ctl, `pane-${id}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// tmux stands in for a pane registry in CTL. The runner is the real runner.mjs.
// A pane stays (dead) after its runner exits, like remain-on-exit, until a reap closes it.
const fakeBackend = {
  async launch(id, cwd, jobDir, shell) {
    await event("launching", { id });
    const child = spawn(
      process.execPath,
      ["--import", hookPath, runnerPath, jobDir, shell, "65536"],
      { cwd, detached: true, stdio: "ignore", env: { ...process.env, DIFF_CTL: ctl } },
    );
    child.unref();
    fs.writeFileSync(panePath(id), String(child.pid));
    fs.writeFileSync(join(ctl, `runner-${id}`), String(child.pid));
    for (;;) {
      try {
        JSON.parse(fs.readFileSync(join(jobDir, "runner-ready"), "utf8"));
        break;
      } catch {}
      if (!alive(child.pid)) {
        // A failed launch removes its simulated pane.
        fs.rmSync(panePath(id), { force: true });
        throw new Error("background-job runner did not publish a matching startup identity");
      }
      await sleep(10);
    }
    // A runner that finds a result or a cancel request at its gate exits at once. The real
    // backend then fails its identity check and kills the pane, or it wins the race, and the
    // starter writes launch.json and kills the runner. Take the first, deterministically.
    if (["cancel-requested", "result.json"].some((name) => fs.existsSync(join(jobDir, name)))) {
      while (alive(child.pid)) await sleep(5);
    }
    if (!alive(child.pid)) {
      fs.rmSync(panePath(id), { force: true });
      throw new Error("background-job runner process identity changed during startup");
    }
    const launch = {
      schemaVersion: 1,
      windowId: "@1",
      paneId: `%${child.pid}`,
      panePid: child.pid,
      paneStartToken: await processStartToken(child.pid),
      launchedAt: new Date().toISOString(),
    };
    await event("spawned", { id });
    return launch;
  },
  async paneState(id, launch) {
    const exists = fs.existsSync(panePath(id));
    const state = { exists, dead: exists && !alive(launch.panePid) };
    await event("probe");
    return state;
  },
  async capture() {
    return "";
  },
  async signal(id, launch, signal) {
    await event("signalling");
    if (!fs.existsSync(panePath(id)) || !alive(launch.panePid)) throw new Error("pane is dead");
    process.kill(launch.panePid, signal);
  },
  // Keep the simulated dead pane for inspection until reap.
  async kill(id, launch) {
    if (alive(launch.panePid)) {
      try {
        process.kill(launch.panePid, "SIGKILL");
      } catch {}
      while (alive(launch.panePid)) await sleep(5);
    }
  },
  async reap(id, launch) {
    if (!fs.existsSync(panePath(id))) return;
    for (let attempt = 0; alive(launch.panePid) && attempt < 20; attempt++) await sleep(25);
    if (alive(launch.panePid))
      throw new Error(`Background job ${id} pane is still running; cancel it first`);
    fs.rmSync(panePath(id), { force: true });
  },
  async reapUnpublished(id) {
    fs.rmSync(panePath(id), { force: true });
  },
  attachCommand() {
    return "";
  },
};

const store = new JobStore(join(root, "state"), join(root, "runtime"));
const manager = new BackgroundJobManager(store, fakeBackend);

const view = (record) => ({ status: record.status, result: record.result?.status });

async function run(op, args) {
  switch (op) {
    case "start":
      return view(await manager.start({ command: args.command, cwd: ctl, sessionId: args.sess }));
    case "read":
      try {
        return view(await manager.get(args.id));
      } catch (error) {
        if (error?.name === "BackgroundJobNotFoundError") return { gone: true };
        throw error;
      }
    case "output":
      return (await manager.output(args.id)).source;
    case "cancel":
      return view(await manager.cancel(args.id));
    case "reap":
      return args.mode === "expired"
        ? await manager.reapExpired(args.id, Date.now(), 0)
        : await manager.reap(args.id);
    case "cleanup":
      return await store.initialize();
    case "probeLock": {
      // A nonblocking probe must refuse a live holder, even when acquisition is mutated.
      const release = await worktreeLock(args.path);
      if (release) {
        fs.writeFileSync(`${args.path}.observed`, JSON.stringify({ pid: process.pid }));
        await release();
      }
      return;
    }
    default:
      throw new Error(`unknown op ${op}`);
  }
}

process.on("message", (message) => {
  if (message.type === "continue") {
    until = message.until;
    const go = resume;
    resume = null;
    go?.();
    return;
  }
  if (message.type !== "op") return;
  until = message.until;
  counts = new Map();
  run(message.op, message.args).then(
    (value) => process.send({ type: "done", ok: true, value: value ?? null }),
    (error) =>
      process.send({
        type: "done",
        ok: false,
        error: `${error?.name ?? "Error"}: ${String(error?.message ?? error).slice(0, 300)}`,
      }),
  );
});
process.send({ type: "ready", pid: process.pid });
