// Differential adapter for background jobs and their watches.
//
// Replays the job part of model traces against the real background-job extension:
//   - jobs run for real in tmux panes, launched by the real runner (runner.mjs) from a private
//     caller tmux server. Each job is `cat FIFO`, so jobOutput writes one line into the FIFO and
//     jobFinish closes it, which ends the job with exit code 0.
//   - start, cancel, reap and watch go through the real background_job tool of the owner's
//     session (index.ts). Each owner session (the root session, or one session per worker
//     attempt) gets its own instance of the extension, as each Pi process has one.
//   - jobNotify runs the extension's real poll (deliverTerminal, then quiet-state enqueue and
//     delivery) and then reads the job's durable `notified` marker.
//   - worker cleanup uses the worker session's real local job controller: cancel of an attempt
//     calls cancelOwnedActiveJobs (as the worker's cancel does), and seal calls prepareReap
//     (as the worker's prepare_reap does). Death drives the native manager's workerGone boundary.
//     Reap drives TuiWorkerTmux.reap. Worker panes are doubles, but their job panes are real.
//     Job owner liveness follows the simulated extension instances, not this adapter process.
//   - scan and watchDone run one poll of the real watch runner (scanWatch from watch-runner.mjs)
//     on the watch's record. The watch runner service itself is not launched: its
//     infrastructure job gets a stand-in pane, so scans happen only when the model scans.
//
// Everything runs in a fresh state dir, agent dir and tmux server per trace. The TypeScript
// sources are compiled once with tsc into a temporary directory, like the background-job check.
//
// Traces come from jobStepCalm. In jobStep, parent crashes and restarts take most steps and
// leave few job moves. The scenarios add the deep worker stories, such as a crashed worker
// that owns a running job. Witness traces add drained watches, notified and reaped worker jobs,
// cancelled workers that own jobs, and finished watches on cancelled jobs.
//
// Besides the job and watch states, the adapter counts the completions each job delivered to
// any session, including the cancel tool's own result. A job's completion reaches its owner at
// most once.
//
// After a mismatch listed in expected.json the trace goes on with that part masked: a
// notification rule masks the job's notified flag and its deliveries, a watch rule masks the
// watch, and any other rule masks the job and its watch. The rest of the trace skips the moves
// of a masked job and keeps comparing everything else.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { attemptKey } from "./trace.mjs";

export const name = "jobs";
export const step = "jobStepCalm";
// The scenarios reach worker-owned jobs, which random traces rarely do.
export const scenarios = true;
export const witnesses = [
  "w_watchDrained",
  "w_jobNotified",
  "w_workerJobReaped",
  "w_workerCancelEndsJob",
  "w_cancelledWatchDone",
].map((invariant) => ({ invariant, traces: 1 }));
// Traces go on past known mismatches now, so fewer of them reach as deep as before.
export const traces = 25;

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..", "..");
const JOBS = ["j1", "j2"];
const LOCAL_JOB_CONTROLLER_KEY = "__paeLocalJobControllerV1";
const QUIET_STATE_KEY = "__paeQuietHarnessStateV2";
const POLL_MS = 2000;
let ownerSettlementStep;
let progressProjection;
let progressTrace;
// Moves that drive or check real job code.
const RELEVANT = new Set([
  "jobStart",
  "jobOutput",
  "jobQuiet",
  "jobCpu",
  "jobUnknown",
  "jobStallNotify",
  "jobFinish",
  "jobCancel",
  "jobNotify",
  "jobReap",
  "watch",
  "scan",
  "watchDone",
  "cancel",
  "seal",
  "observeDeath",
  "reap",
  "workerCrash",
  "parentCrash",
  "parentRestart",
]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const quote = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;

async function waitFor(predicate, timeoutMs, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() >= deadline) return value;
    await sleep(intervalMs);
  }
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", ...options });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`${command} ${args.join(" ")} failed:\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

function ownerKey(owner) {
  return owner === "Root" ? "Root" : attemptKey(owner.value);
}

// ------------------------------------------------------------------ Setup

