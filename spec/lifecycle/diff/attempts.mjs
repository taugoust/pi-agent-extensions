// Attempts adapter: replays attempt traces against real headless workers.
//
// The target is HeadlessForegroundManager (subagent/headless-foreground.ts). It needs no tmux,
// so it runs the same locally and in the nix sandbox. Each trace gets a fresh Pi home. A driver
// process plays the parent Pi (attempts/driver.ts), so a parent crash is a real SIGKILL and a
// restart is a new manager reading the same records. Workers are real Pi processes in RPC mode
// with a scripted provider (attempts/provider.ts). No model is ever contacted.
//
// Model attempt ("t3", n) is the real child with attempt number n of one task. Moves map to:
//
//   launch, prepareDone   nothing yet. The real launch records and starts in one call
//   commit                subagent launch for n = 1, operation=resume for later attempts
//   releaseGate           observation. The launcher releases its own gate
//   firstPrompt           observation. commit already waits for the initial prompt
//   settle o              the provider ends the turn: task_outcome delivered, partial or
//                         blocked, or a provider error for Failed
//   prompt                operation=prompt
//   cancel                operation=cancel
//   requestExit           nothing. Headless workers have no finished-worker exit
//   seal                  prepare_reap to the worker, which seals and exits
//   workerCrash           SIGKILL the worker's process group
//   observeDeath          a manager refresh
//   reap                  operation=reap
//   notify                the parent got the run's completion: the launch call's result or a
//                         completion notification
//   request, reply        the provider calls request_guidance or questionnaire. The parent
//                         replies through its guidance broker
//   parentCrash           SIGKILL the parent process
//   parentRestart         a new parent process on the same state root
//
// After each step the adapter compares the real child with the model's attempt: whether its
// process exists, its status against the phase and outcome, its reaped flag, its attempt
// number and its open requests.
//
// After a mismatch listed in expected.json the trace goes on. A missed completion masks the
// notifications of that attempt. Any other known mismatch masks the attempt: the rest of the
// trace skips its moves and comparisons, and keeps checking later attempts of the task. An
// unknown mismatch ends the trace.
import {
  Driver,
  killAllWorkers,
  killWorker,
  makeHome,
  observedNewReport,
  pause,
  readWorkerState,
  piBinary,
  removeHome,
  workerAlive,
  writeCommand,
} from "./attempts/env.mjs";

export const name = "attempts";
export const step = "attemptStepFocus";
// Each trace runs real Pi workers, so the budget is small. expected.json matches this budget.
export const traces = 10;
export const maxSteps = 20;
// Rare states, one trace each: a crashed worker reaped, a resumed worker, and a crash in the run
// after a cancelled one.
export const witnesses = [
  ["w_crashReaped", "attemptStepFocus"],
  ["w_resumedWorker", "attemptStepFocus"],
  ["w_laterRunLost", "attemptStepCancelCrash"],
].map(([invariant, step]) => ({ invariant, step, traces: 1 }));
// A run where a cancel ends an open request.
export const focused = [{ step: "attemptStepCancel", traces: 1, maxSteps: 20 }];
// It needs a Pi binary: LIFECYCLE_DIFF_PI, PI_TUI_TEST_PI or `nix build .#pi`.
export const sandbox = false;

const VERBOSE = process.env.LIFECYCLE_DIFF_VERBOSE === "1";
const log = (...args) => {
  if (VERBOSE) console.error("[attempts]", ...args);
};

export async function setup() {
  return { pi: piBinary() };
}

// ---------------------------------------------------------------- Helpers
const ACTIVE = ["pending", "running", "waiting-input", "waiting-permission"];
const SETTLED = ["completed", "failed", "cancelled"];

