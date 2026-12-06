// Differential adapter for the file level of the launch protocol. It needs no tmux and no
// processes, so it also runs in the nix sandbox.
//
// After every step it writes the files the model says the launch wrote, in a real worker
// directory layout, and then asks the real code what it concludes from them:
//   claim          TaskNameStore.claim for the attempt that takes the name. It must accept
//   manifest       TuiWorkerStore.writeManifest, which validates it
//   confirm/fail/stop/adopt   launch-record transitions read real fixture receipts
//   begin          the resume path's choice of session for the successor. Without a
//                  manifest the real relaunchUnstarted decides, with launchSuccessor stubbed.
//                  With one it is the manifest's session, as in the operation's dead branch
//   every step     the task name record names the attempt the model says
// Process behavior and the order of the launcher's own writes are covered by tui.mjs.
//
// After a known mismatch the trace goes on. The diverged field of that attempt is masked for
// the rest of the trace, and a successor of an attempt with a masked field starts the way the
// model says, since the real decision about it already diverged.
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Outcome } from "./outcome.mjs";

export const name = "files";
export const scenarios = true;
export const traces = 200;
export const maxSteps = 30;

const repo = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const OWNER = "launch-diff-owner";
const TASK = "Launch diff task";
const hex = (n, width = 24) => n.toString(16).padStart(width, "0");
const TASK_ID = `subagent-task-${hex(0xa)}`;
const childId = (n) => `subagent-child-${hex(n)}`;

let real;
let savedAgentDir;
export async function setup() {
  const scratch = mkdtempSync(join(tmpdir(), "lf-"));
  // tui-native loads quiet-state, which reads extension defaults from the agent directory
  // at import. Point it at an empty one so the real user's directory is never read.
  savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(scratch, "agent-unused");
  const { TuiNativeManager } = await import(join(repo, "subagent/tui-native.ts"));
  const { TuiWorkerStore } = await import(join(repo, "subagent/tui-worker-store.ts"));
  const { TaskNameStore } = await import(join(repo, "subagent/task-name-store.ts"));
  const launch = await import(join(repo, "subagent/launch-record.ts"));
  const manager = Object.create(TuiNativeManager.prototype);
  // relaunchUnstarted ends in launchSuccessor. Return what it was asked to resume.
  manager.launchSuccessor = async (_owner, _group, _child, _signal, resume) => resume;
  real = { manager, TuiWorkerStore, TaskNameStore, launch };
  return { scratch };
}

export async function teardown(ctx) {
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  rmSync(ctx.scratch, { recursive: true, force: true });
}

function manifestOf(dir, n) {
  return {
    protocol: 1,
    ownerSessionId: OWNER,
    taskId: TASK_ID,
    groupId: `subagent-job-${hex(n)}`,
    childId: childId(n),
    attempt: n,
    runtimeId: `tui-${hex(n)}`,
    workerEpoch: hex(n, 32),
    controlSocket: join(dir, "control.sock"),
    controlToken: hex(n, 64),
    sessionFile: join(dir, "session.jsonl"),
    placement: {
      socketPath: "/tmp/launch-diff.sock",
      serverEpoch: "1:1",
      sessionId: "$1",
      windowId: `@${n}`,
      paneId: `%${n}`,
      ownershipNonce: hex(n, 64),
    },
    panePid: 1,
    paneProcessToken: "1:1",
    presentation: "background",
    execution: "tmux",
    launchMode: "none",
    acceptance: [],
    tools: ["read"],
    cleanupWorktreesOnReap: false,
    automaticWorktrees: false,
    activityCwd: dir,
  };
}

const STATE = { RecLaunching: "launching", RecStarted: "running", RecFailed: "failed" };

class Trace {
  constructor(ctx) {
    this.root = mkdtempSync(join(ctx.scratch, "t"));
    mkdirSync(join(this.root, "workers"), { mode: 0o700 });
    this.children = {};
    this.name = 0;
  }

  dir(n) {
    return join(this.root, "workers", hex(n));
  }

