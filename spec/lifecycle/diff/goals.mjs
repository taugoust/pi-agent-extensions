// Differential adapter for the saved Goal: replays model Goal traces against the real
// DelegatedGoalRegistry (workflows/delegated-goals.ts) with a scripted executor.
//
// The model splits a launch into steps. goalStart or goalResume writes LaunchIntent(n), the
// attempt (t1, n) launches, commits, releases its gate and takes its first prompt, and then
// goalCommitLaunch records it. A launch can also fail (launchFail, abandon, a crash and
// observeDeath), and goalReconcile then clears the intent. The registry does a launch in one
// call to executor.start or executor.resume. So goalStart and goalResume begin that call, and
// the scripted executor keeps it open until the model decides the fate of attempt (t1, n):
//
//   goalCommitLaunch                     the call returns the identity of (t1, n)
//   (t1, n) stopped                      the call returns the identity of (t1, n), which the
//                                        registry then observes stopped. The real launch
//                                        returns once the attempt is created
//   goalReconcile, (t1, n) never existed  the call throws DelegatedGoalNoEffectError. The model
//                                        allows this only in a later epoch, so the call has
//                                        usually died with its registry already
//   parentCrash                          the call dies with the registry. A restart loads a
//                                        new registry from the same state dir
//
// Every other executor answer (observe, pause, verifyStopped) is read from the model state,
// which is the ground truth about the coordinator processes. Moves the coordinator makes on
// its own (block, limit, complete, wait, wake, progress) reach the registry by observation,
// through registry.refresh(). Tree moves and the other attempt moves are no-ops here.
//
// After each Goal move and each restart the adapter compares a projection of the registry
// entry with the model's Goal. Status compares by class (none, active, stopped, complete,
// cleared), since the registry learns why a coordinator stopped only by observation.
//
// After a mismatch listed in expected.json the trace goes on. The model's launch intent is the
// truth: the adapter rewrites the registry's intent journal to match it and loads the registry
// again, as an operator who reconciled the Goal by hand would. A refused user action is then
// retried once. Any other mismatch ends the trace.
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The registry uses TypeScript syntax that strip-only mode rejects (parameter properties).
// Transform it the way the repository's test checks do (--experimental-transform-types).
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
const { DelegatedGoalRegistry } = await import(new URL("workflows/delegated-goals.ts", root).href);
const { step: goalStep } = await import(new URL("workflows/delegated-goal-machine.ts", root).href);
const { step: goalRestoreStep } = await import(new URL("shared/goal-restore-policy.ts", root).href);
const { stepWorkerTurn, initialWorkerState, initialWorkerTurnControl } = await import(
  new URL("subagent/worker-turn-machine.ts", root).href
);
const { goalRegistryFixture } = await import(new URL("tests/goal-registry-fixture.ts", root).href);
const { DelegatedGoalNoEffectError } = await import(
  new URL("shared/delegated-goal-errors.ts", root).href
);

export const name = "goals";
// Only coordinator, tree preparation and Goal moves, without crashes. goalFocusCrash adds parent
// crashes, but its walks use up their epochs early and then stay down, so they rarely get past a
// first launch.
export const step = "goalFocus";
// Enough walks that the launch failures and resumes show up on every run.
export const traces = 150;
export const maxSteps = 50;
export const scenarios = true;
// Rare states, reached on purpose. The crash witnesses use goalFocusCrash: a parent crash while
// a launch is in flight, and a launch intent that outlives a restart while its coordinator runs.
export const witnesses = [
  { invariant: "w_reconciled", step: "goalFocusCrash", traces: 3 },
  { invariant: "w_launchAcrossRestart", step: "goalFocusCrash", traces: 3 },
  { invariant: "w_noEffectResumeReconciled", traces: 2 },
  { invariant: "w_secondCoordinator", traces: 2 },
  { invariant: "w_resumedLive", traces: 2 },
];