// The real status and outcome a settled model attempt should show.
function expectedSettled(outcome) {
  switch (outcome) {
    case "Delivered":
      return { status: "completed", outcome: "delivered" };
    case "Partial":
      return { status: "completed", outcome: "partial" };
    case "Blocked":
      return { status: "completed", outcome: "blocked" };
    case "Failed":
      return { status: "failed" };
    case "Cancelled":
      return { status: "cancelled" };
    default:
      return undefined;
  }
}

class Mismatch extends Error {
  constructor(rule, detail) {
    super(`${rule}: ${detail}`);
    this.rule = rule;
    this.detail = detail;
    // The model attempt number the mismatch is about, when it is about one.
    this.n = undefined;
  }
}

// Known rules that only mask an attempt's notifications.
const NOTIFY_RULES = new Set([
  "completion-not-notified",
  "prompted-run-completion-not-notified",
  "completion-lost-across-parent-restart",
]);

// Real launch bound (spawn, 45 s ready, 10 s prompt) plus a wide margin for a loaded host.
const LAUNCH_BOUND_MS = 150_000;

async function waitFor(predicate, timeoutMs, interval = 100) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) return value;
    await pause(interval);
  }
}

// ---------------------------------------------------------------- One trace
class Trace {
  constructor(context) {
    this.home = makeHome(context.pi);
    this.stderr = [];
    this.driver = this.startDriver();
    this.parentUp = true;
    this.parentCrashed = false;
    // Model attempt number -> { jobId, childId, taskId, directory, commands, flight }
    this.real = new Map();
    this.notifies = new Map();
    // What every parent so far received. A crashed parent's results stay received.
    this.flights = {};
    this.notifications = new Map();
    // Attempt numbers whose moves and comparisons are masked, and those whose notifications are.
    this.masked = new Set();
    this.notifyMasked = new Set();
  }

  // A resume starts from the attempt before it, so masking an attempt masks every later one.
  isMasked(n) {
    return [...this.masked].some((m) => m <= n);
  }

  // The attempt number a step acts on, if any.
  stepAttempt(step) {
    return step.picks.a?.[1];
  }

  startDriver() {
    return new Driver(this.home, (text) => {
      this.stderr.push(text);
      if (this.stderr.length > 50) this.stderr.shift();
      log("parent:", text.trimEnd());
    });
  }

  async close() {
    if (this.parentUp) await this.driver.stop();
    else await this.driver.exited;
    killAllWorkers(this.home);
    await pause(100);
    removeHome(this.home);
  }

  async snapshot() {
    if (!this.parentUp) return undefined;
    const snap = await this.driver.request("snapshot");
    Object.assign(this.flights, snap.flights);
    for (const update of snap.notifications) this.notifications.set(update.id, update);
    return snap;
  }

  async childOf(n) {
    const real = this.real.get(n);
    if (!real) return undefined;
    const snap = await this.snapshot();
    return snap?.children.find((child) => child.childId === real.childId);
  }

  async refresh() {
    if (this.parentUp) await this.driver.request("refresh");
  }

  // Refresh until the child matches, or time out and return the last view.
  async settleOn(n, predicate, timeoutMs = 10_000) {
    let child;
    await waitFor(async () => {
      await this.refresh();
      child = await this.childOf(n);
      return child && predicate(child);
    }, timeoutMs);
    return child;
  }

  // The completions the parent received for attempt n: the launch call's own result, unless
  // it returned early for guidance, and every completion notification for its job.
  async completions(n) {
    const real = this.real.get(n);
    await this.snapshot();
    if (!real) return 0;
    const flight = this.flights[real.flight];
    const direct = flight?.state === "resolved" && !flight.guidance ? 1 : 0;
    const notified = [...this.notifications.values()].filter(
      (update) => update.completion && update.jobId === real.jobId,
    ).length;
    return direct + notified;
  }

  restartedSince(n) {
    return this.real.get(n)?.restarted === true;
  }

  // ---------------------------------------------------------------- Moves
  async apply(step) {
    try {
      return await this.applyMove(step);
    } catch (error) {
      if (error instanceof Mismatch) error.n ??= this.stepAttempt(step);
      throw error;
    }
  }

