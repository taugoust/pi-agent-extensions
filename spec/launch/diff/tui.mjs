// Differential adapter for the TUI worker launch (subagent/tui-worker-tmux.ts launch and
// subagent/tui-native.ts around it).
//
// Each parent epoch is a real process (launcher.mjs) that runs the real launch code on a
// private tmux server. The gate shell is the real one, and it waits on the real parent PID.
// When the gate opens it execs a stand-in for Pi (fake-worker.mjs) through a launcher in the
// Nix store, which answers the real control socket protocol.
//
// How model moves map to real actions:
//   begin          the resume path picks the successor's session (real decisions), then the
//                  launcher saves the attempt as launching
//   lock .. claim  the launcher continues to the next write of the real launch
//   release        the launcher writes launch-ready
//   prompt         the launcher waits for the worker and sends initial:<childId>. After a
//                  restart the real observe tick does it
//   confirm        the save of `started` lands, or after a restart one observe tick
//   fail           an exception at the launcher's current step. After the commit point with
//                  the worker already dead, the real startup wait has to notice on its own.
//                  After a restart there is no real move, so the adapter reports it
//   stopFailed     the launcher's catch block: stopFailedLaunch and the save
//   adopt          one observe tick of the restarted parent
//   parentCrash    SIGKILL of the launcher process
//   parentRestart  a new launcher process
//   gateExec       the worker may start. gateTimeout kills the gate shell
//   boot, dispatch the stand-in becomes ready, dispatches its queued prompts
//   workerDie      SIGKILL of the worker
//
// After every step the adapter compares the model with the real files, the persisted group
// record, the processes in tmux, the worker's receipts and the real decision functions.
// Process changes the environment makes get a moment to land. What a parent move does must
// be done when the real call returns.
//
// Probes ask the real code things the model decides without a move:
//   boot           before the worker is ready, the real startup wait must not let the
//                  prompt out (waitReady with a short timeout)
//   parentRestart  the real launch, run again on a launch the dead parent left, must stop at
//                  launch.lock
//   any step       a restarted parent's refresh tick (observe) on a launch whose worker runs
//                  but isn't ready must change nothing
//
// After a known mismatch the trace goes on. The diverged field of that attempt is masked for
// the rest of the trace. A successor of an attempt with a masked field starts the way the
// model says. A launch the restarted parent can't give up on (L1) is given up by the adapter
// the way the model says, with the real stopFailedLaunch.
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Outcome } from "./outcome.mjs";

export const name = "tui";
export const sandbox = false;
export const scenarios = true;
export const traces = 16;
export const maxSteps = 30;

