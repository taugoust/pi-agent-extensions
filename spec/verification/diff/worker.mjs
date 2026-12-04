// Differential adapter for runtime verification: replays model traces against the real worker
// server (subagent/tui-worker-server.ts), which drives the real runVerification,
// recoverVerification and currentVerification (subagent/acceptance.ts).
//
// The worker runs in this process with a temp worker directory and a temp checked tree. The gate
// jobs run in a scripted supervisor that keeps each call open until the model decides it:
//
//   jobStarted, startFail     the open jobs.start call returns a job ID or throws
//   jobExit, gateStop         the open status poll returns the job's end, or "running" after the
//                             clock moved past the deadline (or after a stop)
//   gateReap, gateReapFail    the open reap call succeeds or is refused
//
// Every other supervisor call answers at once from the scripted job table. resolve follows the
// real background-job controller (background-job/index.ts:1204-1216): it knows a refused start
// only in the process that started it, and it finds jobs by dispatch ID otherwise.
//
// A crash abandons the server object: its open calls never answer, its socket closes and its
// lock goes, the way a killed process leaves them. restart builds a new server on the same
// directory, and recover runs its start(), which runs recoverVerification. crashEarly rewrites
// the state file to the write made just before the dispatch intent, which is where that crash
// lands.
//
// After each step the adapter compares the persisted record, what status reads report, accepted
// delivery, the jobs and the seal with the model.
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (result.format !== "module-typescript") return result;
    const source = stripTypeScriptTypes(String(result.source), {
      mode: "transform",
      sourceUrl: url,
    });
    return { ...result, format: "module", source };
  },
});

const root = new URL("../../../", import.meta.url);
const { TuiWorkerServer } = await import(new URL("subagent/tui-worker-server.ts", root).href);
const { TuiWorkerStore } = await import(new URL("subagent/tui-worker-store.ts", root).href);
const { workerRequest } = await import(new URL("subagent/tui-worker-client.ts", root).href);

export const name = "worker";
export const step = "step";
export const scenarios = true;
export const traces = 120;
export const maxSteps = 40;

// The gate deadline compares Date.now(). gateStop moves this clock past it.
const realNow = Date.now;
let skew = 0;
Date.now = () => realNow() + skew;

const STATUS = {
  "not-configured": "VNotConfigured",
  interrupted: "VInterrupted",
  checking: "VChecking",
  passed: "VPassed",
  failed: "VFailed",
  unavailable: "VUnavailable",
  cancelled: "VCancelled",
  "timed-out": "VTimedOut",
  stale: "VStale",
};
const RUN = Object.fromEntries(
  Object.entries(STATUS).map(([key, value]) => [key, `R${value.slice(1)}`]),
);
const DISP = {
  "not-dispatched": "DNot",
  intent: "DIntent",
  observed: "DObserved",
  "cleanup-pending": "DPending",
  cleaned: "DCleaned",
};

// ---------------------------------------------------------------- The model's derived reads
const receiptValid = (s) =>
  s.up && s.receipt.live && s.receipt.inc === s.inc && s.receipt.no === s.rec.no;
const allPassedAt = (s, w) =>
  s.rec.runs.length === 2 &&
  s.rec.runs.every((r) => r.st === "RPassed" && r.before === w && r.after === w);
function readStatus(s) {
  if (!s.configured) return "VNotConfigured";
  if (s.flight) return s.rec.status;
  if (s.rec.status === "VChecking") return "VInterrupted";
  if (s.rec.status === "VPassed")
    return !receiptValid(s) ? "VInterrupted" : !allPassedAt(s, s.ws) ? "VStale" : "VPassed";
  return s.rec.status;
}
const accepted = (s) =>
  s.up &&
  ["PSettled", "PSealed"].includes(s.phase) &&
  !s.idleAsk &&
  !s.flight &&
  s.claim === "CDelivered" &&
  (!s.configured || readStatus(s) === "VPassed");
const curKey = (s) => `${s.rec.no}:${s.rec.runs.length - 1}`;
const runText = (st, disp, evidence) => `${st}/${disp}/${evidence ? "e" : "-"}`;

