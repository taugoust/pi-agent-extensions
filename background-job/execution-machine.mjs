/** Pure execution and observation protocol. The shell owns probes and publication.
 * Publication candidates are not authority until the exclusive link succeeds or its winner is read.
 * @typedef {'empty' | 'starting' | 'running' | 'completed' | 'failed' | 'cancelled' |
 * 'lost' | 'unavailable' | 'checking' | 'approved' | 'deduplicating' | 'done'} Status
 * @typedef {{status: Status, [key: string]: any}} State
 * @typedef {{type: 'adoption', event: import('./execution-adoption.mjs').AdoptionEvent} |
 * import('./execution-start.mjs').StartEvent |
 * {type: 'restore', record: any, reconcile: boolean} |
 * {type: 'reserve' | 'spawn'} |
 * {type: 'launch-probe', probe: 'ready' | 'cancel' | 'result' | 'deadline' | 'controller',
 * present?: boolean, actualToken?: string, expectedToken?: string, unreadable?: boolean} |
 * {type: 'prelaunch-cancel', present: boolean} |
 * {type: 'cancel-begin', record: any} |
 * {type: 'cancel-lost-process' | 'cancel-lost-killed' | 'cancel-native-killed', alive: boolean} |
 * {type: 'cancel-term-signalled', succeeded: boolean} |
 * {type: 'cancel-settled', settled: boolean} |
 * {type: 'cancel-marker-written' | 'cancel-command-term-signalled' |
 * 'cancel-supervised-requested' | 'cancel-adopted-signalled'} |
 * {type: 'adopt-process' | 'adopt-pane', metadata: any} |
 * {type: 'release-gate' | 'command-exit', cancelled: boolean} |
 * {type: 'command-close', code: number | null, signal: string | null,
 * loggerFailed?: boolean, cancelled?: boolean} |
 * {type: 'launch-failed', cancelled: boolean, reason?: string} |
 * {type: 'cancellation-requested'} |
 * {type: 'published', winner: any} |
 * {type: 'publication-error', reason: string} |
 * {type: 'pane', unknown?: boolean, gone?: boolean, jobEnded?: boolean, dead?: boolean,
 * exitCode?: number, reason?: string, observationError?: string} |
 * {type: 'process' | 'command-process', alive: boolean | undefined} |
 * {type: 'owner', expired: boolean, alive: boolean | undefined} |
 * ({type: 'runner'} & Pick<import('./tmux.ts').PaneState, 'exists'|'dead'>) |
 * {type: 'late-result', result?: any}} Event
 */
import { startStep } from "./execution-start.mjs";
import { adoptionStep } from "./execution-adoption.mjs";

const terminal = new Set(["completed", "failed", "cancelled", "lost"]);
const reject = (reason) => ({ rejected: reason });
/**
 * @template {Event} E
 * @param {State} state
 * @param {E} event
 * @returns {import('./model-result.ts').ExecutionResult<State, E>}
 */