const SESSION = "lifecycle-diff-goals";
const STATUS = {
  GoalActive: "active",
  GoalPaused: "paused",
  GoalBlocked: "blocked",
  GoalLimited: "budget_limited",
  GoalComplete: "complete",
  GoalCleared: "cleared",
};
const MODEL_CLASS = {
  GoalNone: "none",
  GoalActive: "active",
  GoalPaused: "stopped",
  GoalBlocked: "stopped",
  GoalLimited: "stopped",
  GoalComplete: "complete",
  GoalCleared: "cleared",
};
const REAL_CLASS = {
  active: "active",
  paused: "stopped",
  blocked: "stopped",
  usage_limited: "stopped",
  budget_limited: "stopped",
  complete: "complete",
  cleared: "cleared",
};
// Moves of the coordinator that change its Goal. The registry sees them by observation.
const COORDINATOR_MOVES = new Set([
  "goalBlock",
  "goalLimit",
  "goalComplete",
  "goalWait",
  "goalWake",
  "goalProgress",
]);
const BLOCKED_PREFIX = "Dedicated child delivery requires reconciliation";

const identity = (n) => ({
  taskId: "t1",
  childId: `t1-child-${n}`,
  jobId: `t1-job-${n}`,
  attempt: n,
});
const intentNumber = (goal) => (goal.intent === "NoIntent" ? 0 : goal.intent.value);
const errorText = (error) => (error instanceof Error ? error.message : String(error));

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

// One trace. Holds the model world the executor answers from, the registry and the launch
// call in flight.
class Replay {
  constructor() {
    this.dir = mkdtempSync(join(tmpdir(), "lifecycle-diff-goals-"));
    this.store = goalRegistryFixture();
    this.world = undefined;
    this.after = undefined;
    this.requestNo = 0;
    this.inflight = null;
    // Why the last launch intent may still be pending in the registry.
    this.intentCause = null;
    this.resumeLive = false;
    this.preflightFailureNext = false;
    this.expectedPreflightFailure = false;
    this.needsRefresh = false;
    this.mismatches = [];
    this.covered = new Set();
    // Whether the last mismatch was a refused move, which a resync may retry.
    this.refusedMove = false;
    this.executor = this.makeExecutor();
    this.load();
  }

  load() {
    this.registry = new DelegatedGoalRegistry(
      SESSION,
      this.executor,
      (state) => this.store.save(state),
      this.store.load(),
      { initial: this.store.loadIntent(), save: (intents) => this.store.saveIntent(intents) },
    );
  }

  attempt(n, world = this.world) {
    return world?.attempts[`t1#${n}`];
  }

  // The executor the registry calls. Launches wait for the model, the rest reads the model.
  makeExecutor() {
    return {
      preflight: async () => {
        if (!this.preflightFailureNext) return;
        this.preflightFailureNext = false;
        throw new DelegatedGoalNoEffectError("Coordinator preflight positively found no effect");
      },
      start: (entry) => this.launch("start", entry),
      resume: (entry) => {
        if (this.resumeLive) return Promise.resolve(structuredClone(entry.child));
        return this.launch("resume", entry);
      },
      pause: async () => {
        const status = STATUS[this.after.goal.status] ?? "paused";
        return { status: status === "active" ? "paused" : status, executionStopped: true };
      },
      observe: async (entry) => this.observe(entry),
      // The real inventory finds every unreaped attempt, since each is created before it runs.
      findLaunch: async () => {
        const n = intentNumber(this.world.goal);
        const attempt = this.attempt(n);
        if (attempt && !["Stopped", "Reaped"].includes(attempt.phase))
          throw new Error("Unrecorded launch attempt may still be live");
        return attempt?.phase === "Stopped" ? identity(n) : null;
      },
      verifyStopped: async (entry) => {
        if (!entry.child) return;
        const a = this.attempt(entry.child.attempt);
        if (a && a.phase === "Running" && a.proc) {
          throw new Error(`Coordinator attempt ${entry.child.attempt} is still running`);
        }
      },
    };
  }

  launch(kind, entry) {
    const call = this.inflight;
    if (!call || call.kind !== kind || call.registry === null) {
      return Promise.reject(new Error(`Unscripted ${kind} for ${entry.id}`));
    }
    call.called.resolve();
    return call.result.promise;
  }

