/** Pure execution and observation protocol. The shell owns probes, identity checks and publication.
 * Publication candidates are not authority until the exclusive link succeeds or its winner is read.
 * @typedef {'empty' | 'starting' | 'running' | 'completed' | 'failed' | 'cancelled' |
 * 'lost' | 'unavailable'} Status
 * @typedef {{status: Status, [key: string]: any}} State
 * @typedef {{type: 'restore', record: any, reconcile: boolean} |
 * {type: 'reserve' | 'spawn'} |
 * {type: 'adopt-process' | 'adopt-pane', metadata: any} |
 * {type: 'release-gate' | 'command-exit', cancelled: boolean} |
 * {type: 'command-close', code: number | null, signal: string | null,
 * loggerFailed?: boolean, cancelled?: boolean} |
 * {type: 'launch-failed', cancelled: boolean, reason?: string} |
 * {type: 'cancellation-requested'} |
 * {type: 'published', winner?: any, candidate?: any} |
 * {type: 'publication-error', reason: string} |
 * {type: 'pane', unknown?: boolean, gone?: boolean, jobEnded?: boolean, dead?: boolean,
 * exitCode?: number, reason?: string, observationError?: string} |
 * {type: 'process' | 'command-process', alive: boolean | undefined} |
 * {type: 'owner', expired: boolean, alive: boolean} |
 * {type: 'runner', exists: boolean, dead: boolean} |
 * {type: 'late-result', result?: any}} Event
 */
const terminal = new Set(["completed", "failed", "cancelled", "lost"]);
const reject = (reason) => ({ rejected: reason });
/** @param {State} state @param {Event} event */
export function step(state, event) {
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
    const winner = event.winner ?? event.candidate;
    if (!winner || !terminal.has(winner.status)) return reject("invalid publication outcome");
    next.result = winner;
    // Two legacy inspect paths report lost even if a different terminal publisher won.
    next.status = state.forceLostStatus ? "lost" : next.result.status;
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
      if (event.alive) {
        next.status = "running";
        return accept("return");
      }
      next.readWinner = false;
      return finish(
        "lost",
        null,
        "Observed process ended or changed identity. Exit status is unavailable (not a success " +
          "assertion)",
      );
    case "owner":
      if (state.launch) return reject("launch already exists");
      if (state.reconcile && event.expired && !event.alive) {
        next.forceLostStatus = true;
        return finish("lost", null, "launch metadata was never published");
      }
      return accept("return");
    case "runner":
      if (!state.launch) return reject("missing launch");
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
        return accept("return");
      }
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