/** Compile the extension like nix/background-job-check.sh and load its modules. */
async function build(root) {
  const out = join(root, "out");
  const tsc = spawnSync(
    "tsc",
    [
      "--rewriteRelativeImportExtensions",
      "--noCheck",
      "--skipLibCheck",
      "--module",
      "nodenext",
      "--moduleResolution",
      "nodenext",
      "--target",
      "es2022",
      "--rootDir",
      repo,
      "--outDir",
      out,
      ...["index.ts", "manager.ts", "store.ts", "watch.ts", "tmux.ts", "systemd.ts"].map((file) =>
        join(repo, "background-job", file),
      ),
      join(repo, "subagent", "tui-native.ts"),
    ],
    { cwd: repo, encoding: "utf8" },
  );
  if (tsc.error) throw new Error(`tsc is required (nix develop .#quint): ${tsc.error.message}`);
  if (tsc.status !== 0) throw new Error(`tsc failed:\n${tsc.stdout}\n${tsc.stderr}`);
  const jobDir = join(repo, "background-job");
  for (const file of fs.readdirSync(jobDir))
    if (/\.(mjs|py)$/.test(file) && !/\.test\./.test(file))
      fs.copyFileSync(join(jobDir, file), join(out, "background-job", file));
  fs.copyFileSync(
    join(repo, "shared", "process-identity.mjs"),
    join(out, "shared", "process-identity.mjs"),
  );
  // MJS authentication helpers retain source .ts imports. Preserve the same real
  // host-proof closure as nix/background-job-check.sh beside the compiled modules.
  for (const file of [
    "shared/pi-auto-goal-host.ts",
    "shared/agentsh-mode.ts",
    "shared/tui-worker-protocol.ts",
    "shared/worker-interrupt-machine.ts",
    "shared/task-interactions.ts",
    "subagent/tui-worker-store.ts",
    "subagent/managed-goal.ts",
    "subagent/goal-policy.ts",
    "subagent/goal-rpc.ts",
    "subagent/pi-auto-goal-environment.ts",
    "subagent/pi-auto-goal-receipt.ts",
    "subagent/outcome.ts",
    "subagent/acceptance.ts",
    "subagent/verification-machine.ts",
    "subagent/verification-output.ts",
    "subagent/worker-turn-machine.ts",
    "subagent/continuation-budget-machine.ts",
    "subagent/worker-interactions-machine.ts",
    "workflows/goal/repositories.ts",
  ]) {
    fs.mkdirSync(dirname(join(out, file)), { recursive: true });
    fs.copyFileSync(join(repo, file), join(out, file));
  }
  const defaults = join(out, "shared", "extension-defaults.js");
  if (fs.existsSync(defaults)) {
    const text = fs.readFileSync(defaults, "utf8");
    fs.writeFileSync(
      defaults,
      text.replace(
        'from "./extension-config-manifest.json"',
        'from "./extension-config-manifest.json" with { type: "json" }',
      ),
    );
  }
  const fixtures = join(repo, "nix", "background-job-check");
  for (const [pkg, fixture] of [
    ["@sinclair/typebox", "typebox.mjs"],
    ["@mariozechner/pi-coding-agent", "coding-agent.mjs"],
    ["@mariozechner/pi-tui", "tui.mjs"],
    ["@earendil-works/pi-coding-agent", "earendil-coding-agent.mjs"],
  ]) {
    const dir = join(out, "node_modules", pkg);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: pkg, type: "module", main: "./index.js" }),
    );
    fs.copyFileSync(join(fixtures, fixture), join(dir, "index.js"));
  }
  const ai = join(out, "node_modules", "@earendil-works", "pi-ai");
  fs.mkdirSync(ai, { recursive: true });
  fs.writeFileSync(join(ai, "package.json"), JSON.stringify({ type: "module", main: "index.js" }));
  fs.copyFileSync(join(repo, "nix/subagent-check/pi-ai-stub.mjs"), join(ai, "index.js"));
  const load = (file) => import(pathToFileURL(join(out, "background-job", file)).href);
  return {
    out,
    runner: join(out, "background-job", "runner.mjs"),
    index: await load("index.js"),
    progress: await load("progress.js"),
    manager: await load("manager.js"),
    store: await load("store.js"),
    tmux: await load("tmux.js"),
    systemd: await load("systemd.js"),
    watchRunner: await load("watch-runner.mjs"),
    watchMachine: await load("watch-machine.mjs"),
    completionRace: await load("completion-race.mjs"),
    cleanup: await import(pathToFileURL(join(out, "shared/worker-job-cleanup-machine.js")).href),
    native: await import(pathToFileURL(join(out, "subagent/tui-native.js")).href),
    workerTmux: await import(pathToFileURL(join(out, "subagent/tui-worker-tmux.js")).href),
    workerStore: await import(pathToFileURL(join(out, "subagent/tui-worker-store.js")).href),
  };
}

/**
 * The watch runner service is an infrastructure job. Give it a stand-in pane instead of a real
 * runner, so watches are scanned only when the model scans. Every other job runs for real.
 */
function standInInfrastructure(modules) {
  const proto = modules.systemd.SystemdBackend.prototype;
  if (proto.__standIn) return;
  const fake = new Set();
  const original = {};
  for (const key of ["launch", "paneState", "capture", "signal", "kill", "requestKill", "reap"])
    original[key] = proto[key];
  const cancelled = async (backend, id) => {
    await backend.store
      .publishResult(id, {
        schemaVersion: 1,
        status: "cancelled",
        exitCode: null,
        signal: "SIGTERM",
        finishedAt: new Date().toISOString(),
        reason: "stand-in watch runner stopped",
      })
      .catch(() => false);
  };
  proto.launch = async function (id, cwd, jobDir, shell, options) {
    if (!options?.infrastructure)
      return original.launch.call(this, id, cwd, jobDir, shell, options);
    fake.add(id);
    return {
      schemaVersion: 1,
      windowId: "@0",
      paneId: "%0",
      panePid: process.pid,
      paneStartToken: await modules.tmux.processStartToken(process.pid),
      launchedAt: new Date().toISOString(),
    };
  };
  proto.paneState = async function (id, launch) {
    if (fake.has(id)) return { exists: true, dead: false };
    return original.paneState.call(this, id, launch);
  };
  proto.capture = async function (id, launch) {
    if (fake.has(id)) return "";
    return original.capture.call(this, id, launch);
  };
  for (const key of ["signal", "kill", "requestKill"])
    proto[key] = async function (id, launch, ...rest) {
      if (fake.has(id)) return await cancelled(this, id);
      return original[key]?.call(this, id, launch, ...rest);
    };
  proto.reap = async function (id, launch) {
    if (fake.has(id)) return;
    return original.reap.call(this, id, launch);
  };
  proto.__standIn = true;
}

export async function setup() {
  const root = fs.mkdtempSync(join(tmpdir(), "lj-"));
  const tmux = spawnSync("tmux", ["-V"], { encoding: "utf8" });
  if (tmux.error || tmux.status !== 0) throw new Error("tmux is required on PATH");
  // If this process is killed, teardown never runs. A detached watcher then stops every trace's
  // tmux server and removes the root, so nothing outlives the run.
  spawn(
    "sh",
    [
      "-c",
      'tail --pid="$1" -f /dev/null; ' +
        'find "$2" -type s -name "*.sock" -exec tmux -S {} kill-server \\; ; rm -rf "$2"',
      "watcher",
      String(process.pid),
      root,
    ],
    { detached: true, stdio: "ignore" },
  ).unref();
  const savedEnv = { ...process.env };
  // Native mode only: no AgentSH, no worker manifest, no real agent dir or tmux server.
  for (const key of Object.keys(process.env))
    if (/^(AGENTSH_|PI_|PAE_|PASEO_|TMUX)/.test(key)) delete process.env[key];
  process.env.PI_CODING_AGENT_DIR = join(root, "agent-unused");
  const modules = await build(root);
  ownerSettlementStep = modules.watchMachine.step;
  progressProjection = modules.progress.waitingOnlyOnStalledJobs;
  // Double only observation IO and time. The manager, persisted observations and owner
  // notification path are production code. Command execution and log positions stay real.
  const observeProgress = modules.manager.BackgroundJobManager.prototype.observeProgress;
  modules.manager.BackgroundJobManager.prototype.observeProgress = async function (record) {
    const job = [...(progressTrace?.jobs.values() ?? [])].find((j) => j.id === record.metadata.id);
    if (job) {
      this.progressClock = () => job.clock;
      this.stallMs = 2;
      this.treeProgress = async () =>
        job.cpuKnown ? { identity: job.id, cpuUsec: job.cpu } : undefined;
    }
    return await observeProgress.call(this, record);
  };
  modules.systemd.SystemdBackend.prototype.progress = async (id) => ({
    identity: id,
    cpuUsec: 0,
  });
  standInInfrastructure(modules);
  return { root, modules, savedEnv, traceNo: 0 };
}