  child(n, a) {
    this.children[n] ??= {
      childId: childId(n),
      taskId: TASK_ID,
      attempt: n,
      directory: this.dir(n),
      spec: { task: TASK, cwd: this.root, tools: ["read"], acceptance: [] },
      operatorCapability: "0".repeat(64),
      notifiedSequence: 0,
      started: false,
      launch: real.launch.doBegin(String(a.epoch), 30_000).launch,
      failing: false,
    };
    const child = this.children[n];
    child.state =
      STATE[
        { launching: "RecLaunching", started: "RecStarted", failed: "RecFailed" }[child.launch.rec]
      ];
    return child;
  }

  // Bring the files of attempt n up to the model state. Files are only ever added.
  sync(n, a, state) {
    const dir = this.dir(n);
    const file = (name) => join(dir, name);
    const write = (name, text) =>
      existsSync(file(name)) || writeFileSync(file(name), text, { mode: 0o600 });
    if (!existsSync(dir)) mkdirSync(dir, { mode: 0o700 });
    if (a.lock) write("launch.lock", "allocated\n");
    if (a.session && !existsSync(file("session.jsonl"))) {
      const source = a.source > 0 ? join(this.dir(a.source), "session.jsonl") : undefined;
      if (source && existsSync(source)) copyFileSync(source, file("session.jsonl"));
      else write("session.jsonl", "");
    }
    if (a.intent) write("launch-intent.json", "{}\n");
    if (a.paneMade) write("launch-pane.json", "{}\n");
    if (a.manifest && !existsSync(file("manifest.json")))
      new real.TuiWorkerStore(dir).writeManifest(manifestOf(dir, n));
    if (a.ready) write("launch-ready", "ready\n");
    if (a.abort) write("launch-abort", "abort\n");
    if (a.dispatched && !existsSync(file("dispatched"))) {
      write("dispatched", "");
      appendFileSync(file("session.jsonl"), `${JSON.stringify({ fakeTurn: a.prompt })}\n`);
    }
    const workerState = new real.TuiWorkerStore(dir).readState(false);
    if (a.queued) {
      const requestId = `initial:${childId(n)}`;
      workerState.receipts[`model:${requestId}`] = {
        digest: "fixture",
        response: {
          protocol: 1,
          requestId,
          workerEpoch: hex(n, 32),
          ok: true,
          receipt: a.dispatched ? "accepted" : "queued",
        },
      };
    }
    new real.TuiWorkerStore(dir).writeState(workerState);
    if (state.name === n && this.name !== n) {
      const identity = manifestOf(dir, n);
      return new real.TaskNameStore(dir, identity).claim(TASK).then(() => {
        this.name = n;
      });
    }
  }

  transition(step) {
    if (step.move === "parentCrash") {
      for (const child of Object.values(this.children)) child.failing = false;
      return;
    }
    if (!["confirm", "fail", "stopFailed", "adopt"].includes(step.move)) return;
    const n = step.arg;
    const child = this.child(n, step.state.atts[n]);
    const state = { launch: child.launch, failing: child.failing };
    const evidence = {
      epoch: String(step.state.epoch),
      dispatch: real.launch.readInitialDispatch(child.directory, child.childId),
      processAlive: ["PaneGate", "PaneWorker"].includes(
        (step.move === "fail" ? step.before : step.state).atts[n].pane,
      ),
    };
    const action = {
      confirm: "doConfirm",
      fail: "doFail",
      stopFailed: "doStopFailed",
      adopt: "doAdopt",
    }[step.move];
    const result = real.launch[action](state, evidence);
    child.failing = result.failing;
    real.launch.setLaunchRecord(child, result.launch);
  }

  // The dead worker branch of the prompt/resume operation: which session the successor
  // resumes. The model only begins once the old worker is gone, so it is dead here.
  async successor(p, a) {
    const c = this.child(p, a);
    const manifest = real.manager.manifest(c);
    if (!real.launch.launchDidNothing(c.launch)) {
      if (real.launch.launchStarted(c.launch) && manifest)
        return { sessionFile: manifest.sessionFile };
      return { refused: "Launch effect is undecided" };
    }
    const group = { id: `subagent-job-${hex(p)}`, owner: OWNER, children: [c] };
    try {
      const resume = await real.manager.relaunchUnstarted(OWNER, group, c, {});
      return { sessionFile: resume.sessionFile };
    } catch (error) {
      return { refused: String(error.message ?? error) };
    }
  }