  // What the real executor reports about the recorded coordinator. A gone process reads as
  // stopped. A completed Goal keeps its completion receipt.
  observe(entry) {
    if (!entry.child) return null;
    const goal = this.world.goal;
    const status = STATUS[goal.status] ?? "paused";
    const a = this.attempt(entry.child.attempt);
    const alive = a && a.proc && ["Starting", "Running", "Idle", "Stopping"].includes(a.phase);
    if (!alive) {
      return {
        status: status === "active" || status === "cleared" ? "paused" : status,
        executionStopped: true,
        waiting: null,
      };
    }
    return {
      status: status === "cleared" ? "paused" : status,
      executionStopped: a.phase !== "Running",
      waiting: status === "active" && goal.waiting ? "Waiting for a wake" : null,
    };
  }

  entry() {
    return this.registry.snapshot().entries[0];
  }

  request(action, extra = {}) {
    const entry = this.entry();
    return this.registry.mutate(SESSION, {
      action,
      requestId: `r${++this.requestNo}`,
      expectedGoalId: entry.id,
      expectedEntryRevision: entry.revision,
      ...extra,
    });
  }

  pendingAction() {
    const entry = this.entry();
    return entry ? this.registry.pending?.get(entry.id)?.action : undefined;
  }

  // Lets the registry reconcile what it can, the way the next user action would, without
  // changing a stopped Goal. A Pause of a stopped Goal changes nothing.
  async probe() {
    const entry = this.entry();
    if (!entry || entry.status === "active" || this.inflightHere()) return;
    try {
      await this.request("goals.pause");
    } catch {}
  }

  inflightHere() {
    return (
      this.inflight !== null && this.registry !== null && this.inflight.registry === this.registry
    );
  }

  projection() {
    const entry = this.entry();
    if (!entry) return { status: "none", recorded: 0, intent: false };
    // Query the real registry reducer state without synthesizing restoration events.
    // Keep the real registry as the lifecycle oracle, including restart reconciliation.
    const admission = goalStep(this.registry.machine, {
      type: "admit",
      request: { action: "goals.edit", expectedGoalId: entry.id },
    });
    const pending =
      goalStep(this.registry.machine, {
        type: "pending-intent",
        entryId: entry.id,
      }).intent !== undefined;
    if (admission.ok === pending) throw new Error("Reducer pending intent and admission disagree");
    // Live Start/Resume has no recovery banner, but its mutation fence remains.
    const needsRecovery = this.registry.blockedReason(entry.id) !== null;
    if (needsRecovery !== (pending && !this.inflightHere()))
      throw new Error("Registry intent recovery presentation disagrees");
    return {
      status: REAL_CLASS[entry.status] ?? entry.status,
      recorded: entry.child?.attempt ?? 0,
      intent: pending,
    };
  }

  // Compares the registry with the model Goal after a step. Returns false on a mismatch.
  async compare(stepInfo, { probe = true } = {}) {
    if (probe) await this.probe();
    const goal = stepInfo.state.goal;
    const model = {
      status: MODEL_CLASS[goal.status],
      recorded: goal.recorded,
      intent: goal.intent !== "NoIntent",
    };
    const real = this.projection();
    const detail = { model, real, cause: this.intentCause, pending: this.pendingAction() };
    // An intent the model may reconcile now: its attempt is stopped, or it never launched and
    // the epoch that wrote the intent is gone. The registry reconciles it as soon as the
    // launch call fails with no effect.
    const n = intentNumber(goal);
    const a = this.attempt(n, stepInfo.state);
    const reconcilable =
      model.intent &&
      (a ? ["Stopped", "Reaped"].includes(a.phase) : goal.intentEpoch < stepInfo.state.epoch);
    if (model.intent !== real.intent && !(reconcilable && !real.intent)) {
      if (real.intent) {
        const kind = (detail.pending ?? "goals.unknown").replace("goals.", "");
        return this.mismatch(stepInfo, `${kind}-blocked-after-${this.intentCause}`, detail);
      }
      const where = a ? `${a.phase.toLowerCase()}${a.proc ? "-alive" : ""}` : "unlaunched";
      return this.mismatch(stepInfo, `intent-cleared-while-attempt-${where}`, detail);
    }
    if (model.status !== real.status) {
      return this.mismatch(
        stepInfo,
        `${stepInfo.move}-status-${model.status}-real-${real.status}`,
        detail,
      );
    }
    if (model.recorded !== real.recorded) {
      return this.mismatch(stepInfo, `${stepInfo.move}-recorded-mismatch`, detail);
    }
    return true;
  }