  async applyMove(step) {
    const { move, picks, state } = step;
    const a = picks.a;
    const n = a?.[1];
    const real = n === undefined ? undefined : this.real.get(n);
    switch (move) {
      case "init":
      case "launch":
      case "prepareDone":
      case "releaseGate":
      case "firstPrompt":
      case "requestExit":
        return;
      case "commit":
        return await this.commit(n);
      case "settle": {
        const previousReport = readWorkerState(real.directory).lastReport;
        real.commands++;
        writeCommand(real.directory, real.commands, { settle: picks.o });
        // The worker settles on its own. Without a parent there is no belief to wait for.
        if (!this.parentUp) return await pause(1_000);
        // A prompt receipt sets running optimistically. A concurrent refresh can still read
        // the cancelled run's report. Wait for this settlement's report, not any idle view.
        const observed = (c) =>
          observedNewReport(c, readWorkerState(real.directory), previousReport);
        const child = await this.settleOn(n, (c) => observed(c) && !ACTIVE.includes(c.status));
        if (child && ACTIVE.includes(child.status))
          throw new Mismatch("settled-run-still-active", `status ${child.status}`);
        if (!child || !observed(child))
          throw new Mismatch(
            "settled-report-not-observed",
            `attempt ${n} after command ${real.commands}`,
          );
        return;
      }
      case "prompt": {
        try {
          await this.driver.request("prompt", { jobId: real.jobId });
        } catch (error) {
          const text = error.message;
          if (/previous parent owner/.test(text))
            throw new Mismatch("prompt-refused-after-parent-restart", text);
          throw new Mismatch("prompt-refused", text);
        }
        return;
      }
      case "cancel": {
        try {
          await this.driver.request("cancel", { jobId: real.jobId });
        } catch (error) {
          throw new Mismatch("cancel-refused", error.message);
        }
        return;
      }
      case "seal": {
        try {
          await this.driver.request("seal", { jobId: real.jobId });
        } catch (error) {
          throw new Mismatch("seal-refused", error.message);
        }
        await waitFor(() => !workerAlive(real.directory), 15_000);
        return;
      }
      case "workerCrash":
        killWorker(real.directory);
        await waitFor(() => !workerAlive(real.directory), 5_000, 50);
        return;
      case "observeDeath": {
        const child = await this.settleOn(n, (c) => c.workerAlive === false, 5_000);
        if (child && child.workerAlive !== false)
          throw new Mismatch("death-not-observed", JSON.stringify(child));
        return;
      }
      case "reap": {
        if (!real) return;
        try {
          await this.driver.request("reap", { jobId: real.jobId });
        } catch (error) {
          const text = error.message;
          if (/lacks a verified child-local job cleanup seal/.test(text))
            throw new Mismatch("crashed-headless-worker-not-reapable", text);
          throw new Mismatch("reap-refused", text);
        }
        return;
      }
      case "notify": {
        if (this.notifyMasked.has(n)) return;
        const count = (this.notifies.get(n) ?? 0) + 1;
        this.notifies.set(n, count);
        const got = await waitFor(async () => (await this.completions(n)) >= count, 3_000);
        if (!got) {
          const runNo = state.attempts[`t3#${n}`].runNo;
          const rule = this.restartedSince(n)
            ? "completion-lost-across-parent-restart"
            : runNo > 1
              ? "prompted-run-completion-not-notified"
              : "completion-not-notified";
          throw new Mismatch(
            rule,
            `run ${runNo}, ${await this.completions(n)} completions for ${count} notifications`,
          );
        }
        return;
      }
      case "request": {
        real.commands++;
        writeCommand(real.directory, real.commands, { request: picks.k });
        if (!this.parentUp) return await pause(1_000);
        const raised = await waitFor(async () => {
          const snap = await this.snapshot();
          return snap?.guidance.some(
            (record) => record.childId === real.childId && record.status === "pending",
          );
        }, 10_000);
        if (!raised) throw new Mismatch("request-not-raised", `kind ${picks.k}`);
        return;
      }
      case "reply": {
        try {
          await this.driver.request("answer", { childId: real.childId });
        } catch (error) {
          if (this.requestEndedWithWorker(step, error.message)) return;
          throw new Mismatch("reply-refused", error.message);
        }
        return;
      }
      case "parentCrash": {
        // A run that ended before the crash is the old parent's to report. Let its launch call
        // return first, then count whatever reached the parent before it died as received.
        await waitFor(async () => {
          const snap = await this.snapshot().catch(() => undefined);
          if (!snap) return true;
          return snap.children.every((child) => {
            const real = [...this.real.values()].find((r) => r.childId === child.childId);
            return ACTIVE.includes(child.status) || snap.flights[real?.flight]?.state !== "pending";
          });
        }, 2_000);
        await this.driver.crash();
        this.parentUp = false;
        this.parentCrashed = true;
        // A headless worker watches its owner every 500 ms. Give it time to react, so the
        // comparison sees what the crash did.
        const live = [...this.real.values()].filter((r) => workerAlive(r.directory));
        await waitFor(() => live.every((r) => !workerAlive(r.directory)), 4_000);
        return;
      }
      case "parentRestart":
        for (const real of this.real.values()) real.restarted = true;
        this.driver = this.startDriver();
        this.parentUp = true;
        try {
          await this.driver.request("snapshot", {}, 60_000);
        } catch (error) {
          throw new Mismatch("parent-restart-failed", error.message);
        }
        return;
      default:
        throw new Error(`The attempts adapter has no mapping for move ${move}`);
    }
  }