function modelView(s) {
  return {
    up: s.up,
    status: s.rec.status,
    runs: s.rec.runs.map((r) => runText(r.st, r.disp, r.evidence)).join(" "),
    read: s.up ? readStatus(s) : "-",
    accepted: s.up ? accepted(s) : "-",
    jobs: Object.entries(s.jobs)
      .filter(([, job]) => job.phase !== "JNone")
      .map(([key, job]) => `${key}=${job.phase}`)
      .sort()
      .join(" "),
    sealed: s.phase === "PSealed",
  };
}

// ---------------------------------------------------------------- Scripted supervisor
class Supervisor {
  jobs = new Map(); // dispatch ID -> job
  byId = new Map();
  memory = new Map(); // dispatches this worker process started, as the real controller keeps
  pending = [];
  inc = 0;
  recovering = false;
  seq = 0;

  wait(entry) {
    return new Promise((resolve, reject) =>
      this.pending.push({ ...entry, inc: this.inc, resolve, reject }),
    );
  }

  take(kind) {
    const index = this.pending.findIndex((p) => p.kind === kind && p.inc === this.inc);
    if (index === -1) return undefined;
    return this.pending.splice(index, 1)[0];
  }

  create(callId, polled) {
    const id = `job-${(++this.seq).toString(16).padStart(24, "0")}`;
    const job = { id, callId, phase: "running", exit: null, polled, removed: false };
    this.jobs.set(callId, job);
    this.byId.set(id, job);
    return job;
  }

  details(job) {
    return {
      details: {
        job_id: job.id,
        status: job.phase,
        exit_code: job.exit,
        streams: { available: true, stdout: `out ${job.id}\n`, stderr: "" },
      },
    };
  }

  api(inc) {
    const frozen = () => new Promise(() => undefined);
    return {
      start: async (callId, command) => {
        if (this.inc !== inc) return frozen();
        this.memory.set(callId, { command, launching: false });
        return this.wait({ kind: "start", callId, command });
      },
      execute: async (callId, params) => {
        if (this.inc !== inc) return frozen();
        const job = this.byId.get(params.job_id);
        if (!job || job.removed)
          return { isError: true, content: [{ type: "text", text: "Background job not found" }] };
        if (params.action === "status") {
          if (job.phase === "running" && job.polled && !this.recovering)
            return this.wait({ kind: "poll", callId, job });
          return this.details(job);
        }
        if (params.action === "cancel") {
          if (job.phase === "running") job.phase = "cancelled";
          return this.details(job);
        }
        if (params.action === "output") return this.details(job);
        if (params.action === "reap") {
          if (this.recovering) {
            job.removed = true;
            return { details: { job_id: job.id } };
          }
          return this.wait({ kind: "reap", callId, job });
        }
        throw new Error(`Unexpected job action ${params.action}`);
      },
      resolve: async (callId, command, jobId) => {
        if (this.inc !== inc) return frozen();
        const known = this.memory.get(callId);
        if (!jobId && known && !known.launching && known.command === command) return null;
        if (jobId) {
          const job = this.byId.get(jobId);
          if (!job || job.removed || job.callId !== callId)
            throw new Error("Background job not found");
          return job.id;
        }
        const job = this.jobs.get(callId);
        return job && !job.removed ? job.id : undefined;
      },
      attest: async (run) => {
        if (this.inc !== inc) return frozen();
        const job = this.byId.get(run.jobId);
        return (
          !!job &&
          !job.removed &&
          job.phase !== "running" &&
          run.stdout === `out ${job.id}\n` &&
          run.exitCode === job.exit
        );
      },
    };
  }
}