  mismatch(stepInfo, rule, detail, refusedMove = false) {
    this.mismatches.push({ rule, step: stepInfo.index, move: stepInfo.move, detail });
    this.refusedMove = refusedMove;
    return false;
  }

  // Makes the registry's launch intent the model's again: no intent when the model has none.
  // Returns false when that can't be done, because a launch call is still in flight.
  resync(stepInfo) {
    if (this.inflightHere()) return false;
    if (stepInfo.state.goal.intent !== "NoIntent" && !this.refusedMove) return false;
    this.store.saveIntent(null);
    this.load();
    this.inflight = null;
    this.intentCause = null;
    return true;
  }

  // A user action the model allows. A refusal is a mismatch.
  async act(stepInfo, action, extra) {
    try {
      await this.request(action, extra);
      return true;
    } catch (error) {
      const message = errorText(error);
      const blocked = message.startsWith(BLOCKED_PREFIX);
      const rule = blocked
        ? `${stepInfo.move}-blocked-after-${this.intentCause}`
        : `${stepInfo.move}-refused`;
      return this.mismatch(
        stepInfo,
        rule,
        { error: message.split("\n")[0], pending: this.pendingAction() },
        true,
      );
    }
  }

  // goalStart and goalResume: the registry writes its intent and calls the executor, which
  // waits for the model to decide the launch.
  async beginLaunch(stepInfo, kind) {
    const n = intentNumber(stepInfo.state.goal);
    const call = {
      kind,
      n,
      registry: this.registry,
      called: deferred(),
      result: deferred(),
    };
    this.inflight = call;
    const outcome = this.request(`goals.${kind}`).then(
      () => ({ ok: true }),
      (error) => ({ ok: false, error }),
    );
    call.outcome = outcome;
    const first = await Promise.race([call.called.promise.then(() => null), outcome]);
    if (first) {
      this.inflight = null;
      if (
        this.expectedPreflightFailure &&
        !first.ok &&
        first.error instanceof DelegatedGoalNoEffectError
      ) {
        this.intentCause = null;
        return true;
      }
      if (first.ok) {
        return this.mismatch(stepInfo, `${stepInfo.move}-completed-without-launch`, {});
      }
      const message = errorText(first.error);
      const blocked = message.startsWith(BLOCKED_PREFIX);
      const rule = blocked
        ? `${kind}-blocked-after-${this.intentCause}`
        : `${stepInfo.move}-refused`;
      return this.mismatch(
        stepInfo,
        rule,
        { error: message.split("\n")[0], pending: this.pendingAction() },
        true,
      );
    }
    if (this.expectedPreflightFailure) {
      const mismatch = this.mismatch(
        stepInfo,
        "preflight-runs-after-launch-intent",
        { pending: this.pendingAction() },
        true,
      );
      this.inflight = null;
      this.intentCause = null;
      call.result.reject(
        new DelegatedGoalNoEffectError("Unexpected launch after preflight rejection"),
      );
      await call.outcome;
      return mismatch;
    }
    this.intentCause = "in-flight-launch";
    return this.compare(stepInfo, { probe: false });
  }