  // A dead worker's request ends when its connection drops, before the manager observes the
  // death that ends it in the model (see compareRequests). A reply in between finds nothing.
  requestEndedWithWorker(step, text) {
    const key = `t3#${step.picks.a[1]}`;
    const gone = step.before?.attempts[key]?.proc === false;
    return gone && /No pending guidance request/.test(text);
  }

  // A parent's launch or resume is one foreground tool call. It makes its next call only after
  // that one returned, and the manager holds the task's resume lock until then. The call
  // returns a moment after its run ends, so let it before resuming again. A crashed parent's
  // calls never return, and the new parent holds no lock for them.
  async previousCallsReturned(previous) {
    const open = (real) => !real.restarted && this.flights[real.flight]?.state === "pending";
    const pending = () => previous.some(([, real]) => open(real));
    await waitFor(async () => {
      await this.snapshot();
      return !pending();
    }, 10_000);
  }

  async commit(n) {
    const previous = [...this.real.entries()].filter(([m]) => m < n).sort((x, y) => y[0] - x[0]);
    const key = `attempt-${n}`;
    if (previous.length && this.parentUp) await this.previousCallsReturned(previous);
    let started;
    try {
      started = previous.length
        ? await this.driver.request("resume", { key, taskId: previous[0][1].taskId })
        : await this.driver.request("launch", { key });
    } catch (error) {
      throw new Mismatch(previous.length ? "resume-refused" : "launch-refused", error.message);
    }
    if (!started.childId) throw new Mismatch("launch-recorded-nothing", JSON.stringify(started));
    const snap = await this.snapshot();
    const child = snap.children.find((c) => c.childId === started.childId);
    this.real.set(n, {
      jobId: started.jobId,
      childId: started.childId,
      taskId: child.taskId,
      directory: child.directory,
      commands: 0,
      flight: key,
    });
    // The launch pipeline ends when the initial prompt is accepted. The real code bounds it by
    // 45 s for the worker to answer status and 10 s for the prompt, after the spawn. Under load
    // the whole pipeline can pass a minute while the runtime is still unauthenticated, so wait
    // well past that bound before calling a still-launching child stuck.
    const ready = await waitFor(async () => {
      const view = await this.childOf(n);
      return view && (view.started || !ACTIVE.includes(view.status));
    }, LAUNCH_BOUND_MS);
    if (!ready) throw new Mismatch("launch-stuck", await this.launchDetail(n, key));
    const view = await this.childOf(n);
    if (view?.started) return;
    // A failed launch first stops its group, which marks the child cancelled, then seals the
    // worker and only then records the failure. Let the call return to see what it reported.
    await this.launchCallReturned(key);
    throw new Mismatch("launch-failed", await this.launchDetail(n, key));
  }