  // The attempt the task name record names, 0 for none.
  nameHolder() {
    const dir = join(this.root, "task-names");
    if (!existsSync(dir)) return 0;
    const records = readdirSync(dir).filter((file) => /^[a-f0-9]{64}\.json$/.test(file));
    if (records.length === 0) return 0;
    return JSON.parse(readFileSync(join(dir, records[0]), "utf8")).attempt;
  }
}

// The session a successor starts from, the way the model chose it.
const modelSession = (trace, a) =>
  a.source > 0 ? join(trace.dir(a.source), "session.jsonl") : undefined;

// Begin: the real choice of session for the successor must be the model's.
async function begin(trace, step, outcome) {
  const n = step.arg;
  const a = step.state.atts[n];
  if (n === 1) return true;
  const previous = step.before.atts[n - 1];
  if (outcome.masked.has(n - 1)) {
    trace.child(n, a).resumeSessionFile = modelSession(trace, a);
    return true;
  }
  const resume = await trace.successor(n - 1, previous);
  if (resume.refused) {
    if (!outcome.report(step, "begin-refused", resume, n - 1, "begin")) return false;
    trace.child(n, a).resumeSessionFile = modelSession(trace, a);
    return true;
  }
  const source = resume.sessionFile ? Number.parseInt(resume.sessionFile.split("/").at(-2), 16) : 0;
  const prompt = resume.sessionFile ? "PromptContinue" : "PromptTask";
  trace.child(n, a).resumeSessionFile = resume.sessionFile;
  if (prompt === a.prompt && source === a.source) return true;
  const detail = { model: [a.prompt, a.source], real: [prompt, source] };
  if (!outcome.report(step, "successor-after-begin", detail, n - 1, "begin")) return false;
  trace.child(n, a).resumeSessionFile = modelSession(trace, a);
  return true;
}

// Every other step: the files, the name record and the no-effect proofs.
async function compare(trace, step, outcome) {
  const { state } = step;
  for (const [key, a] of Object.entries(state.atts)) {
    const n = Number(key);
    try {
      await trace.sync(n, a, state);
    } catch (error) {
      const detail = { attempt: n, error: String(error).slice(0, 300) };
      if (!outcome.report(step, "claim-refused", detail, n, "name")) return false;
      trace.name = state.name;
    }
  }
  trace.transition(step);
  for (const [key, a] of Object.entries(state.atts)) {
    const n = Number(key);
    if (a.rec !== "RecFailed" || outcome.isMasked(n, "noEffect")) continue;
    if (real.launch.launchDidNothing(trace.child(n, a).launch) === a.noEffect) continue;
    // B1 is about attempts with a manifest. Any other divergence must not hide behind it.
    const rule = `noEffect-after-${step.move}${a.manifest ? "" : "-no-manifest"}`;
    if (!outcome.report(step, rule, { attempt: n, model: a.noEffect }, n, "noEffect")) return false;
  }
  const holder = trace.nameHolder();
  if (holder === state.name || outcome.isMasked(0, "name")) return true;
  const detail = { model: state.name, real: holder };
  return outcome.report(step, `name-after-${step.move}`, detail, 0, "name");
}

export async function replay(steps, ctx, { known = () => false } = {}) {
  const trace = new Trace(ctx);
  const covered = new Set();
  const outcome = new Outcome(known);
  try {
    for (const step of steps.slice(1)) {
      if (step.move === "refused") continue;
      covered.add(step.move);
      if (step.move === "begin" && !(await begin(trace, step, outcome))) break;
      if (!(await compare(trace, step, outcome))) break;
      outcome.stepDone();
    }
  } finally {
    rmSync(trace.root, { recursive: true, force: true });
  }
  return { mismatches: outcome.mismatches, covered: [...covered], continued: outcome.continued };
}
