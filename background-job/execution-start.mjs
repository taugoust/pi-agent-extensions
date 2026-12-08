/** Pure reservation and launch-controller protocol. Paths, locks and times are observed by I/O.
 * @typedef {{status: string, startPhase?: string, [key: string]: any}} StartState
 * @typedef {{type: 'start-begin', request: {cwd: string, infrastructure?: boolean,
 * maxRunning: number, maxPerCwd: number}} |
 * {type: 'start-session-locked' | 'start-state-locked' | 'start-scan-finished' |
 * 'start-reservations-written' | 'start-new-reservation-written' | 'start-created' |
 * 'start-launch-written' | 'start-unrecorded-closed' | 'start-ready-slept'} |
 * {type: 'start-candidate', excluded: boolean} |
 * {type: 'start-candidate-metadata' | 'start-reconcile-metadata', metadata?: any} |
 * {type: 'start-candidate-result' | 'start-reconcile-result' | 'start-reconcile-inspected',
 * result?: any} |
 * {type: 'start-allocated', metadata: any} |
 * {type: 'start-create-failed', lockOwned: boolean, directoryExists?: boolean} |
 * {type: 'start-before-launch' | 'start-gate-opened' | 'start-cancel-return', aborted: boolean} |
 * {type: 'start-launched', launch: any} |
 * {type: 'start-launch-guard', result?: any, aborted: boolean} |
 * {type: 'start-launch-marker' | 'start-gate-marker', cancelled: boolean} |
 * {type: 'start-launch-error', abortError: boolean, reason: string} |
 * {type: 'start-ready-begin', panePid: number} |
 * {type: 'start-ready-clock', expired: boolean} |
 * {type: 'start-ready-read', ready?: any} |
 * {type: 'start-ready-identity', token?: string} |
 * {type: 'start-release-reservation', reservations: string[], id: string}} StartEvent
 */