// ---------------------------------------------------------------- One worker
const owner = "parent";
function fixture(configured) {
  const base = mkdtempSync(join(tmpdir(), "verify-worker-"));
  const cwd = mkdtempSync(join(tmpdir(), "verify-tree-"));
  const directory = join(base, "workers", "a".repeat(24));
  mkdirSync(join(base, "workers"), { mode: 0o700 });
  const store = new TuiWorkerStore(directory, true);
  const manifest = {
    protocol: 1,
    ownerSessionId: owner,
    taskId: `subagent-task-${"b".repeat(24)}`,
    runtimeId: "runtime-1",
    groupId: `subagent-job-${"c".repeat(24)}`,
    childId: `subagent-child-${"d".repeat(24)}`,
    attempt: 1,
    workerEpoch: "e".repeat(32),
    controlToken: "f".repeat(64),
    controlSocket: join(directory, "control.sock"),
    sessionFile: join(directory, "session.jsonl"),
    acceptance: ["fixture"],
    ...(configured ? { verification: [{ command: "gate-0" }, { command: "gate-1" }] } : {}),
    presentation: "background",
    launchMode: "none",
    placement: {
      socketPath: "/tmp/test-tmux",
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%1",
      ownershipNonce: "a".repeat(64),
    },
  };
  store.writeManifest(manifest);
  writeFileSync(manifest.sessionFile, `${JSON.stringify({ type: "session", id: "w" })}\n`, {
    mode: 0o600,
  });
  // Keep every state write, so crashEarly can land between two of them.
  const write = store.writeState.bind(store);
  const ctx = {
    base,
    cwd,
    store,
    manifest,
    configured,
    sup: new Supervisor(),
    backend: true,
    up: true,
    server: undefined,
    dead: [],
    history: [],
    keys: new Map(), // dispatch ID -> model job key
    ws: 0,
    write,
  };
  store.writeState = (state) => {
    ctx.history.push(structuredClone(state));
    write(state);
  };
  writeFileSync(join(cwd, "tree.txt"), "v0");
  return ctx;
}

function adapterFor(ctx) {
  return {
    isIdle: () => true,
    verificationCwd: () => ctx.cwd,
    verificationJobs: () => (ctx.configured && ctx.backend ? ctx.sup.api(ctx.sup.inc) : undefined),
    send() {},
    abort() {},
    shutdown() {},
    prepareJobReap: async (preserve) => {
      await preserve({ jobs: [] });
      return () => undefined;
    },
  };
}

const request = (ctx, operation) => workerRequest(ctx.manifest, operation);

async function startServer(ctx) {
  try {
    unlinkSync(ctx.manifest.controlSocket);
  } catch {
    /* No socket left behind. */
  }
  await ctx.server.start();
}

function crash(ctx) {
  const old = ctx.server;
  ctx.sup.inc++;
  ctx.sup.memory = new Map();
  ctx.sup.pending = [];
  old?.server?.close();
  try {
    unlinkSync(ctx.store.path("worker.lock"));
  } catch {
    /* The lock may not exist yet. */
  }
  ctx.dead.push(old);
  ctx.server = undefined;
  ctx.up = false;
}

function writeTree(ctx) {
  ctx.ws++;
  writeFileSync(join(ctx.cwd, "tree.txt"), `v${ctx.ws}`);
}

// Let the worker run until it waits on the supervisor or its flight ends.
async function quiesce(ctx) {
  let quiet = 0;
  for (let i = 0; i < 5000 && quiet < 6; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    const busy =
      ctx.up &&
      ctx.server?.verificationFlight !== undefined &&
      !ctx.sup.pending.some((p) => p.inc === ctx.sup.inc);
    quiet = busy ? 0 : quiet + 1;
  }
}

function outcome(claim) {
  const delivered = claim === "CDelivered";
  return {
    version: 1,
    state: delivered ? "delivered" : "partial",
    summary: "model",
    acceptance: [{ criterion: "fixture", status: delivered ? "passed" : "not_run", evidence: "m" }],
    artifacts: [],
    remaining: delivered ? [] : ["more"],
    ...(delivered ? {} : { next_action: "continue" }),
  };
}