export async function teardown(context) {
  if (!context) return;
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, context.savedEnv);
  fs.rmSync(context.root, { recursive: true, force: true, maxRetries: 3 });
}

// ------------------------------------------------------------------ One trace

function runtimeRoot(stateRoot) {
  // Same as background-job/index.ts runtimeRoot, so this trace's manager shares its runtime.
  const key = createHash("sha256").update(stateRoot).digest("hex").slice(0, 16);
  return join(process.env.XDG_RUNTIME_DIR, `pi-bg-${process.getuid()}-${key}`);
}

function newTrace(context) {
  const { modules } = context;
  const dir = join(context.root, `t${++context.traceNo}`);
  const agentDir = join(dir, "agent");
  const work = join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.XDG_RUNTIME_DIR = dir;
  const callerSocket = join(dir, "c.sock");
  const pane = run("tmux", [
    "-S",
    callerSocket,
    "-f",
    "/dev/null",
    "new-session",
    "-d",
    "-x",
    "400",
    "-y",
    "200",
    "-s",
    "caller",
    "-P",
    "-F",
    "#{pane_id}",
    "sleep 86400",
  ]).trim();
  process.env.TMUX = `${callerSocket},0,0`;
  process.env.TMUX_PANE = pane;
  const stateRoot = join(agentDir, "state", "background-jobs-v1");
  const store = new modules.store.JobStore(stateRoot, runtimeRoot(stateRoot));
  const manager = new modules.manager.BackgroundJobManager(
    store,
    new modules.systemd.SystemdBackend(store, "tmux", process.execPath, modules.runner),
  );
  const tag = randomBytes(4).toString("hex");
  return {
    context,
    modules,
    dir,
    work,
    callerSocket,
    stateRoot,
    store,
    manager,
    rootSession: `root-${tag}`,
    tag,
    sessions: new Map(), // owner key -> session id
    entries: new Map(), // session id -> session branch entries
    instances: new Map(), // owner key -> live extension instance
    dead: [], // instances of crashed or exited processes
    messages: [], // { sessionId, message }
    jobs: new Map(), // model job -> { id, owner, fifo, writer, lines }
    watches: new Map(), // model job -> { id, sessionId }
    clock: Date.now(),
  };
}

function sessionFor(t, key) {
  if (key === "Root") return t.rootSession;
  let id = t.sessions.get(key);
  if (!id) {
    id = `worker-${key.replace("#", "-")}-${t.tag}`;
    t.sessions.set(key, id);
  }
  return id;
}

/** One Pi process's instance of the extension, with its session started. */
async function startInstance(t, key) {
  const sessionId = sessionFor(t, key);
  if (!t.entries.has(sessionId)) t.entries.set(sessionId, []);
  const entries = t.entries.get(sessionId);
  const handlers = new Map();
  const inst = { key, sessionId, alive: true, statusCount: 0, handlers };
  const base = {
    registerTool(tool) {
      inst.tool = tool;
    },
    registerCommand() {},
    on(name, handler) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    appendEntry(customType, data) {
      if (!inst.alive) throw new Error("Pi process is gone");
      entries.push({ type: "custom", customType, data });
    },
    sendMessage(message, options) {
      if (!inst.alive) throw new Error("Pi process is gone");
      t.messages.push({ sessionId, message, options });
      entries.push({ type: "custom_message", ...message });
    },
  };
  const pi = new Proxy(base, {
    get: (target, prop) =>
      prop in target || prop === "then" || typeof prop === "symbol"
        ? target[prop]
        : () => undefined,
  });
  // Every access returns a new UI object, so the extension's "send only changes" cache never
  // holds back the status a poll reports when it ends. That report is how a poll is awaited.
  const ui = () =>
    new Proxy(
      {
        setStatus(statusKey) {
          if (statusKey === "background-jobs") inst.statusCount++;
        },
        theme: { fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text },
      },
      {
        get: (target, prop) =>
          prop in target || prop === "then" || typeof prop === "symbol"
            ? target[prop]
            : () => undefined,
      },
    );
  inst.ctx = {
    cwd: t.work,
    hasUI: true,
    get ui() {
      return ui();
    },
    isIdle: () => true,
    hasPendingMessages: () => false,
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => entries,
      getEntries: () => entries,
      getSessionFile: () => undefined,
    },
  };
  t.modules.index.default(pi);
  // Capture the poll timer, so polls run only when a step asks for one.
  const realSetInterval = globalThis.setInterval;
  globalThis.setInterval = (callback, ms, ...rest) => {
    if (ms !== POLL_MS) return realSetInterval(callback, ms, ...rest);
    inst.poll = callback;
    return { unref() {}, ref() {}, hasRef: () => false };
  };
  const before = inst.statusCount;
  try {
    for (const handler of handlers.get("session_start") ?? [])
      await handler({ type: "session_start", reason: "startup" }, inst.ctx);
  } finally {
    globalThis.setInterval = realSetInterval;
  }
  inst.controller = globalThis[LOCAL_JOB_CONTROLLER_KEY];
  if (!inst.poll || inst.controller?.sessionId !== sessionId)
    throw new Error("background-job extension did not start its session");
  // session_start reports status once, then its first poll reports again when it ends.
  await waitFor(() => inst.statusCount >= before + 2, 15_000);
  t.instances.set(key, inst);
  return inst;
}

async function instanceFor(t, key) {
  return t.instances.get(key) ?? (await startInstance(t, key));
}

/** One poll of the extension, awaited through the status it reports when it ends. */
async function pollOnce(inst) {
  const before = inst.statusCount;
  inst.poll();
  if (!(await waitFor(() => inst.statusCount > before, 15_000)))
    throw new Error("background-job poll did not finish");
}