export function step(state, event) {
  if (event.type === "adoption") return adoptionStep(state, event.event);
  if (event.type.startsWith("start-")) return startStep(state, event);
  if (event.type.startsWith("cancel-")) return cancelStep(state, event);
  const next = { ...state };
  const accept = (effect) => {
    next.awaiting = effect;
    return { state: next, effect };
  };
  const finish = (status, exitCode, reason) => {
    next.status = status;
    next.candidate = { status, exitCode, reason };
    return accept(next.reconcile ? "publish" : "return");
  };
  if (event.type === "restore") {
    if (state.status !== "empty") return reject("already restored");
    Object.assign(next, event.record, { reconcile: event.reconcile });
    if (next.result) {
      next.includeLaunch = true;
      next.status = next.result.status;
      return accept("return");
    }
    next.includeLaunch = !!next.launch && !next.metadata.pane && !next.metadata.observed;
    next.status = next.launch ? "running" : "starting";
    return accept(
      next.metadata.pane
        ? "pane"
        : next.metadata.observed
          ? "process"
          : next.launch
            ? "runner"
            : "owner",
    );
  }
  if (event.type === "published") {
    if (!state.candidate || state.result) return reject("no publication candidate");
    const winner = event.winner;
    if (!winner || !terminal.has(winner.status)) return reject("invalid publication outcome");
    next.result = winner;
    next.status = next.result.status;
    return accept("return");
  }
  if (event.type === "publication-error" && state.publicationErrorsUnavailable) {
    next.status = "unavailable";
    next.candidate = undefined;
    next.observationError = event.reason;
    return accept("return");
  }
  // A close and a launch-gate error can each propose a result. Only the shell's exclusive
  // publication settles authority, so a second failure proposal must still reach that fence.
  const competingFailure = event.type === "launch-failed" && state.candidate && !state.result;
  if (terminal.has(state.status) && !competingFailure) return reject("terminal execution");
  if (
    ["pane", "process", "owner", "runner", "late-result", "command-process"].includes(event.type) &&
    state.awaiting !== event.type
  )
    return reject("unexpected observation");
  switch (event.type) {
    case "launch-probe": {
      if (state.status !== "starting" || state.spawned || state.gateReady || state.launchError)
        return reject("invalid launch probe");
      const probe = state.launchProbe ?? "ready";
      if (event.probe !== probe) return reject("unexpected launch probe");
      let present = event.present;
      if (probe === "controller") {
        present = !!event.actualToken && event.actualToken === event.expectedToken;
        if (event.unreadable) present = false;
      }
      if (probe === "ready" && present) {
        next.gateReady = true;
        return accept("launch-ready");
      }
      const failures = {
        cancel: "launch was cancelled",
        result: "launch controller published a terminal result",
        deadline: "launch controller handshake timed out",
        controller: "launch controller exited before opening launch gate",
      };
      if (probe !== "ready" && (probe === "controller" ? !present : present)) {
        next.launchError = failures[probe];
        return accept("launch-error");
      }
      next.launchProbe = {
        ready: "cancel",
        cancel: "result",
        result: "deadline",
        deadline: "controller",
        controller: "ready",
      }[probe];
      return accept(probe === "controller" ? "wait-launch" : next.launchProbe);
    }
    case "prelaunch-cancel":
      if (
        state.status !== "starting" ||
        state.spawned ||
        !state.gateReady ||
        state.prelaunchChecked ||
        state.launchError
      )
        return reject("invalid prelaunch guard");
      next.prelaunchChecked = true;
      if (event.present) {
        next.launchError = "launch was cancelled";
        return accept("launch-error");
      }
      return accept("prepare-command");
    case "adopt-process":
    case "adopt-pane":
      if (state.status !== "empty") return reject("already adopted");
      if (event.type === "adopt-process" ? !event.metadata?.observed : !event.metadata?.pane)
        return reject("missing adoption identity");
      next.metadata = event.metadata;
      next.status = "running";
      return accept("create");
    case "reserve":
      if (state.status !== "empty") return reject("already reserved");
      next.status = "starting";
      return accept("reserve");
    case "spawn":
      if (state.status !== "starting" || state.spawned) return reject("invalid spawn");
      next.spawned = true;
      return accept("spawn");
    case "release-gate":
      if (state.status !== "starting" || !state.spawned) return reject("invalid gate release");
      if (event.cancelled) return finish("cancelled", null, "launch was cancelled");
      next.status = "running";
      return accept("release-gate");
    case "command-exit":
      if (state.status !== "running" || state.exited) return reject("invalid command exit");
      next.exited = true;
      next.cancelledBeforeExit = event.cancelled;
      return accept();
    case "command-close": {
      if (state.status !== "running") return reject("invalid command close");
      const cancelled = state.cancelledBeforeExit ?? event.cancelled;
      const effectiveCode = event.loggerFailed && event.code === 0 ? 125 : event.code;
      const signal = event.signal;
      const status = cancelled
        ? "cancelled"
        : effectiveCode === 0 && signal === null
          ? "completed"
          : "failed";
      return finish(status, effectiveCode, undefined);
    }
    case "launch-failed":
      if (state.status !== "starting" && state.status !== "running" && !competingFailure)
        return reject("invalid launch failure");
      return finish(
        event.cancelled ? "cancelled" : "failed",
        event.cancelled ? null : 125,
        event.reason,
      );
    case "cancellation-requested":
      if (state.status !== "starting" && state.status !== "running")
        return reject("invalid cancellation");
      next.cancelRequested = true;
      return accept("request-cancel");
    case "pane":
      if (!state.metadata?.pane) return reject("not an adopted pane");
      if (event.unknown) {
        next.status = "unavailable";
        next.observationError = event.reason;
        return accept("return");
      }
      if (event.gone) {
        next.releasePane = event.jobEnded;
        return finish("lost", null, event.reason);
      }
      if (!event.dead) {
        next.status = "running";
        next.observationError = event.observationError;
        return accept("return");
      }
      next.publicationErrorsUnavailable = true;
      return finish(
        event.exitCode === undefined ? "lost" : event.exitCode === 0 ? "completed" : "failed",
        event.exitCode ?? null,
        "Adopted pane root process finished. Task delivery is a separate outcome",
      );
    case "process":
      if (!state.metadata?.observed) return reject("not an adopted process");
      if (event.alive === undefined) {
        next.status = "unavailable";
        return accept("return");
      }
      if (event.alive) {
        next.status = "running";
        return accept("return");
      }
      return finish(
        "lost",
        null,
        "Observed process ended or changed identity. Exit status is unavailable (not a success " +
          "assertion)",
      );
    case "owner":
      if (state.launch) return reject("launch already exists");
      if (state.reconcile && event.expired && event.alive === false)
        return finish("lost", null, "launch metadata was never published");
      if (state.reconcile && event.expired && event.alive === undefined) {
        next.status = "unavailable";
        next.observationError = "Owner process identity is unknown";
      }
      return accept("return");
    case "runner":
      if (!state.launch) return reject("missing launch");
      if (event.exists === undefined) {
        next.status = "unavailable";
        next.observationError = "Execution observation is unavailable";
        next.runnerUnavailable = true;
        return accept("late-result");
      }
      if (event.exists && !event.dead) {
        next.status = "running";
        return accept("return");
      }
      next.runnerDead = event.dead;
      return accept("late-result");
    case "late-result":
      if (event.result) {
        next.result = event.result;
        next.status = event.result.status;
        delete next.observationError;
        return accept("return");
      }
      // A publication can race any runner query. Unknown still never proves process death.
      if (state.runnerUnavailable) return accept("return");
      return accept("command-process");
    case "command-process":
      if (event.alive) {
        next.status = "running";
        return accept("return");
      }
      if (!state.reconcile) {
        next.status = "lost";
        return accept("return");
      }
      return finish(
        "lost",
        null,
        state.runnerDead
          ? "tmux pane exited without a result"
          : "owned tmux pane is missing or has a different process identity",
      );
    default:
      return reject("unknown event");
  }
}