const here = dirname(fileURLToPath(import.meta.url));
const OWNER = "launch-diff-owner";
const TASK = "Launch diff task";
const hex = (n) => n.toString(16).padStart(24, "0");
const TASK_ID = `subagent-task-${hex(0xa)}`;
const childId = (n) => `subagent-child-${hex(n)}`;
const groupId = (n) => `subagent-job-${hex(n)}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Moves after which processes change on their own, a moment later.
const SETTLING = new Set([
  "parentCrash",
  "gateExec",
  "gateTimeout",
  "boot",
  "dispatch",
  "workerDie",
  "fail",
]);
const LAUNCH_POINTS = {
  lock: "launch.lock",
  session: "session.jsonl",
  intent: "launch-intent.json",
  pane: "launch-pane.json",
  manifest: "manifest.json",
  claim: "claim",
  release: "launch-ready",
};

// A launcher in the Nix store that runs the stand-in. launch() accepts nothing else.
function storeLauncher(scratch) {
  if (process.env.LAUNCH_DIFF_LAUNCHER) return process.env.LAUNCH_DIFF_LAUNCHER;
  const script = join(scratch, "launch-diff-worker");
  writeFileSync(script, '#!/bin/sh\nexec "$LAUNCH_DIFF_NODE" "$LAUNCH_DIFF_WORKER" "$@"\n');
  chmodSync(script, 0o755);
  const added = spawnSync("nix", ["store", "add", script], { encoding: "utf8" });
  if (added.status !== 0) throw new Error(`nix store add failed: ${added.stderr}`);
  return added.stdout.trim();
}

function tmux(ctx, args) {
  return spawnSync("tmux", ["-S", ctx.socket, ...args], { encoding: "utf8", env: ctx.env });
}

export async function setup() {
  const scratch = mkdtempSync(join(tmpdir(), "ld-"));
  const shell = existsSync("/bin/sh") ? "/bin/sh" : "sh";
  const ctx = {
    scratch,
    socket: join(scratch, "tmux.sock"),
    launcher: storeLauncher(scratch),
    env: {
      ...process.env,
      SHELL: shell,
      LAUNCH_DIFF_NODE: process.execPath,
      LAUNCH_DIFF_WORKER: join(here, "fake-worker.mjs"),
    },
  };
  delete ctx.env.TMUX;
  delete ctx.env.TMUX_PANE;
  const started = tmux(ctx, [
    "-f",
    "/dev/null",
    "new-session",
    "-d",
    "-s",
    "diff",
    "-x",
    "200",
    "-y",
    "60",
    "sleep 100000000",
  ]);
  if (started.status !== 0) throw new Error(`tmux failed to start: ${started.stderr}`);
  tmux(ctx, ["set-option", "-g", "default-shell", shell]);
  const pid = tmux(ctx, ["display-message", "-p", "#{pid}"]).stdout.trim();
  const pane = tmux(ctx, ["display-message", "-p", "-t", "diff", "#{pane_id}"]).stdout.trim();
  ctx.callerEnv = { TMUX: `${ctx.socket},${pid},0`, TMUX_PANE: pane };
  return ctx;
}

export async function teardown(ctx) {
  tmux(ctx, ["kill-server"]);
  rmSync(ctx.scratch, { recursive: true, force: true });
}

// ---------------------------------------------------------------- One trace
export class Trace {
  constructor(ctx) {
    this.ctx = ctx;
    this.root = mkdtempSync(join(ctx.scratch, "t"));
    chmodSync(this.root, 0o700);
    for (const dir of ["groups", "workers"]) mkdirSync(join(this.root, dir), { mode: 0o700 });
    this.epoch = 0;
    this.proc = undefined;
    this.inflight = undefined; // { n, point } of the launch the live launcher is paused in
    this.caller = undefined;
    this.cmdSeq = 0;
    this.givenUp = new Set(); // attempts the model gave up on after a restart (L1)
    this.probed = new Set(); // attempts whose startup wait was probed
    this.probes = new Set(); // which probes ran, reported with the covered moves
  }

  dir(n) {
    return join(this.root, "workers", hex(n));
  }

  file(n, name) {
    return join(this.dir(n), name);
  }

  group(n) {
    try {
      return JSON.parse(readFileSync(join(this.root, "groups", `${groupId(n)}.json`), "utf8"));
    } catch {
      return undefined;
    }
  }

  writeGroup(g) {
    const path = join(this.root, "groups", `${g.id}.json`);
    writeFileSync(`${path}.tmp`, JSON.stringify(g), { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  }

  // ---------------------------------------------------------------- The launcher process
  async startLauncher() {
    this.epoch++;
    this.mailbox = join(this.root, `mailbox-${this.epoch}`);
    mkdirSync(this.mailbox, { mode: 0o700 });
    writeFileSync(
      join(this.mailbox, "config.json"),
      JSON.stringify({
        root: this.root,
        owner: OWNER,
        launcher: this.ctx.launcher,
        extension: join(here, "fake-worker.mjs"),
      }),
    );
    this.cmdSeq = 0;
    this.statusSeq = 0;
    const agentDir = join(this.root, "agent");
    mkdirSync(agentDir, { recursive: true, mode: 0o700 });
    this.proc = spawn(
      process.execPath,
      [
        "--experimental-transform-types",
        "--no-warnings",
        "--import",
        join(here, "stubs.mjs"),
        join(here, "launcher.mjs"),
        this.mailbox,
      ],
      {
        stdio: ["ignore", "ignore", "pipe"],
        env: { ...this.ctx.env, PI_SUBAGENT_TEST_AGENT_DIR: agentDir },
      },
    );
    this.stderr = "";
    this.proc.stderr.on("data", (bytes) => {
      this.stderr = (this.stderr + bytes.toString()).slice(-4000);
    });
    this.exited = new Promise((resolve) => this.proc.once("exit", resolve));
    const status = await this.status(30_000);
    if (status.point !== "idle") throw new Error(`Launcher did not start: ${status.point}`);
    if (!this.caller) {
      const caller = await this.command({ action: "caller", env: this.ctx.callerEnv });
      if (caller.error) throw new Error(`No caller placement: ${caller.error}`);
      this.caller = caller.result;
    }
  }

  async killLauncher() {
    if (!this.proc) return;
    this.proc.kill("SIGKILL");
    await this.exited;
    this.proc = undefined;
    this.inflight = undefined;
    this.givenUp.clear();
  }

  async status(timeoutMs = 20_000) {
    const path = join(this.mailbox, "status.json");
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        const status = JSON.parse(readFileSync(path, "utf8"));
        if (status.seq > this.statusSeq) {
          this.statusSeq = status.seq;
          return status;
        }
      } catch {}
      if (Date.now() > deadline)
        throw new Error(`Launcher gave no status in ${timeoutMs} ms. ${this.stderr}`);
      await sleep(5);
    }
  }

  async command(cmd, timeoutMs) {
    this.cmdSeq++;
    const path = join(this.mailbox, "cmd.json");
    writeFileSync(`${path}.tmp`, JSON.stringify({ seq: this.cmdSeq, ...cmd }));
    renameSync(`${path}.tmp`, path);
    const status = await this.status(timeoutMs);
    return status;
  }

  // ---------------------------------------------------------------- Real decisions
  async decide(n) {
    const status = await this.command({ action: "decide", group: groupId(n) });
    if (status.error) throw new Error(status.error);
    return status.result;
  }

  // The dead worker branch of the prompt/resume operation (tui-native.ts, op prompt or
  // resume). Returns the session the successor resumes, or a refusal.
  async successorOf(p) {
    const g = this.group(p);
    const c = g.children[0];
    const decision = await this.decide(p);
    const inspected = await this.command({ action: "inspect", group: groupId(p) });
    if (inspected.error) return { refused: inspected.error };
    const dead = !decision.manifest || c.reaped || inspected.result.dead;
    if (!dead) return { refused: "Worker is still live" };
    // A recorded no-effect failure keeps its own source even with a manifest.
    if (!decision.manifest || decision.noEffect) {
      if (decision.unstarted.refused) return { refused: decision.unstarted.refused };
      return { sessionFile: decision.unstarted.sessionFile ?? undefined };
    }
    // A manifest: launchSuccessor from its session, after workerGone.
    if (!c.reaped) await this.command({ action: "workerGone", group: groupId(p) });
    return { sessionFile: decision.manifest };
  }

  // ---------------------------------------------------------------- Steps
  // Sends a command to the launcher and checks where it stopped. `kind` says whether the
  // paused command is the launcher's own launch or an observe tick.
  async expectPoint(step, cmd, want, timeoutMs = 40_000) {
    const { move, arg: n } = step;
    const kind = cmd.action === "observe" ? "observe" : (this.inflight?.kind ?? "launch");
    let status;
    try {
      status = await this.command(cmd, timeoutMs);
    } catch (error) {
      return { rule: `${move}-timed-out`, detail: { want, error: String(error).slice(0, 600) } };
    }
    this.inflight = status.point === "idle" ? undefined : { n, point: status.point, kind };
    if (status.point !== want)
      return {
        rule: `${move}-reached-${status.point}`,
        detail: { want, error: status.error?.slice(0, 600), result: status.result },
      };
  }

  async act(step, outcome) {
    const { move, arg: n } = step;
    const expectPoint = (cmd, want, timeoutMs) => this.expectPoint(step, cmd, want, timeoutMs);
    const mine = this.inflight?.n === n;
    const ownLaunch = mine && this.inflight.kind === "launch";
    // A paused launcher reads any command as the next step of its launch, so only moves
    // that continue that launch may send one.
    const ENVIRONMENT = ["parentCrash", "parentRestart", "gateExec", "gateTimeout", "boot"];
    const continues =
      move in LAUNCH_POINTS ||
      move === "stopFailed" ||
      (mine && ["prompt", "confirm", "fail", "adopt"].includes(move));
    if (this.inflight && !continues && ![...ENVIRONMENT, "dispatch", "workerDie"].includes(move))
      return { rule: `${move}-while-paused`, detail: this.inflight };
    switch (move) {
      case "parentCrash":
        return this.killLauncher();
      case "parentRestart":
        await this.startLauncher();
        return this.probeRelaunch(step.state);
      case "gateExec": {
        writeFileSync(this.file(n, "fake-start"), "");
        if (!(await this.until(() => existsSync(this.file(n, "fake.pid")), 8000)))
          return { rule: "gateExec-no-worker", detail: {} };
        return;
      }
      case "gateTimeout": {
        const pane = this.paneProcess(n);
        if (pane.pid) process.kill(pane.pid, "SIGTERM");
        return;
      }
      case "boot": {
        const probe = await this.probeBoot(n);
        writeFileSync(this.file(n, "fake-booted"), "");
        return probe;
      }
      case "dispatch": {
        writeFileSync(this.file(n, "fake-dispatch"), "");
        await this.until(() => !existsSync(this.file(n, "fake-dispatch")), 5000);
        return;
      }
      case "workerDie": {
        const pid = Number(readFileSync(this.file(n, "fake.pid"), "utf8"));
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
        return;
      }
      case "begin":
        return this.begin(n, step.state, outcome);
      case "lock":
      case "session":
      case "intent":
      case "pane":
      case "manifest":
      case "claim":
      case "release":
        return expectPoint({ action: "go" }, LAUNCH_POINTS[move]);
      case "prompt":
        // A prompt already dispatched is an unchanged resend, not a confirm step.
        if (step.before.atts[n].dispatched) return;
        if (mine) return expectPoint({ action: "go" }, "idle");
        return expectPoint({ action: "observe", group: groupId(n) }, "idle");
      case "confirm":
        return expectPoint({ action: "observe", group: groupId(n) }, "idle");
      case "fail":
        return this.fail(step, mine, ownLaunch);
      case "stopFailed":
        if (this.givenUp.delete(n)) {
          const status = await this.command({ action: "giveUp", group: groupId(n) });
          if (status.error) return { rule: "stopFailed-threw", detail: status.error };
          return;
        }
        return expectPoint({ action: "go" }, "idle");
      case "adopt": {
        // A resend paused before its save finishes first. Its worker is gone by now.
        const paused = mine && (await expectPoint({ action: "go" }, "idle"));
        if (paused) return paused;
        return expectPoint({ action: "observe", group: groupId(n) }, "idle");
      }
      default:
        return { rule: `unknown-move-${move}`, detail: {} };
    }
  }

  async fail(step, mine, ownLaunch) {
    const n = step.arg;
    const expectPoint = (cmd, want, timeoutMs) => this.expectPoint(step, cmd, want, timeoutMs);
    // Past the commit point with its process already dead, the real startup wait has to
    // notice by itself, and soon. Anything else is an injected failure.
    if (ownLaunch && this.inflight.point === "launch-ready" && !this.paneProcess(n).alive) {
      this.probes.add("probe:startup-death");
      return expectPoint({ action: "go" }, "failing", 8000);
    }
    if (ownLaunch) return expectPoint({ action: "fail" }, "failing");
    if (step.before.atts[n].epoch === step.before.epoch)
      return expectPoint({ action: "beginFail", group: groupId(n) }, "failing");
    // The restarted parent has no way to give up on a launch. An error in its resend is
    // swallowed by observe. Let a paused resend finish, or run one observe tick. A tick on a
    // ready worker would send the prompt instead, which is the model's prompt move, not this.
    let settled;
    if (mine) settled = await expectPoint({ action: "go" }, "idle");
    else if (!step.before.atts[n].booted)
      settled = await expectPoint({ action: "observe", group: groupId(n) }, "idle");
    if (settled) return settled;
    const state = this.group(n)?.children[0].state;
    if (state !== "launching" && !(mine && state === "running")) return;
    // The adapter gives up for it at stopFailed, so the trace can go on. A paused resend
    // that finished went on with the launch instead, so its record and `started` differ
    // because of the same refusal.
    this.givenUp.add(n);
    const mask = state === "running" ? ["rec", "started"] : [];
    return { rule: "fail-refused-after-restart", detail: { state }, mask };
  }

  // Before the worker is ready, the real startup wait must not let the first prompt out.
  // Asked once per attempt, while the launcher waits before its startup wait or is idle.
  async probeBoot(n) {
    if (!this.proc || this.probed.has(n)) return;
    if (this.inflight && !(this.inflight.n === n && this.inflight.point === "launch-ready")) return;
    this.probed.add(n);
    this.probes.add("probe:boot");
    const status = await this.command({ action: "probeReady", group: groupId(n) });
    const want = this.inflight?.point ?? "idle";
    if (status.point !== want || status.error)
      return { rule: "boot-probe-failed", detail: { point: status.point, error: status.error } };
    if (status.result?.ready) return { rule: "waitReady-before-boot", detail: status.result };
  }

  // A restarted parent never launches the same worker directory again. The real launch, run
  // again on each launch the dead parent left, must stop at launch.lock.
  async probeRelaunch(state) {
    for (const [key, a] of Object.entries(state.atts)) {
      if (a.rec !== "RecLaunching" || !a.lock || a.epoch >= state.epoch) continue;
      this.probes.add("probe:relaunch");
      const status = await this.command({ action: "relaunch", group: groupId(Number(key)) });
      const result = status.result ?? { error: status.error };
      if (result.accepted) return { rule: "relaunch-accepted", detail: { attempt: key } };
      if (result.code !== "EEXIST" || !String(result.path).endsWith("launch.lock"))
        return { rule: "relaunch-refused-late", detail: { attempt: key, ...result } };
    }
  }

  // A new attempt. A successor of an attempt whose real decision already diverged in a known
  // way starts from the session the model chose. Otherwise the real resume path chooses.
  async begin(n, state, outcome) {
    const p = n - 1;
    let resumeSessionFile;
    if (p > 0 && outcome.masked.has(p)) {
      const source = state.atts[n].source;
      resumeSessionFile = source > 0 ? this.file(source, "session.jsonl") : undefined;
    } else if (p > 0) {
      const successor = await this.successorOf(p);
      if (successor.refused) return { rule: "begin-refused", detail: successor };
      resumeSessionFile = successor.sessionFile;
    }
    const child = {
      childId: childId(n),
      taskId: TASK_ID,
      attempt: n,
      directory: this.dir(n),
      spec: { task: TASK, cwd: this.root, tools: ["read"], acceptance: [], displayName: TASK },
      ...(resumeSessionFile ? { resumeSessionFile } : {}),
      state: "pending",
      operatorCapability: "0".repeat(64),
      started: false,
      notifiedSequence: 0,
    };
    this.writeGroup({
      version: 1,
      id: groupId(n),
      owner: OWNER,
      createdAt: new Date().toISOString(),
      mode: "single",
      background: true,
      cancelled: false,
      launchMode: "none",
      caller: this.caller,
      children: [child],
    });
    const status = await this.command({ action: "launch", group: groupId(n) });
    this.inflight =
      status.point === "idle" ? undefined : { n, point: status.point, kind: "launch" };
    if (status.point !== "begin")
      return { rule: `begin-reached-${status.point}`, detail: { error: status.error } };
  }

  async until(check, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (check()) return true;
      await sleep(20);
    }
    return check();
  }

  // ---------------------------------------------------------------- Projection
  paneProcess(n) {
    let placement;
    try {
      placement = JSON.parse(readFileSync(this.file(n, "launch-pane.json"), "utf8"));
    } catch {
      return { made: false };
    }
    const shown = tmux(this.ctx, [
      "display-message",
      "-p",
      "-t",
      placement.paneId,
      "#{pane_id}|#{pane_dead}|#{pane_pid}",
    ]);
    const [id, dead, pid] = shown.stdout.trim().split("|");
    if (shown.status !== 0 || id !== placement.paneId || dead === "1")
      return { made: true, alive: false };
    return { made: true, alive: alive(Number(pid)), pid: Number(pid) };
  }

  async view(n, model) {
    const g = this.group(n);
    const c = g?.children[0];
    const exists = (name) => existsSync(this.file(n, name));
    const pane = this.paneProcess(n);
    let fakePid;
    try {
      fakePid = Number(readFileSync(this.file(n, "fake.pid"), "utf8"));
    } catch {}
    let receipts = {};
    try {
      receipts = JSON.parse(readFileSync(this.file(n, "fake-receipts.json"), "utf8"));
    } catch {}
    const initial = receipts[`initial:${childId(n)}`];
    let session = "";
    try {
      session = readFileSync(this.file(n, "session.jsonl"), "utf8");
    } catch {}
    const source = c?.resumeSessionFile
      ? Number.parseInt(c.resumeSessionFile.split("/").at(-2), 16)
      : 0;
    const view = {
      rec: { launching: "RecLaunching", started: "RecStarted", failed: "RecFailed" }[
        c?.launch?.rec
      ],
      managerPhase: ["pending", "launching"].includes(c?.state)
        ? "RecLaunching"
        : c?.launch?.rec === "started"
          ? "RecStarted"
          : ({
              running: "RecStarted",
              waiting: "RecStarted",
              completed: "RecStarted",
              failed: "RecFailed",
              cancelled: "RecFailed",
              lost: "RecFailed",
            }[c?.state] ?? `real:${c?.state}`),
      started: c?.started === true,
      lock: exists("launch.lock"),
      session: exists("session.jsonl"),
      intent: exists("launch-intent.json"),
      paneMade: pane.made,
      manifest: exists("manifest.json"),
      ready: exists("launch-ready"),
      abort: exists("launch-abort"),
      pane: !pane.made
        ? "PaneNone"
        : !pane.alive
          ? "PaneDead"
          : fakePid === pane.pid
            ? "PaneWorker"
            : "PaneGate",
      queued: initial !== undefined,
      dispatched: initial?.status === "accepted",
      deliveries: Object.values(receipts).filter((r) => r.status === "accepted").length,
      hasTask: session.split("\n").some((line) => line.includes('"fakeTurn":"task"')),
      failing: (this.inflight?.n === n && this.inflight.point === "failing") || this.givenUp.has(n),
      prompt: c?.resumeSessionFile ? "PromptContinue" : "PromptTask",
      source,
    };
    // A started worker that died later is still the model's Started attempt with a dead
    // pane. What happened after the start belongs to the lifecycle model.
    if (!c?.launch && ["lost", "cancelled"].includes(c?.state))
      view.rec = c.started ? "RecStarted" : "RecFailed";
    view.rec ??= { completed: "RecStarted", failed: "RecFailed" }[c?.state];
    view.rec ??= `real:${c?.state}`;
    // A failed attempt: can the real code prove it did nothing?
    if (model.rec === "RecFailed" && this.proc && !this.inflight)
      view.noEffect = (await this.decide(n)).noEffect;
    return view;
  }

  nameHolder() {
    const dir = join(this.root, "task-names");
    if (!existsSync(dir)) return 0;
    for (const file of readdirSync(dir)) {
      if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
      const record = JSON.parse(readFileSync(join(dir, file), "utf8"));
      return record.attempt;
    }
    return 0;
  }

  // The fields where the real state differs from the model, without the masked ones.
  async differences(state, outcome) {
    const found = [];
    for (const [key, a] of Object.entries(state.atts)) {
      const n = Number(key);
      const model = {
        ...a,
        managerPhase: a.rec,
        hasTask: a.sessionTask || (a.dispatched && a.prompt === "PromptTask"),
      };
      const real = await this.view(n, model);
      for (const field of Object.keys(real)) {
        if (real[field] !== model[field] && !outcome.isMasked(n, field))
          found.push({ field, attempt: n, model: model[field], real: real[field] });
      }
    }
    const holder = this.nameHolder();
    if (holder !== state.name && !outcome.isMasked(0, "name"))
      found.push({ field: "name", attempt: 0, model: state.name, real: holder });
    return found;
  }

  // Compares after a step. Each differing field is its own rule, `<field>-after-<label>`.
  // Process changes the environment makes land a moment later, so those get time.
  async compare(step, label, outcome) {
    let found = await this.differences(step.state, outcome);
    if (SETTLING.has(label)) {
      const deadline = Date.now() + 3000;
      while (found.length && Date.now() < deadline) {
        await sleep(100);
        found = await this.differences(step.state, outcome);
      }
    }
    for (const diff of found)
      if (!outcome.report(step, ruleOf(diff, step, label), found, diff.attempt, diff.field))
        return false;
    return true;
  }

  // The restarted parent's refresh tick on a launch whose worker runs but isn't ready yet.
  // The model has no move for it, because it must change nothing.
  async tick(step, outcome) {
    if (!this.proc || this.inflight) return true;
    const { state } = step;
    for (const [key, a] of Object.entries(state.atts)) {
      const unready = a.pane === "PaneWorker" && !a.booted && !a.failing;
      if (a.rec !== "RecLaunching" || a.epoch >= state.epoch || !unready) continue;
      this.probes.add("probe:tick");
      const tick = { ...step, move: "tick", arg: Number(key) };
      const reached = await this.expectPoint(
        tick,
        { action: "observe", group: groupId(key) },
        "idle",
      );
      if (reached && !outcome.report(step, reached.rule, reached.detail)) return false;
      if (!(await this.compare(step, "tick", outcome))) return false;
    }
    return true;
  }

  // One step: the move, the comparison, then the refresh ticks. False stops the trace.
  async replayStep(step, outcome) {
    let acted;
    try {
      acted = await this.act(step, outcome);
    } catch (error) {
      acted = { rule: `${step.move}-threw`, detail: { error: String(error).slice(0, 600) } };
    }
    if (acted && !outcome.report(step, acted.rule, acted.detail)) return false;
    for (const field of acted?.mask ?? []) outcome.mask(step.arg, field);
    if (!(await this.compare(step, step.move, outcome))) return false;
    return this.tick(step, outcome);
  }

  async cleanup() {
    await this.killLauncher();
    for (let n = 1; n <= 9; n++) {
      const pane = this.paneProcess(n);
      if (pane.pid)
        try {
          process.kill(pane.pid, "SIGKILL");
        } catch {}
    }
    const windows = tmux(this.ctx, ["list-windows", "-t", "diff", "-F", "#{window_id}"]);
    for (const id of windows.stdout.trim().split("\n").slice(1))
      if (id) tmux(this.ctx, ["kill-window", "-t", id]);
    rmSync(this.root, { recursive: true, force: true });
  }
}

// The rule for a differing field, `<field>-after-<label>`. A known bug only explains a
// divergence of its own shape. Any other divergence of the same field gets another name, so
// a new bug can't hide behind a known rule.
//   noEffect  B1 is about attempts with a manifest
//   started   L2 is a start saved on a queued prompt. B3 is a start a later parent confirms
//   rec       the same two, and B3's running record for a dispatched, unconfirmed prompt
//   B3 also loses the start when a later parent gives up on a dispatched, unconfirmed launch
function ruleOf(diff, step, label) {
  const rule = `${diff.field}-after-${label}`;
  const a = step.state.atts[diff.attempt];
  if (!a) return rule;
  if (diff.field === "noEffect") return a.manifest ? rule : `${rule}-no-manifest`;
  if (!["started", "rec"].includes(diff.field)) return rule;
  const startedReally = diff.real === true || diff.real === "RecStarted";
  if (a.queued && !a.dispatched && startedReally) return `${diff.field}-before-dispatch`;
  const unconfirmed = a.rec === "RecLaunching" && a.dispatched && !a.started;
  if (diff.field === "rec" && unconfirmed && diff.real === "RecStarted")
    return "rec-running-before-confirm";
  const later = a.epoch < step.state.epoch;
  if (label === "confirm" && !later) return `${rule}-same-parent`;
  if (label === "stopFailed" && diff.field === "started") return lostStart(diff, a, later, rule);
  return rule;
}

// B3 at stopFailed: the prompt was dispatched, no parent confirmed it, and the parent that
// gives up is a later one, so nothing read the dispatch receipt.
function lostStart(diff, a, later, rule) {
  const lost = diff.model === true && diff.real === false && a.dispatched && later;
  return lost ? rule : `${rule}-other`;
}

function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // A zombie still answers kill -0.
  try {
    return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
}

export async function replay(steps, ctx, { known = () => false } = {}) {
  const trace = new Trace(ctx);
  const covered = new Set();
  const outcome = new Outcome(known);
  try {
    await trace.startLauncher();
    for (const step of steps.slice(1)) {
      if (step.move === "refused") continue;
      covered.add(step.move);
      if (!(await trace.replayStep(step, outcome))) break;
      outcome.stepDone();
    }
  } finally {
    await trace.cleanup();
  }
  for (const probe of trace.probes) covered.add(probe);
  return { mismatches: outcome.mismatches, covered: [...covered], continued: outcome.continued };
}