  // The model decided the launch in flight. Settles the executor call and waits for the
  // registry to finish it.
  async settleLaunch(stepInfo, how) {
    const call = this.inflight;
    this.inflight = null;
    // A created attempt is committed. One that stopped is then observed, as the real executor
    // observes a worker that never started. Only an attempt never created had no effect.
    if (how === "no-effect") {
      call.result.reject(new DelegatedGoalNoEffectError(`Attempt ${call.n} never started`));
    } else {
      call.result.resolve(identity(call.n));
    }
    const result = await call.outcome;
    if (how === "failed") {
      this.world = stepInfo.state;
      const error = await this.refresh();
      if (error)
        return this.mismatch(stepInfo, "failed-launch-observation-failed", {
          error: errorText(error),
        });
    }
    if (how !== "no-effect" && !result.ok) {
      return this.mismatch(stepInfo, `${call.kind}-commit-refused`, {
        error: errorText(result.error).split("\n")[0],
      });
    }
    // Why an intent could still be pending after this launch. None after a commit.
    this.intentCause = how === "no-effect" ? "no-effect-launch" : null;
    return true;
  }

  liveLaunchAfterRestart(n) {
    return (
      !this.inflightHere() &&
      this.intentCause === "parent-crash" &&
      this.attempt(n)?.phase === "Running" &&
      this.attempt(n)?.proc === true &&
      ["goals.start", "goals.resume"].includes(this.pendingAction())
    );
  }

  async refresh() {
    try {
      await this.registry.refresh();
    } catch (error) {
      return error;
    }
    return null;
  }

