// Differential adapter for the background-job store.
//
// Each model process is a real Node process (actor.mjs) running the real JobStore and
// BackgroundJobManager on one shared state directory. Each job runs the real runner.mjs. The
// adapter replays a model trace move by move: an operation runs until the file operation that
// ends its model stage, a crash is SIGKILL, a command exit writes to the command's FIFO. After
// every move it compares the real files, locks, processes and read results with the model.
import { fork, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const name = "store";
export const step = "step";
export const traces = 30;
export const maxSteps = 30;
// Also replay one trace per scenario test: the deep, deterministic interleavings.
export const scenarios = true;
// Needs only node, bash and mkfifo, so it runs in the nix sandbox too.
export const sandbox = true;

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..", "..");
const ACTOR = join(here, "actor.mjs");
// Longer than a lock wait (5 s) plus a cancel's settle time (2 s), so a refused move reports.
const WAIT_MS = 15_000;
const SETTLE_MS = 3_000;
const PROCS = ["p1", "p2"];
const DAY_MS = 24 * 60 * 60 * 1000;
// The code allows 32 unfinished jobs per cwd, the model LIMIT = 1. Filler jobs that stay
// "starting" (their owner, this process, is alive) use up the other 31 slots.
const PER_CWD_LIMIT = 32;
const MODEL_LIMIT = 1;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const tag = (value) => (typeof value === "string" ? value : value?.tag);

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
const kill = (pid, signal = "SIGKILL") => {
  try {
    process.kill(pid, signal);
  } catch {}
};
async function until(test, ms = SETTLE_MS) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (test()) return true;
    await sleep(10);
  }
  return test();
}
function readJson(path) {
  try {
    return JSON.parse(fs.readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}
function writeJson(path, value) {
  const temporary = `${path}.diff-tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, path);
}
// Write to a FIFO once its reader opened it.
async function writeFifo(path, text) {
  const deadline = Date.now() + SETTLE_MS;
  for (;;) {
    try {
      const fd = fs.openSync(path, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
      try {
        fs.writeSync(fd, text);
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (error) {
      if (error.code !== "ENXIO" || Date.now() > deadline) return false;
      await sleep(10);
    }
  }
}
function mkfifo(path) {
  if (!fs.existsSync(path)) {
    const { status } = spawnSync("mkfifo", ["-m", "600", path], { stdio: "ignore" });
    if (status !== 0) throw new Error(`mkfifo ${path} failed`);
  }
}

// The model's names for real things.
const runnerAlive = (r) => ["RGate", "RRun", "RExited"].includes(tag(r));
const outcome = (status) => (status ? { tag: "Done", value: status } : "NoRes");
const holderName = (h) => (tag(h) === "LkFree" ? "free" : `${h.value[0]}#${h.value[1]}`);

// The file operation each model stage ends with. Retention is taken twice by a full reap
// (the legacy section, then the removal) and once by a reap that finishes a verified intent.
function untilFor(proc) {
  const op = proc.op;
  if (!proc.up || op.kind === "idle") return null;
  const table = {
    start: {
      session: "locked:session",
      state: "locked:state",
      created: "launching",
      spawned: "spawned",
      launched: "launchWritten",
    },
    read: { meta: "readMeta", probed: "probe" },
    output: { locked: "locked:job" },
    cancel: { marked: "signalling" },
    reap: {
      session: "locked:session",
      job: "locked:job",
      retention: "locked:retention",
      intent: "intent",
      tomb: "tombstone",
      deleted: "delete",
    },
  };
  const event = table[op.kind]?.[op.stage];
  if (!event) throw new Error(`no event for ${op.kind}/${op.stage}`);
  return { event, nth: event === "locked:retention" && !op.fast ? 2 : 1 };
}

const BEGIN = new Set([
  "startBegin",
  "readBegin",
  "outputBegin",
  "cancelBegin",
  "reapBegin",
  "cleanup",
]);

class Run {
  constructor() {
    this.dir = fs.mkdtempSync(join(tmpdir(), "job-store-diff-"));
    this.state = join(this.dir, "state");
    this.jobsRoot = join(this.state, "jobs");
    this.ctl = join(this.dir, "ctl");
    fs.mkdirSync(this.state, { mode: 0o700 });
    fs.mkdirSync(this.ctl, { mode: 0o700 });
    fs.mkdirSync(this.jobsRoot, { mode: 0o700 });
    this.fillers = new Set();
    const stat = fs.readFileSync(`/proc/${process.pid}/stat`, "utf8");
    const ownerToken = `linux-proc:${stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]}`;
    for (let n = 0; n < PER_CWD_LIMIT - MODEL_LIMIT; n++) {
      const id = `job-${n.toString(16).padStart(24, "f")}`;
      fs.mkdirSync(join(this.jobsRoot, id), { mode: 0o700 });
      fs.writeFileSync(
        join(this.jobsRoot, id, "metadata.json"),
        `${JSON.stringify({
          schemaVersion: 1,
          id,
          command: ":",
          cwd: fs.realpathSync(this.ctl),
          shell: "/bin/sh",
          createdAt: new Date().toISOString(),
          ownerPid: process.pid,
          ownerToken,
        })}\n`,
        { mode: 0o600 },
      );
      this.fillers.add(id);
    }
    this.actors = {};
    // pid -> "p1#0", so lock owner files name model incarnations.
    this.names = new Map();
    // model job -> { id, fifo }
    this.jobs = {};
    this.starts = 0;
    // The last finished real operation per process.
    this.done = {};
  }

  async spawn(p, inc) {
    const child = fork(ACTOR, [this.dir, this.ctl, repo], {
      execArgv: ["--experimental-transform-types", "--no-warnings"],
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    const actor = { child, inc, inbox: [], wake: undefined, log: "", exited: false };
    const push = (message) => {
      actor.inbox.push(message);
      actor.wake?.();
    };
    child.on("message", push);
    child.on("exit", () => {
      actor.exited = true;
      push({ type: "exit" });
    });
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (chunk) => (actor.log = `${actor.log}${chunk}`.slice(-2000)));
    this.actors[p] = actor;
    const ready = await this.next(actor);
    if (ready.type !== "ready") throw new Error(`actor ${p} failed to start: ${actor.log}`);
    actor.pid = ready.pid;
    this.names.set(ready.pid, `${p}#${inc}`);
  }

  async next(actor, ms = WAIT_MS) {
    const deadline = Date.now() + ms;
    while (actor.inbox.length === 0) {
      const left = deadline - Date.now();
      if (left <= 0) return { type: "timeout" };
      await new Promise((resolve) => {
        actor.wake = resolve;
        setTimeout(resolve, left);
      });
      actor.wake = undefined;
    }
    return actor.inbox.shift();
  }

  async crash(p) {
    const actor = this.actors[p];
    if (!actor || actor.exited) return;
    kill(actor.pid);
    await until(() => actor.exited, WAIT_MS);
  }

  runnerPid(id) {
    try {
      return Number(fs.readFileSync(join(this.ctl, `runner-${id}`), "utf8")) || undefined;
    } catch {
      return undefined;
    }
  }

  jobDir(id) {
    if (fs.existsSync(join(this.jobsRoot, id))) return join(this.jobsRoot, id);
    const tomb = this.tombstones(id)[0];
    return tomb ? join(this.jobsRoot, tomb) : undefined;
  }

  tombstones(id) {
    try {
      return fs.readdirSync(this.jobsRoot).filter((name) => name.startsWith(`${id}.removing-`));
    } catch {
      return [];
    }
  }

  async runnerCrash(id) {
    const pid = this.runnerPid(id);
    const dir = this.jobDir(id);
    const command = dir && readJson(join(dir, "process.json"))?.pid;
    if (pid) kill(pid);
    if (command) kill(-command);
    // An orphaned command is reaped by init. Until then it still looks alive to /proc readers.
    await until(() => (!pid || !procState(pid)) && (!command || !procState(command)));
  }

  async cmdExit(id, code) {
    const fifo = Object.values(this.jobs).find((job) => job.id === id)?.fifo;
    mkfifo(join(this.ctl, `release-${id}`));
    fs.writeFileSync(join(this.ctl, `arm-${id}`), "");
    if (!(await writeFifo(fifo, `${code}\n`))) return "command is not reading its FIFO";
    if (!(await until(() => fs.existsSync(join(this.ctl, `held-${id}`)))))
      return "runner did not reach its close handler";
    return undefined;
  }

  async release(id) {
    const held = join(this.ctl, `held-${id}`);
    if (!fs.existsSync(held)) return;
    fs.rmSync(held, { force: true });
    await writeFifo(join(this.ctl, `release-${id}`), "go\n");
    const pid = this.runnerPid(id);
    await until(() => !pid || !alive(pid));
  }

  // Send an operation or a continue, and check the real process stops where the model does.
  async drive(p, message, proc, label) {
    const actor = this.actors[p];
    if (!actor || actor.exited) return { field: "op", detail: `${p} is not running` };
    const want = untilFor(proc);
    actor.child.send({ ...message, until: want });
    const started = Date.now();
    const reply = await this.next(actor);
    if (process.env.DIFF_DEBUG)
      console.error(label, p, JSON.stringify(want), JSON.stringify(reply), Date.now() - started);
    if (reply.type === "timeout")
      return { field: "timeout", detail: `${label}: no answer, wanted ${want?.event ?? "done"}` };
    if (reply.type === "exit") return { field: "op", detail: `${label}: actor died ${actor.log}` };
    if (reply.type === "paused" && reply.data?.id) this.pendingId = reply.data.id;
    if (want && reply.type !== "paused")
      return {
        field: "op",
        detail:
          `${label}: real finished (${reply.ok ? "ok" : reply.error}), ` +
          `model waits at ${want.event}`,
      };
    if (!want && reply.type !== "done")
      return { field: "op", detail: `${label}: real stopped at ${reply.event}, model finished` };
    if (reply.type === "paused" && reply.event !== want.event)
      return {
        field: "op",
        detail: `${label}: real stopped at ${reply.event}, wanted ${want.event}`,
      };
    if (reply.type === "done") this.done[p] = reply;
    return undefined;
  }

  async apply(st) {
    const { move, before, state: after } = st;
    const changedProc = PROCS.find((p) => !same(before.procs[p], after.procs[p]));
    const changedJob = Object.keys(after.jobs).find((j) => !same(before.jobs[j], after.jobs[j]));
    // Scenario traces carry no picks. A begin move that left every process unchanged (it
    // finished at once) can run in any idle process.
    const idle = PROCS.find((q) => before.procs[q].up && before.procs[q].op.kind === "idle");
    const p = st.picks.p ?? changedProc ?? (BEGIN.has(move) ? idle : undefined);
    const op = p
      ? after.procs[p].op.kind !== "idle"
        ? after.procs[p].op
        : before.procs[p].op
      : {};
    const j = st.picks.j ?? (op.job || (p && after.procs[p].viewJob) || changedJob);
    const id = this.jobs[j]?.id;
    delete this.done[p];
    switch (move) {
      case "crash":
        return void (await this.crash(p));
      case "restart":
        return void (await this.spawn(p, after.procs[p].inc));
      case "runnerCrash":
        return void (await this.runnerCrash(id));
      case "cmdExit": {
        const code = st.picks.code ?? after.jobs[j].runner.value;
        const problem = await this.cmdExit(id, code);
        return problem ? { mismatch: { field: "runner", detail: problem } } : undefined;
      }
      case "runnerPublish":
        return void (await this.release(id));
      case "graceElapse": {
        const path = join(this.jobsRoot, id, "metadata.json");
        writeJson(path, {
          ...readJson(path),
          createdAt: new Date(Date.now() - 60_000).toISOString(),
        });
        return undefined;
      }
      case "receiptExpire": {
        const path = join(this.jobsRoot, `.${id}.removal.json`);
        writeJson(path, { ...readJson(path), cleanedAt: Date.now() - DAY_MS - 60_000 });
        return undefined;
      }
    }
    if (!p) return { skip: true };
    const proc = after.procs[p];
    let mismatch;
    if (BEGIN.has(move)) {
      if (move !== "startBegin" && move !== "cleanup" && !id) return { skip: true };
      let message;
      if (move === "startBegin") {
        const fifo = join(this.ctl, `cmd-${++this.starts}`);
        mkfifo(fifo);
        this.jobs[j] = { fifo };
        const sess = st.picks.sess ?? proc.op.sess;
        message = {
          op: "start",
          args: { command: `read -r c < '${fifo}'; exit "$c"`, sess },
        };
      } else if (move === "readBegin") message = { op: "read", args: { id } };
      else if (move === "outputBegin") message = { op: "output", args: { id } };
      else if (move === "cancelBegin") message = { op: "cancel", args: { id } };
      else if (move === "reapBegin")
        message = { op: "reap", args: { id, mode: st.picks.mode ?? proc.op.mode } };
      else message = { op: "cleanup", args: {} };
      this.op = { ...this.op, [p]: message.op };
      mismatch = await this.drive(p, { type: "op", ...message }, proc, move);
    } else {
      // A cancel signals a runner whose command already exited. That runner would publish
      // at once. Here it is held in its close handler, so let it go first.
      if (move === "cancelKill" && tag(before.jobs[j].runner) === "RExited") await this.release(id);
      mismatch = await this.drive(p, { type: "continue" }, proc, move);
    }
    if (this.pendingId && j && !this.jobs[j].id) this.jobs[j].id = this.pendingId;
    this.pendingId = undefined;
    return mismatch ? { mismatch } : undefined;
  }

  // ---------------------------------------------------------------- Projection
  realJob(id) {
    const dir = join(this.jobsRoot, id);
    const live = fs.existsSync(dir);
    const intent = readJson(join(this.jobsRoot, `.${id}.removal.json`));
    const pid = this.runnerPid(id);
    return {
      dir: live ? "DirLive" : this.tombstones(id).length ? "DirTomb" : "DirGone",
      result: outcome(readJson(join(dir, "result.json"))?.status),
      launch: fs.existsSync(join(dir, "launch.json")),
      cancel: fs.existsSync(join(dir, "cancel-requested")),
      notified: fs.existsSync(join(dir, "notified")),
      retrieved: fs.existsSync(join(dir, "retrieved-at")),
      intent: !intent
        ? "NoIntent"
        : intent.cleanedAt === undefined
          ? "Pending"
          : Date.now() - intent.cleanedAt >= DAY_MS
            ? "OldReceipt"
            : "Receipt",
      runner: Boolean(pid && alive(pid)),
      pane: fs.existsSync(join(this.ctl, `pane-${id}`)),
      // The runner spawned the command and installed its signal handlers.
      command: fs.existsSync(join(dir, "process.json")),
    };
  }

  lockPath(key) {
    if (key === "LkState") return join(this.state, ".lock");
    if (key === "LkRetention") return join(this.state, ".retention-lock");
    const [kind, value] = key.split(":");
    if (kind === "LkSession") {
      const hash = createHash("sha256").update(value).digest("hex");
      return join(this.jobsRoot, `.session-lock-${hash}`);
    }
    const id = this.jobs[value]?.id;
    return id ? join(this.jobsRoot, `.job-lock-${id}`) : undefined;
  }

  realHolder(path) {
    let names;
    try {
      names = fs.readdirSync(path).filter((name) => /^owner-[0-9a-f]{32}$/.test(name));
    } catch {
      return "free";
    }
    if (names.length === 0) return "free";
    const pid = readJson(join(path, names[0]))?.pid;
    return this.names.get(pid) ?? `pid ${pid}`;
  }

  async compare(st) {
    const after = st.state;
    const known = Object.entries(after.jobs).filter(([j, r]) => r.dir !== "DirNone" && j);
    for (const [j] of known)
      if (!this.jobs[j]?.id) return [{ field: "dir", detail: `${j} exists in the model only` }];
    const ids = new Set(Object.values(this.jobs).map((job) => job.id));
    const extra = fs
      .readdirSync(this.jobsRoot)
      .filter(
        (name) => /^job-[0-9a-f]{24}$/.test(name) && !ids.has(name) && !this.fillers.has(name),
      );
    if (extra.length) return [{ field: "dir", detail: `real jobs the model lacks: ${extra}` }];
    // Runners and result publication are asynchronous. Give them time to agree.
    await until(() =>
      known.every(([j, r]) => {
        const real = this.realJob(this.jobs[j].id);
        return (
          real.runner === runnerAlive(r.runner) &&
          (r.dir !== "DirLive" || same(real.result, r.result)) &&
          (tag(r.runner) !== "RRun" || real.command)
        );
      }),
    );
    const diffs = [];
    for (const [j, r] of known) {
      const real = this.realJob(this.jobs[j].id);
      const model = {
        dir: r.dir,
        result: r.result,
        launch: r.launch,
        cancel: r.cancel,
        notified: r.notified,
        retrieved: r.retrieved,
        intent: r.intent,
        runner: runnerAlive(r.runner),
        pane: r.pane,
      };
      const fields =
        r.dir === "DirLive" && real.dir === "DirLive"
          ? Object.keys(model)
          : ["dir", "intent", "runner", "pane"];
      for (const field of fields)
        if (!same(real[field], model[field]))
          diffs.push({
            field,
            detail:
              `${j}.${field}: real ${JSON.stringify(real[field])}, ` +
              `model ${JSON.stringify(model[field])}`,
          });
    }
    for (const [key, holder] of Object.entries(after.locks)) {
      const path = this.lockPath(key);
      if (!path) continue;
      const real = this.realHolder(path);
      if (real !== holderName(holder))
        diffs.push({ field: "lock", detail: `${key}: real ${real}, model ${holderName(holder)}` });
    }
    for (const p of PROCS) {
      const done = this.done[p];
      if (!done || this.op?.[p] !== "read") continue;
      const view = after.procs[p].view;
      const real = !done.ok ? `error ${done.error}` : done.value.gone ? "VGone" : done.value.status;
      const model = tag(view) === "VGone" ? "VGone" : view.value;
      if (real !== model)
        diffs.push({ field: "view", detail: `${p} read: real ${real}, model ${model}` });
    }
    return diffs;
  }

  async close() {
    for (const actor of Object.values(this.actors)) if (!actor.exited) kill(actor.pid);
    for (const job of Object.values(this.jobs)) {
      if (!job.id) continue;
      const pid = this.runnerPid(job.id);
      const dir = this.jobDir(job.id);
      const command = dir && readJson(join(dir, "process.json"))?.pid;
      if (pid) kill(pid);
      if (command) kill(-command);
    }
    await until(() => Object.values(this.actors).every((actor) => actor.exited), WAIT_MS);
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}

export async function replay(steps) {
  const run = new Run();
  const mismatches = [];
  const covered = new Set();
  try {
    for (const p of PROCS) await run.spawn(p, 0);
    for (const st of steps.slice(1)) {
      if (st.move === "refused" || same(st.before, st.state)) continue;
      const outcome = await run.apply(st);
      if (outcome?.skip) continue;
      covered.add(st.move);
      const diffs = outcome?.mismatch ? [outcome.mismatch] : await run.compare(st);
      if (diffs.length) {
        const [first] = diffs;
        mismatches.push({
          rule: `${first.field}@${st.move}`,
          step: st.index,
          move: st.move,
          detail: diffs.map((diff) => diff.detail).join("; "),
        });
        break;
      }
    }
  } finally {
    await run.close();
  }
  return { mismatches, covered: [...covered] };
}
