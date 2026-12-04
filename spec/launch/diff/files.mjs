// Differential adapter for the file level of the launch protocol. It needs no tmux and no
// processes, so it also runs in the nix sandbox.
//
// After every step it writes the files the model says the launch wrote, in a real worker
// directory layout, and then asks the real code what it concludes from them:
//   claim          TaskNameStore.claim for the attempt that takes the name. It must accept
//   manifest       TuiWorkerStore.writeManifest, which validates it
//   a Failed attempt   TuiNativeManager.neverStarted, the proof that it did nothing
//   begin          the resume path's choice of session for the successor
//                  (relaunchUnstarted without a manifest, launchSuccessor with one)
// Processes, receipts and the order of the launcher's own writes are covered by tui.mjs.
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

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
export async function setup() {
  const { TuiNativeManager } = await import(join(repo, "subagent/tui-native.ts"));
  const { TuiWorkerStore } = await import(join(repo, "subagent/tui-worker-store.ts"));
  const { TaskNameStore } = await import(join(repo, "subagent/task-name-store.ts"));
  real = { manager: Object.create(TuiNativeManager.prototype), TuiWorkerStore, TaskNameStore };
  return { scratch: mkdtempSync(join(tmpdir(), "lf-")) };
}

export async function teardown(ctx) {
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
    };
    return Object.assign(this.children[n], { state: STATE[a.rec], started: a.started });
  }

  // Bring the files of attempt n up to the model state. Files are only ever added.
  sync(n, a, state) {
    const dir = this.dir(n);
    const file = (name) => join(dir, name);
    const write = (name, text) =>
      existsSync(file(name)) || writeFileSync(file(name), text, { mode: 0o600 });
    if (a.lock && !existsSync(dir)) mkdirSync(dir, { mode: 0o700 });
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
    if (state.name === n && this.name !== n) {
      const identity = manifestOf(dir, n);
      return new real.TaskNameStore(dir, identity).claim(TASK).then(() => {
        this.name = n;
      });
    }
  }

  neverStarted(n, a) {
    return real.manager.neverStarted(this.child(n, a));
  }

  // The dead worker branch of the prompt/resume operation: which session the successor
  // resumes. The model only begins once the old worker is gone, so it is dead here.
  successor(p, a) {
    const c = this.child(p, a);
    const manifest = real.manager.manifest(c);
    if (!manifest) {
      if (!real.manager.neverStarted(c)) return { refused: true };
      return { sessionFile: c.resumeSessionFile };
    }
    return { sessionFile: manifest.sessionFile };
  }
}

export async function replay(steps, ctx) {
  const trace = new Trace(ctx);
  const covered = new Set();
  const mismatches = [];
  const fail = (step, rule, detail) =>
    mismatches.push({ rule, step: step.index, move: step.move, detail });
  try {
    for (const step of steps.slice(1)) {
      if (step.move === "refused") continue;
      covered.add(step.move);
      const { state, before } = step;
      if (step.move === "begin") {
        const n = step.arg;
        const a = state.atts[n];
        let resume = {};
        if (n > 1) {
          resume = trace.successor(n - 1, before.atts[n - 1]);
          if (resume.refused) {
            fail(step, "begin-refused", {});
            break;
          }
        }
        const source = resume.sessionFile
          ? Number.parseInt(resume.sessionFile.split("/").at(-2), 16)
          : 0;
        const prompt = resume.sessionFile ? "PromptContinue" : "PromptTask";
        trace.child(n, a).resumeSessionFile = resume.sessionFile;
        if (prompt !== a.prompt || source !== a.source) {
          fail(step, "successor-after-begin", {
            model: [a.prompt, a.source],
            real: [prompt, source],
          });
          break;
        }
      }
      let mismatch;
      for (const [key, a] of Object.entries(state.atts)) {
        const n = Number(key);
        try {
          await trace.sync(n, a, state);
        } catch (error) {
          mismatch = ["claim-refused", { attempt: n, error: String(error).slice(0, 300) }];
          break;
        }
        if (a.rec === "RecFailed" && trace.neverStarted(n, a) !== a.noEffect) {
          mismatch = [`noEffect-after-${step.move}`, { attempt: n, model: a.noEffect }];
          break;
        }
      }
      if (mismatch) {
        fail(step, ...mismatch);
        break;
      }
    }
  } finally {
    rmSync(trace.root, { recursive: true, force: true });
  }
  return { mismatches, covered: [...covered] };
}