  // Replays one step. Returns false once a mismatch ends the trace.
  async step(stepInfo) {
    const { move, state, before } = stepInfo;
    this.world = before;
    this.after = state;

    if (move === "parentCrash") {
      if (this.inflightHere()) {
        this.inflight.registry = null;
        this.intentCause = "parent-crash";
      }
      this.registry = null;
      this.covered.add(move);
      return true;
    }
    if (move === "parentRestart") {
      this.world = state;
      this.load();
      this.inflight = null;
      this.covered.add(move);
      const entry = this.entry();
      if (entry?.status === "active" || this.needsRefresh) {
        const error = await this.refresh();
        if (error)
          return this.mismatch(stepInfo, "restart-refresh-failed", { error: errorText(error) });
      }
      this.needsRefresh = false;
      // A resume intent left by the crash must stay until its own attempt is stopped.
      const n = intentNumber(state.goal);
      const a = this.attempt(n, state);
      if (n && a?.proc && entry?.child) return this.compare(stepInfo);
      return this.compare(stepInfo, { probe: false });
    }

    if (!state.up && !before.up) {
      // The parent is down. Only the coordinator acts, and the registry sees it on restart.
      if (COORDINATOR_MOVES.has(move)) this.needsRefresh = true;
      return true;
    }

    // Attempt moves that decide the launch in flight.
    if (this.inflightHere() && !move.startsWith("goal")) {
      const a = this.attempt(this.inflight.n, state);
      const was = this.attempt(this.inflight.n, before);
      if (a && a.phase === "Stopped" && was?.phase !== "Stopped") {
        this.covered.add(move);
        return this.settleLaunch(stepInfo, "failed");
      }
      return true;
    }

    switch (move) {
      case "goalCreate":
        this.covered.add(move);
        try {
          await this.registry.mutate(SESSION, {
            action: "goals.create",
            requestId: `r${++this.requestNo}`,
            expectedGoalId: null,
            objective: "Model Goal g1",
          });
        } catch (error) {
          return this.mismatch(stepInfo, "goalCreate-refused", { error: errorText(error) });
        }
        return this.compare(stepInfo);
      case "goalStart":
        this.covered.add(move);
        return this.beginLaunch(stepInfo, "start");
      case "goalPreflightStart":
        this.covered.add(move);
        this.preflightFailureNext = true;
        this.expectedPreflightFailure = true;
        try {
          return await this.beginLaunch(stepInfo, "start");
        } finally {
          this.expectedPreflightFailure = false;
        }
      case "preflightNoEffect":
        this.covered.add(move);
        return this.compare(stepInfo);
      case "goalResume":
        this.covered.add(move);
        return this.beginLaunch(stepInfo, "resume");
      case "goalCommitLaunch": {
        this.covered.add(move);
        if (!this.inflightHere()) {
          const n = intentNumber(before.goal);
          const rule = this.liveLaunchAfterRestart(n)
            ? "launch-lost-on-parent-restart"
            : "goalCommitLaunch-without-live-launch";
          return this.mismatch(stepInfo, rule, {
            n,
            attempt: this.attempt(n),
            cause: this.intentCause,
            pending: this.pendingAction(),
          });
        }
        if (!(await this.settleLaunch(stepInfo, "commit"))) return false;
        return this.compare(stepInfo);
      }
      case "goalReconcile": {
        this.covered.add(move);
        if (this.inflightHere()) {
          // The attempt never launched: the launcher refused before it did anything.
          if (!(await this.settleLaunch(stepInfo, "no-effect"))) return false;
        }
        return this.compare(stepInfo);
      }
      case "parentInterrupt": {
        this.covered.add(move);
        const initial = {
          durable: initialWorkerState(),
          control: initialWorkerTurnControl(),
        };
        let worker = stepWorkerTurn(initial, { type: "interrupt-generation", generation: 1 });
        worker = stepWorkerTurn(worker.state, {
          type: "parent-interrupt",
          action: "mark",
          generation: 1,
          goalAssigned: true,
        });
        const lifecycle = goalRestoreStep(undefined, {
          type: "stop-cause",
          stopReason: "aborted",
          parentInterrupt: worker.parentInterrupt === true,
          retryable: false,
          usageLimited: false,
          contextOverflow: false,
        });
        if (lifecycle.action !== "continue")
          return this.mismatch(stepInfo, "parent-interrupt-paused-goal", { lifecycle });
        const consumed = stepWorkerTurn(worker.state, {
          type: "parent-interrupt",
          action: "consume",
          generation: 1,
          goalAssigned: true,
        });
        if (!consumed.parentInterrupt)
          return this.mismatch(stepInfo, "parent-interrupt-marker-not-consumed", {});
        return this.compare(stepInfo);
      }
      case "goalResumeLive": {
        this.covered.add(move);
        this.resumeLive = true;
        try {
          if (!(await this.act(stepInfo, "goals.resume"))) return false;
        } finally {
          this.resumeLive = false;
        }
        return this.compare(stepInfo);
      }
      case "goalPause":
        this.covered.add(move);
        if (!(await this.act(stepInfo, "goals.pause"))) return false;
        return this.compare(stepInfo);
      case "goalUserComplete":
        this.covered.add(move);
        if (
          !(await this.act(stepInfo, "goals.complete", {
            user_authorized: true,
            userOverride: true,
            summary: "Marked complete by the user from the Work tab.",
          }))
        )
          return false;
        return this.compare(stepInfo);
      case "goalClear":
        this.covered.add(move);
        if (!(await this.act(stepInfo, "goals.clear"))) return false;
        return this.compare(stepInfo);
      default:
        break;
    }

    if (COORDINATOR_MOVES.has(move)) {
      this.covered.add(move);
      if (this.inflightHere()) return true;
      this.world = state;
      const error = await this.refresh();
      if (error) {
        return this.mismatch(stepInfo, `${move}-observation-failed`, { error: errorText(error) });
      }
      return this.compare(stepInfo);
    }
    return true;
  }

  dispose() {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

export async function replay(steps, _context, options = {}) {
  const known = options.known ?? new Set();
  const run = new Replay();
  let lastStep = 0;
  try {
    for (const stepInfo of steps.slice(1)) {
      lastStep = stepInfo.index;
      if (await run.step(stepInfo)) continue;
      const rule = run.mismatches.at(-1).rule;
      if (!known.has(rule) || !run.resync(stepInfo)) break;
      // A refused move runs again on the resynced registry. Otherwise compare again.
      const again = run.refusedMove ? await run.step(stepInfo) : await run.compare(stepInfo);
      if (!again) break;
    }
  } finally {
    run.dispose();
  }
  return { mismatches: run.mismatches, covered: [...run.covered], lastStep };
}