  async launchCallReturned(key) {
    await waitFor(async () => {
      await this.snapshot();
      return this.flights[key]?.state !== "pending";
    }, LAUNCH_BOUND_MS);
  }

  async launchDetail(n, key) {
    const view = await this.childOf(n);
    const call = JSON.stringify(this.flights[key]);
    return `${JSON.stringify(view)} call ${call} ${this.stderr.join("")}`;
  }

  // ---------------------------------------------------------------- Projection
  async compare(step) {
    for (const key of Object.keys(step.state.attempts)) {
      const n = Number(key.split("#")[1]);
      if (this.isMasked(n)) continue;
      try {
        await this.compareAttempt(step, key, n);
      } catch (error) {
        if (error instanceof Mismatch) error.n ??= n;
        throw error;
      }
    }
  }

  async compareAttempt(step, key, n) {
    const { move, state } = step;
    const attempt = state.attempts[key];
    const real = this.real.get(n);
    if (!real) return;
    // Ground truth first: does the worker process exist?
    let alive = workerAlive(real.directory);
    if (alive && !attempt.proc)
      alive = await waitFor(() => !workerAlive(real.directory), 5_000).then((gone) => !gone);
    if (!alive && attempt.proc) {
      // Give a just-started process a moment, then believe /proc.
      await pause(200);
      alive = workerAlive(real.directory);
    }
    if (attempt.proc && !alive) {
      if (this.parentCrashed && !state.up)
        throw new Mismatch(
          "headless-worker-exits-when-parent-dies",
          `${key} ${attempt.phase} lost its process with the parent`,
        );
      throw new Mismatch("worker-died-unexpectedly", `${key} ${attempt.phase} after ${move}`);
    }
    if (!attempt.proc && alive)
      throw new Mismatch("worker-outlives-model", `${key} ${attempt.phase} after ${move}`);
    if (!this.parentUp) return;
    let child = await this.childOf(n);
    if (!child) throw new Mismatch("attempt-record-missing", key);
    if (attempt.phase === "Running" && attempt.proc && !ACTIVE.includes(child.status))
      child = await this.freshRunningView(n, child);
    if (child.attempt !== n)
      throw new Mismatch("attempt-number-differs", `${key} is real attempt ${child.attempt}`);
    this.comparePhase(key, attempt, child, move);
    await this.compareRequests(key, real, state, move);
  }

  // A refresh between a prompt and the start of its turn still reads the last run's report, so
  // the parent may briefly see a prompted run as settled. The next refresh shows it active.
  async freshRunningView(n, child) {
    const fresh = await this.settleOn(n, (c) => ACTIVE.includes(c.status), 3_000);
    return fresh ?? child;
  }

  // Open requests: the model's against the parent broker's pending records for the child.
  // A dead worker's request ends when its connection drops, before the manager observes the
  // death that ends it in the model. That order is fine, so a gone process may show fewer.
  async compareRequests(key, real, state, move) {
    const open = state.requests.filter((r) => r.attempt === key).length;
    const fewerOk = !state.attempts[key].proc;
    const pending = async () =>
      (await this.snapshot()).guidance.filter(
        (record) => record.childId === real.childId && record.status === "pending",
      ).length;
    const matched = await waitFor(async () => {
      const got = await pending();
      return got === open || (fewerOk && got < open);
    }, 3_000);
    if (matched) return;
    const got = await pending();
    throw new Mismatch(
      got > open ? "request-outlives-run" : "request-lost",
      `${key} has ${open} open requests in the model and ${got} pending after ${move}`,
    );
  }