async function realView(ctx) {
  const state = ctx.up ? ctx.server.state : ctx.store.readState();
  const record = state.verification;
  const jobs = [];
  for (const job of ctx.sup.jobs.values()) {
    const phase = job.removed ? "JReaped" : job.phase === "running" ? "JRunning" : "JDone";
    jobs.push(`${ctx.keys.get(job.callId) ?? job.callId}=${phase}`);
  }
  let read = "-";
  let acceptedDelivery = "-";
  if (ctx.up) {
    read = STATUS[ctx.server.getVerificationSummary().status] ?? "unknown";
    const reply = await ctx.server.handle(request(ctx, { operation: "status" }));
    acceptedDelivery = reply.data?.accepted_delivery === true;
  }
  return {
    up: ctx.up,
    status: record ? (STATUS[record.status] ?? record.status) : "VNotConfigured",
    runs: (record?.runs ?? [])
      .map((r) =>
        runText(RUN[r.status] ?? r.status, DISP[r.dispatchState] ?? "DNot", !!r.evidenceCaptured),
      )
      .join(" "),
    read,
    accepted: acceptedDelivery,
    jobs: jobs.sort().join(" "),
    sealed: state.sealed === true,
  };
}

// ---------------------------------------------------------------- Replaying moves
async function act(ctx, step) {
  const { move, state: after, before } = step;
  const need = (kind) => {
    const call = ctx.sup.take(kind);
    if (!call) throw Object.assign(new Error(`No open ${kind} call`), { notWaiting: kind });
    return call;
  };
  switch (move) {
    case "prompt":
      ctx.server.running(true);
      break;
    case "edit":
    case "gateDirty":
      writeTree(ctx);
      break;
    case "settle":
      ctx.server.settled({
        assistant: { content: "done", stopReason: "stop" },
        timestamp: new Date().toISOString(),
      });
      break;
    case "outcome":
      void ctx.server.outcome(outcome(after.claim)).catch(() => undefined);
      break;
    case "verify":
      try {
        ctx.server.beginVerification();
      } catch {
        /* A refused start shows in the record. */
      }
      break;
    case "ask":
      void ctx.server
        .requestIdleDecision({ model: "m", idleMinutes: 5, contextPercent: 50 })
        .catch(() => undefined);
      break;
    case "answer": {
      const id = [...ctx.server.idleDecisions.keys()][0];
      await ctx.server.handle(
        request(ctx, { operation: "idle_decision", decisionRequestId: id, choice: "ignore" }),
      );
      break;
    }
    case "prepareReap":
      ctx.lastReap = await ctx.server.handle(
        request(ctx, {
          operation: "prepare_reap",
          ...(after.forced ? { force: true, reason: "model" } : {}),
        }),
      );
      break;
    case "jobStarted": {
      const call = need("start");
      const job = ctx.sup.create(call.callId, true);
      ctx.sup.memory.get(call.callId).launching = true;
      call.resolve({ details: { job_id: job.id } });
      break;
    }
    case "startFail": {
      const call = need("start");
      if (after.jobs[curKey(before)].phase !== "JNone") {
        ctx.sup.memory.get(call.callId).launching = true;
        ctx.sup.create(call.callId, false);
      }
      call.reject(new Error("Supervisor refused the start"));
      break;
    }
    case "jobExit": {
      const call = need("poll");
      const ok = after.jobs[curKey(before)].ok;
      call.job.phase = ok ? "completed" : "failed";
      call.job.exit = ok ? 0 : 7;
      call.resolve(ctx.sup.details(call.job));
      break;
    }
    case "gateStop": {
      const call = need("poll");
      skew += 10 * 60_000;
      call.resolve(ctx.sup.details(call.job));
      break;
    }
    case "gateReap": {
      const call = need("reap");
      call.job.removed = true;
      call.resolve({ details: { job_id: call.job.id } });
      break;
    }
    case "gateReapFail":
      need("reap").resolve({ isError: true, content: [{ type: "text", text: "refused" }] });
      break;
    case "crash":
      crash(ctx);
      break;
    case "crashEarly": {
      need("start");
      const early = ctx.history.findLast(
        (state) =>
          state.verification?.runs?.length === 1 &&
          state.verification.runs[0].dispatchState === "not-dispatched",
      );
      crash(ctx);
      ctx.write(early);
      break;
    }
    case "crashMidStart":
      ctx.sup.create(need("start").callId, false);
      crash(ctx);
      break;
    case "crashAfterReap":
      need("reap").job.removed = true;
      crash(ctx);
      break;
    case "restart":
      ctx.server = new TuiWorkerServer(ctx.store, adapterFor(ctx));
      ctx.up = true;
      break;
    case "recover":
      ctx.sup.recovering = true;
      try {
        await startServer(ctx);
      } finally {
        ctx.sup.recovering = false;
      }
      break;
    case "recoverDeferred":
      ctx.backend = false;
      try {
        await startServer(ctx);
      } finally {
        ctx.backend = true;
      }
      break;
    case "jobFinish": {
      const key = Object.keys(after.jobs).find(
        (k) => before.jobs[k].phase === "JRunning" && after.jobs[k].phase === "JDone",
      );
      const callId = [...ctx.keys].find(([, k]) => k === key)?.[0];
      const job = ctx.sup.jobs.get(callId);
      if (job) {
        job.phase = after.jobs[key].ok ? "completed" : "failed";
        job.exit = after.jobs[key].ok ? 0 : 7;
      }
      break;
    }
    case "refused":
      break;
    default:
      throw new Error(`Unknown move ${move}`);
  }
  await quiesce(ctx);
  // Name the dispatch the worker just started after the model's job key.
  for (const call of ctx.sup.pending)
    if (call.kind === "start" && call.inc === ctx.sup.inc && !ctx.keys.has(call.callId))
      ctx.keys.set(call.callId, curKey(after));
}