const reject = (reason) => ({ rejected: reason });
/** @param {StartState} state @param {StartEvent} event */
export function startStep(state, event) {
  const next = { ...state };
  const accept = (effect) => {
    next.startPhase = effect;
    return { state: next, effect };
  };
  const propose = (status, exitCode, reason, signal) => {
    next.startCandidate = { status, exitCode, reason, signal };
  };
  const readyError = (reason) => {
    next.startError = reason;
    return accept("runner-ready-error");
  };
  switch (event.type) {
    case "start-release-reservation":
      if (state.startPhase || state.status !== "empty")
        return reject("reservation release already begun");
      next.reservations = event.reservations.filter((id) => id !== event.id);
      return accept(
        event.reservations.includes(event.id) ? "write-released-reservations" : "release-done",
      );
    case "start-reconcile-metadata":
      if (state.startPhase || state.status !== "empty")
        return reject("reconciliation already begun");
      return accept(
        event.metadata.observed || event.metadata.pane || event.metadata.infrastructure
          ? "exclude-candidate"
          : "reconcile-result",
      );
    case "start-reconcile-result":
      if (state.startPhase !== "reconcile-result") return reject("unexpected reconcile result");
      return accept(event.result ? "exclude-candidate" : "reconcile-inspect");
    case "start-reconcile-inspected":
      if (state.startPhase !== "reconcile-inspect")
        return reject("unexpected reconcile inspection");
      return accept(event.result ? "exclude-candidate" : "keep-candidate");
    case "start-ready-begin":
      if (state.startPhase || state.status !== "empty") return reject("readiness already begun");
      next.expectedPanePid = event.panePid;
      return accept("runner-ready-clock");
    case "start-ready-clock":
      if (state.startPhase !== "runner-ready-clock") return reject("unexpected readiness clock");
      return event.expired
        ? readyError("background-job runner did not publish a matching startup identity")
        : accept("read-runner-ready");
    case "start-ready-read": {
      if (state.startPhase !== "read-runner-ready") return reject("unexpected readiness read");
      const ready = event.ready;
      if (!ready) return accept("sleep-runner-ready");
      if (
        ready.schemaVersion !== 1 ||
        ready.pid !== state.expectedPanePid ||
        !Number.isSafeInteger(ready.pid) ||
        typeof ready.startToken !== "string" ||
        !/^linux-proc:[0-9]+$/.test(ready.startToken) ||
        !Number.isFinite(Date.parse(ready.startedAt))
      )
        return readyError("background-job runner did not publish a matching startup identity");
      next.readyIdentity = ready;
      return accept("probe-runner-identity");
    }
    case "start-ready-slept":
      if (state.startPhase !== "sleep-runner-ready") return reject("unexpected readiness sleep");
      return accept("runner-ready-clock");
    case "start-ready-identity":
      if (state.startPhase !== "probe-runner-identity") return reject("unexpected runner identity");
      return event.token !== state.readyIdentity.startToken
        ? readyError("background-job runner process identity changed during startup")
        : accept("runner-ready");
    case "start-begin":
      if (state.startPhase || state.status !== "empty") return reject("start already begun");
      next.startRequest = event.request;
      return accept("session-lock");
    case "start-session-locked":
      if (state.startPhase !== "session-lock") return reject("unexpected session lock");
      return accept("state-lock");
    case "start-state-locked":
      if (state.startPhase !== "state-lock") return reject("unexpected state lock");
      next.active = [];
      next.reservations = [];
      return accept("scan-reservations");
    case "start-candidate":
      if (state.startPhase !== "scan-reservations") return reject("unexpected candidate");
      return accept(event.excluded ? "scan-reservations" : "read-candidate");
    case "start-candidate-metadata":
      if (state.startPhase !== "read-candidate") return reject("unexpected candidate metadata");
      if (
        !event.metadata ||
        event.metadata.observed ||
        event.metadata.pane ||
        event.metadata.infrastructure
      )
        return accept("scan-reservations");
      next.pendingCandidate = event.metadata;
      return accept("read-candidate-result");
    case "start-candidate-result":
      if (state.startPhase !== "read-candidate-result")
        return reject("unexpected candidate result");
      if (!event.result) {
        next.active = [...state.active, state.pendingCandidate];
        next.reservations = [...state.reservations, state.pendingCandidate.id];
      }
      next.pendingCandidate = undefined;
      return accept("scan-reservations");
    case "start-scan-finished":
      if (state.startPhase !== "scan-reservations") return reject("unfinished reservation scan");
      return accept("write-reservations");
    case "start-reservations-written": {
      if (state.startPhase !== "write-reservations") return reject("unexpected reservation write");
      const request = state.startRequest;
      if (!request.infrastructure && state.active.length >= request.maxRunning) {
        next.startError = `Background job limit reached (${request.maxRunning} running)`;
        return accept("start-refused");
      }
      if (
        !request.infrastructure &&
        state.active.filter((record) => record.cwd === request.cwd).length >= request.maxPerCwd
      ) {
        next.startError =
          `Background job limit reached for ${request.cwd} ` + `(${request.maxPerCwd} running)`;
        return accept("start-refused");
      }
      return accept("allocate-reservation");
    }
    case "start-allocated":
      if (state.startPhase !== "allocate-reservation") return reject("unexpected allocation");
      next.reserved = event.metadata;
      next.reservations = state.startRequest.infrastructure
        ? state.reservations
        : [...state.reservations, event.metadata.id];
      return accept(
        state.startRequest.infrastructure ? "create-reservation" : "write-new-reservation",
      );
    case "start-new-reservation-written":
      if (state.startPhase !== "write-new-reservation") return reject("unexpected new reservation");
      return accept("create-reservation");
    case "start-created":
      if (state.startPhase !== "create-reservation")
        return reject("unexpected reservation creation");
      return accept("before-launch");
    case "start-create-failed":
      if (state.startPhase !== "create-reservation") return reject("unexpected creation failure");
      if (!event.lockOwned) {
        if (event.directoryExists) propose("failed", 125, "Start reservation lost its state lock");
        return accept(event.directoryExists ? "publish-lock-failure" : "throw-create");
      }
      if (state.startRequest.infrastructure) return accept("throw-create");
      next.reservations = state.reservations.slice(0, -1);
      return accept("rollback-reservation");
    case "start-before-launch":
      if (state.startPhase !== "before-launch") return reject("unexpected launch guard");
      if (event.aborted) propose("cancelled", null, "start was aborted before launch", "SIGTERM");
      return accept(event.aborted ? "abort-before-launch" : "launch-pane");
    case "start-launched":
      if (state.startPhase !== "launch-pane") return reject("unexpected pane launch");
      next.unrecordedLaunch = event.launch;
      return accept("write-launch");
    case "start-launch-written":
      if (state.startPhase !== "write-launch") return reject("unexpected launch write");
      next.unrecordedLaunch = undefined;
      return accept("check-launch-cancel");
    case "start-launch-guard":
      if (state.startPhase !== "check-launch-cancel")
        return reject("unexpected launch cancellation");
      next.aborted = event.aborted;
      next.cancelWinner = event.result;
      next.startCandidate = undefined;
      if (!event.result && event.aborted)
        propose("cancelled", null, "start was cancelled during launch", "SIGTERM");
      return accept(event.result || event.aborted ? "cancel-launch" : "read-launch-cancel");
    case "start-launch-marker":
      if (state.startPhase !== "read-launch-cancel")
        return reject("unexpected launch cancel marker");
      if (event.cancelled)
        propose("cancelled", null, "start was cancelled during launch", "SIGTERM");
      return accept(event.cancelled ? "cancel-launch" : "open-launch-gate");
    case "start-gate-opened":
      if (state.startPhase !== "open-launch-gate") return reject("unexpected gate opening");
      next.aborted = event.aborted;
      if (event.aborted)
        propose("cancelled", null, "start was cancelled as its launch gate opened", "SIGTERM");
      return accept(event.aborted ? "cancel-open-gate" : "read-gate-cancel");
    case "start-gate-marker":
      if (state.startPhase !== "read-gate-cancel") return reject("unexpected gate cancel marker");
      if (event.cancelled)
        propose("cancelled", null, "start was cancelled as its launch gate opened", "SIGTERM");
      return accept(event.cancelled ? "cancel-open-gate" : "return-running");
    case "start-cancel-return":
      if (!["cancel-launch", "cancel-open-gate"].includes(state.startPhase))
        return reject("unexpected cancelled return");
      return accept(event.aborted ? "throw-abort" : "get-cancelled-record");
    case "start-launch-error":
      if (
        !state.startPhase ||
        [
          "session-lock",
          "state-lock",
          "scan-reservations",
          "read-candidate",
          "read-candidate-result",
          "write-reservations",
          "start-refused",
          "allocate-reservation",
          "write-new-reservation",
          "create-reservation",
        ].includes(state.startPhase)
      )
        return reject("unexpected launch error");
      next.abortError = event.abortError;
      if (!event.abortError)
        propose("failed", 125, `launch failed: ${event.reason}`.slice(0, 1024));
      return accept(
        state.unrecordedLaunch
          ? "close-unrecorded-pane"
          : event.abortError
            ? "release-reservation"
            : "publish-launch-failure",
      );
    case "start-unrecorded-closed":
      if (state.startPhase !== "close-unrecorded-pane")
        return reject("unexpected unrecorded close");
      next.unrecordedLaunch = undefined;
      return accept(state.abortError ? "release-reservation" : "publish-launch-failure");
    default:
      return reject("unknown start event");
  }
}