  comparePhase(key, attempt, child, move) {
    const where =
      `${key} ${attempt.phase}/${attempt.outcome} vs ${child.status}` +
      `${child.outcome ? `/${child.outcome}` : ""} after ${move}`;
    if (attempt.phase === "Reaped") {
      if (!child.reaped) throw new Mismatch("reaped-attempt-not-reaped", where);
      return;
    }
    if (child.reaped) throw new Mismatch("reaped-early", where);
    // A process that is gone but not yet observed may show either belief.
    if (!attempt.proc && attempt.phase !== "Stopped") return;
    switch (attempt.phase) {
      case "Starting":
        if (!child.started && !ACTIVE.includes(child.status))
          throw new Mismatch("starting-attempt-settled", where);
        return;
      case "Running":
        if (!ACTIVE.includes(child.status)) throw new Mismatch("running-attempt-not-active", where);
        return;
      case "Idle":
      case "Stopping":
      case "Stopped": {
        if (ACTIVE.includes(child.status)) {
          throw new Mismatch(
            attempt.phase === "Stopped" ? "stopped-attempt-still-active" : "idle-attempt-active",
            where,
          );
        }
        if (attempt.phase === "Stopped" && child.workerAlive !== false && move === "observeDeath")
          throw new Mismatch("death-not-observed", where);
        const expected =
          attempt.outcome === "Lost"
            ? { status: "lost" }
            : attempt.outcome === "NoEffect"
              ? { status: "lost" }
              : expectedSettled(attempt.outcome);
        if (!expected) return;
        if (child.status !== expected.status) {
          const rule =
            attempt.outcome === "Lost"
              ? "crashed-run-not-lost"
              : child.status === "cancelled"
                ? "cancelled-status-sticks"
                : "outcome-differs";
          throw new Mismatch(rule, where);
        }
        if (expected.outcome && child.outcome !== expected.outcome)
          throw new Mismatch("outcome-differs", where);
        return;
      }
      default:
        return;
    }
  }
}

// ---------------------------------------------------------------- Contract
export async function replay(steps, context, options = {}) {
  const known = options.known ?? new Set();
  const trace = new Trace(context);
  const covered = [];
  const mismatches = [];
  let lastStep = 0;
  try {
    for (const step of steps) {
      const n = trace.stepAttempt(step);
      if (n !== undefined && trace.isMasked(n)) continue;
      log(`step ${step.index} ${step.move}`, JSON.stringify(step.picks));
      lastStep = step.index;
      covered.push(step.move);
      let stop = false;
      // Apply, then compare. A known mismatch masks its part and the comparison runs again.
      for (let round = 0, applied = false; round < 4; round++) {
        try {
          if (!applied) {
            applied = true;
            await trace.apply(step);
          }
          await trace.compare(step);
          break;
        } catch (error) {
          // Anything but a mismatch is an adapter failure. Say where it happened.
          if (!(error instanceof Mismatch)) {
            error.message = `step ${step.index} ${step.move}: ${error.message}`;
            throw error;
          }
          mismatches.push({
            rule: error.rule,
            step: step.index,
            move: step.move,
            detail: error.detail,
          });
          log("mismatch", error.rule, error.detail);
          if (!known.has(error.rule) || error.n === undefined) {
            stop = true;
            break;
          }
          if (NOTIFY_RULES.has(error.rule)) trace.notifyMasked.add(error.n);
          else trace.masked.add(error.n);
        }
      }
      if (stop) break;
    }
  } finally {
    await trace.close();
  }
  return { mismatches, covered: [...new Set(covered)], lastStep };
}