// ---------------------------------------------------------------- Mismatch rules
// The first field that differs names the rule, refined where the cause is known.
const FIELDS = ["status", "runs", "read", "accepted", "jobs", "sealed", "up"];

function classify(move, field, model, real, before) {
  const open = (runs) => /DIntent|DObserved|DPending/.test(runs);
  if (move === "gateReap" && ["status", "read"].includes(field) && /VPassed/.test(real[field]))
    return "pass-after-stop";
  if (move === "prompt" && field === "runs" && open(model.runs) && real.runs === "")
    return "new-turn-drops-open-dispatch";
  if (["verify", "outcome"].includes(move) && open(modelView(before).runs))
    return "new-run-drops-open-dispatch";
  if (move === "recover" && field === "runs") {
    if (/RChecking\/DNot/.test(real.runs)) return "recovery-leaves-run-checking";
    if (/DIntent/.test(real.runs)) return "unlaunched-intent-never-resolves";
    if (/DPending/.test(real.runs)) return "reaped-job-never-resolves";
  }
  if (move === "recoverDeferred" && field === "runs" && /RChecking/.test(real.runs))
    return "recovery-leaves-run-checking";
  if (move === "ask" && field === "accepted") return "accepted-ignores-idle-decision";
  return `${move}/${field}`;
}

export async function replay(steps) {
  const covered = new Set();
  const mismatches = [];
  const configured = steps[0].state.configured;
  const ctx = fixture(configured);
  try {
    ctx.server = new TuiWorkerServer(ctx.store, adapterFor(ctx));
    await startServer(ctx);
    ctx.server.running(true);
    await quiesce(ctx);
    for (const step of steps.slice(1)) {
      try {
        await act(ctx, step);
      } catch (error) {
        const rule = error.notWaiting ? `${step.move}/not-waiting` : `${step.move}/threw`;
        mismatches.push({ rule, step: step.index, move: step.move, detail: String(error) });
        break;
      }
      covered.add(step.move);
      const model = modelView(step.state);
      const real = await realView(ctx);
      const field = FIELDS.find((key) => model[key] !== real[key]);
      if (field) {
        mismatches.push({
          rule: classify(step.move, field, model, real, step.before),
          step: step.index,
          move: step.move,
          detail: { field, model: model[field], real: real[field] },
        });
        break;
      }
    }
  } finally {
    if (ctx.up) crash(ctx);
    rmSync(ctx.base, { recursive: true, force: true });
    rmSync(ctx.cwd, { recursive: true, force: true });
  }
  return { mismatches, covered: [...covered] };
}