/** The process is gone: no more tool calls or deliveries, and its in-memory state is lost. */
function killInstance(t, key) {
  const inst = t.instances.get(key);
  if (!inst) return;
  inst.alive = false;
  t.instances.delete(key);
  t.dead.push(inst);
  const hubs = globalThis[QUIET_STATE_KEY];
  const hub = hubs?.get(inst.sessionId);
  if (hub) {
    for (const value of Object.values(hub))
      if (value && typeof value === "object" && typeof value.hasRef === "function")
        clearTimeout(value);
    hubs.delete(inst.sessionId);
  }
  if (globalThis[LOCAL_JOB_CONTROLLER_KEY] === inst.controller)
    delete globalThis[LOCAL_JOB_CONTROLLER_KEY];
}

async function tool(inst, params) {
  const callId = `diff-${randomBytes(6).toString("hex")}`;
  const result = await inst.tool.execute(callId, params, undefined, undefined, inst.ctx);
  if (result?.isError) {
    const text = result.content?.map((part) => part.text).join("\n") ?? "";
    throw new Error(text || `background_job ${params.action} failed`);
  }
  return result?.details ?? {};
}

async function endTrace(t) {
  // Job runners outlive their tmux server, so stop every job that still runs.
  for (const job of t.jobs.values()) {
    closeWriter(job);
    if (!fs.existsSync(jobPath(t, job.id, "metadata.json"))) continue;
    if (fs.existsSync(jobPath(t, job.id, "result.json"))) continue;
    await t.manager.cancel(job.id).catch(() => undefined);
  }
  for (const key of [...t.instances.keys()]) killInstance(t, key);
  for (const socket of [t.callerSocket, join(runtimeRoot(t.stateRoot), "tmux.sock")])
    spawnSync("tmux", ["-S", socket, "kill-server"], { encoding: "utf8" });
  await sleep(50);
  fs.rmSync(t.dir, { recursive: true, force: true, maxRetries: 3 });
}

// ------------------------------------------------------------------ Job processes

function jobPath(t, id, file) {
  return t.store.path(id, file);
}

// The lines the job's command wrote. The runner adds its own diagnostics to the log, for
// example "background-job runner failed: launch was cancelled" when a cancel beats the
// command's start. The model doesn't track those.
function outputLines(t, id) {
  try {
    const text = fs.readFileSync(jobPath(t, id, "output.log"), "utf8");
    return text.split("\n").filter((line) => /^line-[0-9]+$/.test(line)).length;
  } catch (error) {
    if (error.code === "ENOENT") return 0;
    throw error;
  }
}