function cancelStep(state, event) {
  const next = { ...state };
  const accept = (effect) => {
    next.cancelling = effect;
    if (effect === "wait-term") next.waitMilliseconds = 2000;
    if (effect === "wait-supervised") next.waitMilliseconds = 5000;
    return { state: next, effect };
  };
  const propose = (reason, signal) => {
    next.candidate = { status: "cancelled", exitCode: null, reason, signal };
    return accept("publish-cancel");
  };
  switch (event.type) {
    case "cancel-begin": {
      if (state.cancelling || state.status !== "empty") return reject("cancellation already begun");
      const record = event.record;
      next.cancelRecord = record;
      if (record.metadata.pane) {
        if (record.result) return accept("return-record");
        return accept(record.metadata.pane.job ? "cancel-job" : "cancel-pane");
      }
      if (record.metadata.observed)
        return reject("Adopted jobs are observation-only. No cancellation authority was acquired");
      if (record.result)
        return accept(record.status === "lost" ? "probe-lost-process" : "return-record");
      return accept("write-cancel-marker");
    }
    case "cancel-lost-process":
      if (state.cancelling !== "probe-lost-process") return reject("unexpected lost process");
      return accept(event.alive ? "kill-lost-process" : "return-record");
    case "cancel-lost-killed":
      if (state.cancelling !== "kill-lost-process") return reject("unexpected lost kill");
      return accept(event.alive ? "lost-kill-failed" : "return-record");
    case "cancel-marker-written":
      if (state.cancelling !== "write-cancel-marker") return reject("unexpected cancel marker");
      if (!state.cancelRecord.launch) return propose("cancelled before launch", "SIGTERM");
      return accept("signal-term");
    case "cancel-term-signalled":
      if (state.cancelling !== "signal-term") return reject("unexpected term signal");
      return accept(event.succeeded ? "wait-term" : "signal-command-term");
    case "cancel-command-term-signalled":
      if (state.cancelling !== "signal-command-term") return reject("unexpected command term");
      return accept("wait-term");
    case "cancel-settled":
      if (!["wait-term", "wait-supervised"].includes(state.cancelling))
        return reject("unexpected cancellation settlement");
      if (event.settled) return accept("get-record");
      if (state.cancelling === "wait-term" && state.cancelRecord.metadata.supervised)
        return accept("request-supervised-kill");
      return accept("kill-native");
    case "cancel-supervised-requested":
      if (state.cancelling !== "request-supervised-kill")
        return reject("unexpected supervised kill request");
      return accept("wait-supervised");
    case "cancel-native-killed":
      if (state.cancelling !== "kill-native") return reject("unexpected native kill");
      if (event.alive) return accept("native-kill-failed");
      return propose("cancelled by background_job", "SIGKILL");
    case "cancel-adopted-signalled":
      if (state.cancelling === "cancel-job") {
        next.releasePane = true;
        return propose(
          "The adopted foreground job was cancelled. The pane and its shell keep running",
        );
      }
      if (state.cancelling !== "cancel-pane") return reject("unexpected adopted cancel");
      return propose(
        "The adopted tmux pane was cancelled and retained for inspection. Explicit reap closes " +
          "it. Independently detached work is outside that pane",
      );
    default:
      return reject("unknown cancellation event");
  }
}