function outputText(t, id) {
  try {
    return fs.readFileSync(jobPath(t, id, "output.log"), "utf8").slice(-300);
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
}

/** The log the runner published matches its position record, so a watch can read it. */
function outputSettled(t, id) {
  try {
    const stat = fs.statSync(jobPath(t, id, "output.log"));
    return Boolean(
      t.modules.watchRunner.readJobOutputPosition(jobPath(t, id, "output-position.json"), stat),
    );
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

/** Open the FIFO for writing once the job's `cat` reads it. */
async function writer(job) {
  if (job.writer !== undefined) return job.writer;
  const fd = await waitFor(() => {
    try {
      return fs.openSync(job.fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
    } catch (error) {
      if (error.code === "ENXIO") return undefined;
      throw error;
    }
  }, 15_000);
  if (fd === undefined) throw new Error("job command never opened its input");
  job.writer = fd;
  return fd;
}

async function prepareWorkerReap(t, inst) {
  const { initial, step, requireCleanup } = t.modules.cleanup;
  let state = initial("session", inst.sessionId);
  const release = await inst.controller.prepareReap(async ({ jobs }) => {
    state = requireCleanup(step(state, { type: "inventory", mode: "reap", records: jobs })).state;
    state = requireCleanup(step(state, { type: "publish-evidence" })).state;
    state = requireCleanup(step(state, { type: "evidence-saved" })).state;
  });
  const records = await t.manager.sessionInventory(inst.sessionId);
  state = requireCleanup(
    step(state, {
      type: "final-inventory",
      ids: records.map((record) => record.metadata.id),
    }),
  ).state;
  requireCleanup(step(state, { type: "seal" }));
  return release;
}

function closeWriter(job) {
  if (job.writer === undefined) return;
  try {
    fs.closeSync(job.writer);
  } catch {}
  job.writer = undefined;
}

// ------------------------------------------------------------------ Real state

function watchFile(t, watch) {
  const hash = createHash("sha256").update(watch.sessionId).digest("hex").slice(0, 32);
  return join(t.stateRoot, "watches", hash, `${watch.id}.json`);
}

/** One poll of the real watch runner over one watch record. */
function scan(t, j) {
  const watch = t.watches.get(j);
  if (!watch) return;
  t.clock += 1_000_000;
  t.modules.watchRunner.scanWatch(watchFile(t, watch), t.clock);
}

function realState(t) {
  const jobs = {};
  for (const j of JOBS) {
    const job = t.jobs.get(j);
    if (!job) {
      jobs[j] = { phase: "none" };
      continue;
    }
    if (!fs.existsSync(jobPath(t, job.id, "metadata.json"))) {
      jobs[j] = { phase: "reaped", deliveries: deliveries(t, job) };
      continue;
    }
    const result = readJson(jobPath(t, job.id, "result.json"));
    jobs[j] = {
      deliveries: deliveries(t, job),
      phase: result?.status ?? "running",
      log: outputLines(t, job.id),
      text: outputText(t, job.id),
      notified: fs.existsSync(jobPath(t, job.id, "notified")),
      stalled: !result && !!readJson(jobPath(t, job.id, "progress.json"))?.stall,
      stallReported: !result && !!readJson(jobPath(t, job.id, "progress.json"))?.reported,
      duplicateStall: (() => {
        const alerts = t.messages
          .flatMap(({ message }) => message.details?.updates ?? [])
          .filter((u) => u.job_id === job.id && u.state === "stalled");
        return new Set(alerts.map((u) => u.id)).size !== alerts.length;
      })(),
    };
  }
  const watches = {};
  for (const j of JOBS) {
    const watch = t.watches.get(j);
    if (!watch) {
      watches[j] = { phase: "none" };
      continue;
    }
    const w = t.modules.watchRunner.readWatch(watchFile(t, watch));
    watches[j] = {
      phase: w.status,
      scanned: w.events.filter((event) => event.kind === "match").length,
      terminal: w.events.some((event) => event.kind === "terminal"),
    };
  }
  return { jobs, watches };
}

/** How many completions of this job reached any session, counting a cancel tool's result. */
function deliveries(t, job) {
  let count = job.reported ? 1 : 0;
  for (const { message } of t.messages)
    for (const update of message.details?.updates ?? [])
      if (update.kind === "job" && update.id === job.id) count++;
  return count;
}

// Model queries the comparison needs (queries.qnt).
function modelAttempt(s, key) {
  return s.attempts[key];
}
function ownerGone(s, owner) {
  if (owner === "Root") return false;
  const a = modelAttempt(s, attemptKey(owner.value));
  if (!a) return true;
  const live = ["Pending", "Starting", "Running", "Idle", "Stopping"].includes(a.phase);
  return !live || !a.proc;
}
const terminal = (phase) => ["JobFinished", "JobCancelled", "JobReaped"].includes(phase);
const REAL_PHASE = { JobRunning: "running", JobFinished: "completed", JobCancelled: "cancelled" };

function jobRule(move, model, real) {
  if (model.phase === "JobCancelled" && real.phase === "running") {
    if (move === "observeDeath") return "worker-death-leaves-job-running";
    if (move === "cancel") return "worker-cancel-leaves-job-running";
    if (move === "seal") return "worker-seal-leaves-job-running";
    if (move === "reap") return "worker-reap-leaves-job-running";
  }
  if (real.phase === "reaped") return "job-reaped-early";
  return "job-state-diverged";
}

function watchRule(move, model, real) {
  if (model.phase === "WatchDone" && real.phase === "running") {
    if (move === "jobReap") return "watch-never-completes-after-reap";
    if (move === "reap") return "watch-not-drained-on-worker-reap";
    if (move === "watchDone") return "watch-not-completed-when-drained";
  }
  if (model.phase === "Watching" && real.phase === "completed") return "watch-completed-early";
  return "watch-state-diverged";
}

const NO_MASKS = { jobs: new Set(), notified: new Set(), watches: new Set() };

/** The first difference between the model state and the real state, or undefined. */
function compare(step, real, masks = NO_MASKS) {
  const settlement = ownerSettlementStep(
    { status: "running", owner: "dead-owner", sequence: 0, events: [], droppedThrough: 0 },
    { type: "owner-stopped", owner: "dead-owner", reason: "dead-owner-reap", now: 0 },
  );
  if (settlement.state?.status !== "stopped")
    return { rule: "watch-owner-settlement-diverged", detail: { settlement } };
  const s = step.state;
  for (const j of JOBS) {
    if (masks.jobs.has(j)) continue;
    const m = s.jobs[j];
    const r = real.jobs[j];
    const detail = { job: j, model: m, real: r };
    if (!masks.notified.has(j) && r.deliveries > 1)
      return { rule: "completion-delivered-twice", detail };
    if (m.phase === "NoJob") {
      if (r.phase !== "none") return { rule: "job-state-diverged", detail };
      continue;
    }
    if (m.phase === "JobReaped") {
      if (r.phase !== "reaped") return { rule: "job-not-reaped", detail };
      continue;
    }
    if (r.phase === "reaped") {
      // A seal reaps the worker's finished jobs at once. The model reaps them later, but it
      // already allows that: the job ended and its owner is gone.
      if (terminal(m.phase) && ownerGone(s, m.owner)) continue;
      return { rule: jobRule(step.move, m, r), detail };
    }
    if (REAL_PHASE[m.phase] !== r.phase) return { rule: jobRule(step.move, m, r), detail };
    if (m.log !== r.log)
      return { rule: "job-output-diverged", detail: { ...detail, text: r.text } };
    if (r.duplicateStall) return { rule: "job-stall-delivered-twice", detail };
    if (m.phase === "JobRunning" && r.stalled !== (m.progressKnown && m.quiet === 2))
      return { rule: "job-progress-diverged", detail };
    if (m.stallNotified && !r.stallReported) return { rule: "job-stall-not-reported", detail };
    if (masks.notified.has(j)) continue;
    if (m.notified && !r.notified)
      return {
        rule: step.move === "jobNotify" ? "completion-not-marked-notified" : "notified-lost",
        detail,
      };
    // The cancel tool reports the cancelled job to its caller and marks it notified. That
    // counts as the notification, so only a running job must not be marked.
    if (r.notified && m.phase === "JobRunning") return { rule: "notified-before-terminal", detail };
  }
  for (const [attempt, a] of Object.entries(s.attempts)) {
    const owned = JOBS.filter(
      (j) =>
        !masks.jobs.has(j) &&
        s.jobs[j].owner !== "Root" &&
        attemptKey(s.jobs[j].owner.value) === attempt &&
        s.jobs[j].phase === "JobRunning",
    );
    const idle =
      a.phase === "Idle" && a.proc && !s.requests.some((request) => request.attempt === attempt);
    const expected =
      idle &&
      owned.length > 0 &&
      owned.every((j) => s.jobs[j].progressKnown && s.jobs[j].quiet === 2);
    const actual =
      progressProjection(
        !idle,
        owned.length > 0,
        owned.map((j) => ({
          job_id: j,
          status: real.jobs[j].phase,
          ...(real.jobs[j].stalled ? { stall: { since: 0 } } : {}),
        })),
      ).length > 0;
    if (actual !== expected)
      return { rule: "worker-stalled-wait-hidden", detail: { attempt, expected, actual } };
  }
  for (const j of JOBS) {
    if (masks.jobs.has(j) || masks.watches.has(j)) continue;
    const m = s.watches[j];
    const r = real.watches[j];
    const job = s.jobs[j];
    const detail = { job: j, model: m, real: r, modelJob: job, realJob: real.jobs[j] };
    if (m.phase === "NoWatch") {
      if (r.phase !== "none") return { rule: "watch-state-diverged", detail };
      continue;
    }
    if (r.phase === "none") return { rule: "watch-state-diverged", detail };
    if (m.phase === "Watching") {
      // The runner reads the whole backlog in one poll, where the model reads one line per
      // scan. Reading ahead is fine, and so is completing early once nothing is left to read.
      if (r.scanned < m.scanned || r.scanned > job.log)
        return { rule: "watch-scan-diverged", detail };
      if (r.phase === "running") continue;
      if (r.phase === "completed" && terminal(job.phase) && r.scanned === job.log) continue;
      return { rule: watchRule(step.move, m, r), detail };
    }
    if (r.phase !== "completed") return { rule: watchRule(step.move, m, r), detail };
    if (r.scanned !== m.scanned) return { rule: "watch-scan-diverged", detail };
  }
  return undefined;
}

// ------------------------------------------------------------------ Moves

/** Only process and worker-pane observations are doubled. Cleanup runs in production code. */
function workerBoundary(t, key) {
  const sessionId = sessionFor(t, key);
  const directory = join(t.dir, `worker-${key.replace("#", "-")}`);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const store = new t.modules.workerStore.TuiWorkerStore(directory);
  const manifest = {
    workerEpoch: "a".repeat(32),
    sessionFile: store.path("session.jsonl"),
    placement: {
      socketPath: t.callerSocket,
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%1",
      ownershipNonce: "b".repeat(64),
    },
    groupId: `subagent-job-${"c".repeat(24)}`,
  };
  fs.writeFileSync(manifest.sessionFile, JSON.stringify({ type: "session", id: sessionId }) + "\n");
  const tmux = new t.modules.workerTmux.TuiWorkerTmux();
  tmux.inspect = async () => ({ dead: true, panePid: 123, placement: manifest.placement });
  tmux.run = async () => "";
  tmux.jobManager = async () => t.manager;
  t.manager.ownerIsAlive = async (metadata) =>
    [...t.instances.values()].some((inst) => inst.alive && inst.sessionId === metadata.sessionId);
  t.manager.cleanupOwner = async (metadata) =>
    (await t.manager.ownerIsAlive(metadata)) ? "live" : "dead";
  const native = Object.create(t.modules.native.TuiNativeManager.prototype);
  native.tmux = tmux;
  native.confirmLaunch = () => {};
  native.settleFromRetained = () => false;
  native.manifest = () => manifest;
  const child = { state: "running", spec: {} };
  return { native, tmux, manifest, child };
}

class Refused extends Error {
  constructor(rule, detail) {
    super(rule);
    this.rule = rule;
    this.detail = detail;
  }
}

async function refuse(rule, operation, detail = {}) {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof Refused) throw error;
    throw new Refused(rule, {
      ...detail,
      error: String(error?.message ?? error).slice(0, 400),
    });
  }
}

const moves = {
  async parentCrash(t) {
    killInstance(t, "Root");
  },

  async parentRestart(t) {
    await startInstance(t, "Root");
  },

  async workerCrash(t, step) {
    killInstance(t, attemptKey(step.picks.a));
  },

  // The worker's cancel ends its run and cancels the jobs it owns (tui-worker-server.ts cancel).
  async cancel(t, step) {
    const key = attemptKey(step.picks.a);
    const inst = t.instances.get(key);
    if (!inst) return;
    await refuse("real-refused-worker-cancel", () => inst.controller.cancelOwnedActiveJobs());
  },

  // The worker's prepare_reap: its local controller cleans up its jobs, then it exits.
  // Replay the pure inventory/evidence protocol alongside the real controller below.
  async seal(t, step) {
    const key = attemptKey(step.picks.a);
    const inst = t.instances.get(key);
    if (!inst) return;
    try {
      await prepareWorkerReap(t, inst);
    } catch (error) {
      const message = String(error?.message ?? error);
      const left = watchesLeftAfterReap(t, inst, message);
      if (!left.length) throw sealRefusal(key, message);
      // #371 left these watches running after their jobs were reaped, and they block the seal.
      // A known rule stops them, as a fixed reap would have ended them, then seals again.
      const detail = { attempt: key, error: message.slice(0, 400) };
      if (!t.known.has(LEFT_WATCH_RULE)) throw new Refused(LEFT_WATCH_RULE, detail);
      t.noted.push({ rule: LEFT_WATCH_RULE, detail });
      stopWatches(t, left);
      await refuseSeal(key, () => prepareWorkerReap(t, inst));
    }
    killInstance(t, key);
  },

  async observeDeath(t, step) {
    const key = attemptKey(step.picks.a);
    const { native, child } = workerBoundary(t, key);
    await native.workerGone({}, child);
  },

  // Drive the real reap boundary. The worker pane is already dead. Job panes are not doubled.
  async reap(t, step) {
    const key = attemptKey(step.picks.a);
    const { tmux, manifest } = workerBoundary(t, key);
    await tmux.reap(manifest);
    for (const j of JOBS) {
      const job = t.jobs.get(j);
      if (job && job.owner === key) scan(t, j);
    }
  },

  async jobStart(t, step) {
    const j = step.picks.j;
    const key = ownerKey(step.picks.o);
    const inst = await instanceFor(t, key);
    const fifo = join(t.dir, `${j}.fifo`);
    run("mkfifo", ["-m", "600", fifo]);
    const details = await refuse("real-refused-job-start", () =>
      tool(inst, { action: "start", command: `cat ${quote(fifo)}`, name: `model ${j}` }),
    );
    t.jobs.set(j, {
      id: details.job_id,
      owner: key,
      fifo,
      lines: 0,
      clock: 0,
      cpu: 0,
      cpuKnown: true,
    });
    await waitFor(() => readJson(jobPath(t, details.job_id, "process.json")), 10_000);
    await t.manager.observeProgress(await t.manager.get(details.job_id));
    if (details.status !== "running" && details.status !== "starting")
      throw new Refused("job-start-not-running", { job: j, status: details.status });
  },

  async jobOutput(t, step) {
    const job = t.jobs.get(step.picks.j);
    const fd = await writer(job);
    job.lines++;
    fs.writeSync(fd, `line-${job.lines}\n`);
    const settled = await waitFor(
      () => outputLines(t, job.id) === job.lines && outputSettled(t, job.id),
      10_000,
    );
    if (!settled)
      throw new Refused("job-output-diverged", {
        job: step.picks.j,
        written: job.lines,
        logged: outputLines(t, job.id),
      });
    job.cpuKnown = true;
    await t.manager.observeProgress(await t.manager.get(job.id));
  },

  async jobQuiet(t, step) {
    const job = t.jobs.get(step.picks.j);
    job.clock++;
    job.cpuKnown = true;
    await t.manager.observeProgress(await t.manager.get(job.id));
  },

  async jobCpu(t, step) {
    const job = t.jobs.get(step.picks.j);
    job.cpu++;
    job.clock++;
    job.cpuKnown = true;
    await t.manager.observeProgress(await t.manager.get(job.id));
  },

  async jobUnknown(t, step) {
    const job = t.jobs.get(step.picks.j);
    job.cpuKnown = false;
    await t.manager.observeProgress(await t.manager.get(job.id));
  },

  async jobStallNotify(t, step) {
    const job = t.jobs.get(step.picks.j);
    await pollOnce(t.instances.get(job.owner));
    const since = readJson(jobPath(t, job.id, "progress.json"))?.stall?.since;
    const delivered = await waitFor(
      () =>
        t.messages.some(({ message }) =>
          message.details?.updates?.some((u) => u.id === `${job.id}:stall:${since}`),
        ),
      12_000,
    );
    if (!delivered) throw new Refused("job-stall-not-reported", { job: step.picks.j });
  },

  async jobFinish(t, step) {
    const job = t.jobs.get(step.picks.j);
    await writer(job);
    closeWriter(job);
    const result = await waitFor(() => readJson(jobPath(t, job.id, "result.json")), 15_000);
    if (!result) throw new Refused("job-finish-not-published", { job: step.picks.j });
  },

  async jobCancel(t, step) {
    const job = t.jobs.get(step.picks.j);
    const inst = t.instances.get(job.owner);
    await refuse("real-refused-job-cancel", () => tool(inst, { action: "cancel", job_id: job.id }));
    // The tool result reports the cancelled job to its caller. That is its one completion.
    job.reported = true;
    closeWriter(job);
  },

  // The real delivery: the poll's deliverTerminal enqueues the completion and quiet-state sends
  // it. The model's notified flag is the job's durable notified marker.
  async jobNotify(t, step) {
    const j = step.picks.j;
    if (!t.context.completionRaceChecked) {
      t.context.completionRaceChecked = true;
      const race = await t.modules.completionRace.completionRace();
      if (race.saved > 1)
        throw new Refused("completion-delivered-twice", { job: j, deliveries: race.saved });
      const restored = await t.modules.completionRace.completionRace("restore");
      console.log(`jobs two-Pi completion checks took ${race.elapsedMs + restored.elapsedMs} ms`);
      if (restored.saved > 1)
        throw new Refused("completion-delivered-twice", {
          job: j,
          deliveries: restored.saved,
          restored: true,
        });
    }
    const job = t.jobs.get(j);
    const inst = t.instances.get(job.owner);
    const delivered = () =>
      t.messages.filter(
        (m) =>
          m.sessionId === inst.sessionId &&
          m.message.details?.updates?.some((u) => u.kind === "job" && u.id === job.id),
      ).length;
    const before = delivered();
    // A job the cancel tool already reported is marked. The poll still runs, as a real Pi's
    // would, and must not deliver it again. The comparison counts the deliveries.
    if (fs.existsSync(jobPath(t, job.id, "notified"))) {
      await pollOnce(inst);
      await waitFor(() => delivered() > before, 1_000, 50);
      return;
    }
    await pollOnce(inst);
    // The producer writes its marker after the saved message acknowledges the wake.
    await waitFor(
      () => fs.existsSync(jobPath(t, job.id, "notified")),
      before > 0 ? 1_000 : 12_000,
      50,
    );
    if (fs.existsSync(jobPath(t, job.id, "notified"))) return;
    // A completion an earlier poll already delivered counts as delivered.
    throw new Refused(
      delivered() > 0 ? "completion-not-marked-notified" : "completion-not-delivered",
      { job: j, deliveries: delivered(), notifiedMarker: false },
    );
  },

  async jobReap(t, step) {
    const j = step.picks.j;
    const job = t.jobs.get(j);
    if (fs.existsSync(jobPath(t, job.id, "metadata.json"))) {
      const inst = t.instances.get(job.owner);
      const ownerCanAct = inst && step.before && canAct(step.before, job.owner);
      // The owner reaps through its tool. A job whose owner is gone has no owner session to
      // reap it, so it goes through the manager directly, as host-wide expiry does.
      await refuse("real-refused-job-reap", () =>
        ownerCanAct ? tool(inst, { action: "reap", job_id: job.id }) : t.manager.reap(job.id),
      );
    }
    // The next runner poll after the reap.
    scan(t, j);
  },

  async watch(t, step) {
    const j = step.picks.j;
    const job = t.jobs.get(j);
    const inst = t.instances.get(job.owner);
    const details = await refuse("real-refused-watch", () =>
      tool(inst, {
        action: "watch",
        job_id: job.id,
        patterns: [{ name: "line", match: "line-" }],
        from: "start",
        poll_ms: 250,
      }),
    );
    t.watches.set(j, { id: details.watch_id, sessionId: inst.sessionId });
  },

  async scan(t, step) {
    scan(t, step.picks.j);
  },

  async watchDone(t, step) {
    scan(t, step.picks.j);
  },
};

const LEFT_WATCH_RULE = "seal-refused-by-watch-left-after-reap";

/**
 * The jobs whose watches a seal refusal names, when every one is a watch of this session that
 * #371 left running after its job was reaped. Otherwise an empty list.
 */
function watchesLeftAfterReap(t, inst, message) {
  const named = message.match(/active watches: (.*)$/m);
  if (!named) return [];
  const ids = named[1].split(", ").map((id) => id.trim());
  const left = [];
  for (const id of ids) {
    const j = [...t.watches.keys()].find((job) => t.watches.get(job).id === id);
    const watch = j && t.watches.get(j);
    if (!watch || watch.sessionId !== inst.sessionId || !t.leftAfterReap.has(j)) return [];
    left.push(j);
  }
  return left;
}

/** Stop the watches and let the runner see the stop. */
function stopWatches(t, jobs) {
  for (const j of jobs) {
    fs.writeFileSync(`${watchFile(t, t.watches.get(j))}.stop`, "stop", { mode: 0o600 });
    scan(t, j);
  }
}

function sealRefusal(key, message) {
  const rule = /active watches/.test(message)
    ? "seal-refused-by-active-watch"
    : /active\/starting/.test(message)
      ? "seal-refused-by-running-job"
      : "real-refused-seal";
  return new Refused(rule, { attempt: key, error: message.slice(0, 400) });
}

async function refuseSeal(key, operation) {
  try {
    return await operation();
  } catch (error) {
    throw sealRefusal(key, String(error?.message ?? error));
  }
}

function canAct(s, key) {
  if (key === "Root") return s.up;
  const a = modelAttempt(s, key);
  return Boolean(a && a.phase === "Running" && a.proc);
}

/**
 * Scenario steps carry no picks. Read the job or attempt a move changed from the states before
 * and after it.
 */
function withPicks(step) {
  if (Object.keys(step.picks).length || !step.before) return step;
  const changed = (a, b) => JSON.stringify(a) !== JSON.stringify(b);
  const picks = {};
  const j = JOBS.find(
    (job) =>
      changed(step.before.jobs[job], step.state.jobs[job]) ||
      changed(step.before.watches[job], step.state.watches[job]),
  );
  if (j) {
    picks.j = j;
    picks.o = step.state.jobs[j].owner;
  }
  const requests = (s, key) =>
    s.requests
      .filter((r) => r.attempt === key)
      .map((r) => r.kind)
      .sort();
  // Cancelling an idle worker may change only its open requests.
  const a = Object.keys(step.state.attempts).find(
    (key) =>
      changed(step.before.attempts[key], step.state.attempts[key]) ||
      changed(requests(step.before, key), requests(step.state, key)),
  );
  if (a) {
    const at = a.lastIndexOf("#");
    picks.a = [a.slice(0, at), Number(a.slice(at + 1))];
  }
  return { ...step, picks };
}

// Masks the part of the state a known mismatch is about. Returns false when it names no job.
function mask(masks, mismatch) {
  const j = mismatch.detail?.job;
  if (!JOBS.includes(j)) return false;
  if (/notified|completion/.test(mismatch.rule)) masks.notified.add(j);
  else if (mismatch.rule.startsWith("watch-")) masks.watches.add(j);
  else masks.jobs.add(j);
  return true;
}

function cleanupGuardMismatches(modules) {
  const record = {
    metadata: {
      id: "j1",
      sessionId: "worker",
      ownerPid: 42,
      ownerToken: "owner-start-token",
    },
    status: "completed",
    result: { status: "completed" },
  };
  const mismatches = [];
  for (const owner of ["live", "absent", "unknown", "dead"]) {
    const result = modules.cleanup.step(modules.cleanup.initial("session", "worker"), {
      type: "inventory",
      mode: "dead",
      records: [record],
      owners: { j1: owner },
    });
    const expected = owner === "dead";
    if (result.accepted !== expected)
      mismatches.push({ rule: "dead-cleanup-inventory-owner-proof", detail: { owner } });
  }
  const preflight = modules.cleanup.step(modules.cleanup.initial("session", "worker"), {
    type: "inventory",
    mode: "dead",
    records: [record],
    owners: { j1: "dead" },
  });
  for (const owner of ["live", "absent", "unknown", "dead"]) {
    const result = modules.cleanup.step(preflight.state, {
      type: "dead-record",
      record,
      owner,
    });
    const expected = owner === "dead";
    if (result.accepted !== expected)
      mismatches.push({ rule: "dead-cleanup-locked-owner-proof", detail: { owner } });
  }
  return mismatches;
}

export async function replay(steps, context, options = {}) {
  const known = options.known ?? new Set();
  const masks = { jobs: new Set(), notified: new Set(), watches: new Set() };
  const t = newTrace(context);
  progressTrace = t;
  // Known mismatches a move noted and resynced on its own.
  t.known = known;
  t.noted = [];
  // Jobs whose watch #371 left running after the job was reaped.
  t.leftAfterReap = new Set();
  const mismatches = [];
  const covered = new Set();
  if (!context.cleanupGuardChecked) {
    context.cleanupGuardChecked = true;
    mismatches.push(
      ...cleanupGuardMismatches(context.modules).map((mismatch) => ({
        ...mismatch,
        step: 0,
        move: "workerCleanup",
      })),
    );
    covered.add("workerCleanupInventoryProof");
    covered.add("workerCleanupLockedProof");
  }
  let lastStep = 0;
  try {
    await startInstance(t, "Root");
    for (const raw of steps.slice(1)) {
      const handler = moves[raw.move];
      if (!handler) continue;
      const step = withPicks(raw);
      if (step.picks.j && masks.jobs.has(step.picks.j)) continue;
      covered.add(step.move);
      lastStep = step.index;
      const at = { step: step.index, move: step.move };
      let mismatch;
      try {
        await handler(t, step);
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        mismatch = { rule: error.rule, detail: error.detail };
      }
      for (const noted of t.noted.splice(0)) mismatches.push({ ...noted, ...at });
      // A known mismatch masks what it is about, then the comparison runs on the rest.
      if (mismatch) {
        mismatches.push({ ...mismatch, ...at });
        if (!known.has(mismatch.rule) || !mask(masks, mismatch)) break;
      }
      let diff = compare(step, realState(t), masks);
      let stop = false;
      for (let round = 0; diff; round++) {
        mismatches.push({ rule: diff.rule, ...at, detail: diff.detail });
        if (!known.has(diff.rule) || round > 3 || !mask(masks, diff)) {
          stop = true;
          break;
        }
        if (diff.rule === "watch-never-completes-after-reap") t.leftAfterReap.add(diff.detail.job);
        diff = compare(step, realState(t), masks);
      }
      if (stop) break;
    }
  } finally {
    await endTrace(t);
  }
  return {
    mismatches,
    covered: [...covered].filter((move) => RELEVANT.has(move)),
    lastStep,
  };
}
