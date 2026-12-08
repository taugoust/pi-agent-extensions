export type Dispatch = "dispatched" | "queued" | "notDispatched" | "none";
export type Phase =
  | "idle"
  | "preparing"
  | "launching"
  | "ready"
  | "prompting"
  | "started"
  | "failing"
  | "failed";
export type Readiness = {
  startedAt: number;
  deadline: number;
  timeoutMs: number;
  tries: number;
  statusTimeoutMs?: number;
  pendingReady?: boolean;
};
export type State = {
  phase: Phase;
  epoch?: string;
  deadline?: number;
  processRequested: boolean;
  readiness?: Readiness;
};
export type Event =
  | { type: "begin"; epoch: string; deadline: number }
  | { type: "authorizeProcess"; parentActive: boolean }
  | { type: "validateContract"; committedLaunchMode: string; observedLaunchMode: string }
  | { type: "processCreated" }
  | { type: "ready"; ready: boolean; runtimeAuthenticated: boolean }
  | { type: "readyBegin"; now: number; timeoutMs: number }
  | { type: "readyLoop"; now: number; runtimeAuthenticated: boolean }
  | { type: "readyRequest"; now: number }
  | { type: "readyAuthority"; ownerClosed: boolean; cancelled: boolean }
  | {
      type: "readyStatus";
      statusOk: boolean;
      reportedReady: boolean;
      hasPid: boolean;
      runtimeAuthenticated: boolean;
    }
  | { type: "readyIdentity"; authenticated: boolean; identityConfirmed: boolean }
  | { type: "readyRuntime"; process: "alive" | "dead" | "unknown" }
  | { type: "readyRetry" }
  | { type: "beforeInitialPrompt"; cancelled: boolean; compact: boolean }
  | { type: "afterCompaction"; cancelled: boolean }
  | { type: "authorizePrompt" }
  | { type: "promptResult"; dispatch: Dispatch }
  | {
      type: "confirmDecision";
      record: "launching" | "legacy" | "other";
      failing: boolean;
      dispatch?: Dispatch;
      processGone: boolean;
      epochChanged: boolean;
    }
  | {
      type: "timeoutDecision";
      launchActive: boolean;
      elapsed: boolean;
      epochChanged: boolean;
      validParentIdentity: boolean;
      parentAlive: boolean;
      runtimeGone: boolean;
      gateGone: boolean;
      neverSpawned: boolean;
      unspawnedCandidate: boolean;
    }
  | {
      type: "failureObservation";
      recordLaunching: boolean;
      epochChanged: boolean;
      alreadyFailing: boolean;
    }
  | {
      type: "authorizeFailure";
      recordLaunching: boolean;
      epochChanged: boolean;
      processAlive: boolean;
      beforeProcess: boolean;
      alreadyFailing: boolean;
    }
  | { type: "failureStopped"; dispatch: Dispatch }
  | { type: "failureStopError"; stopped: boolean }
  | { type: "cancelDecision"; fenced?: boolean; epochChanged?: boolean }
  | { type: "workerDeath"; tombstoneMatches: boolean; runActive: boolean };
export type Decision =
  | "none"
  | "confirm"
  | "adopt"
  | "recoverLegacy"
  | "readDispatch"
  | "expireStopped"
  | "probeNeverSpawned"
  | "fail"
  | "stop"
  | "observe"
  | "beforeProcess"
  | "launch"
  | "refuseFallback"
  | "terminalStopError"
  | "retryStop"
  | "probeFence"
  | "cancelBeforeProcess"
  | "ready"
  | "readyStatus"
  | "recordIdentity"
  | "checkRuntime"
  | "retry"
  | "runtimeExited"
  | "runtimeUnknown"
  | "timeoutAuthenticated"
  | "timeoutUnauthenticated"
  | "ownerShutdown"
  | "cancelled"
  | "compact"
  | "continue"
  | "cancelWorker"
  | "dispatchPrompt"
  | "settleLost"
  | "settleTerminal"
  | "settleReaped";
export type Result =
  | { accepted: true; state: State; decision?: Decision; statusTimeoutMs?: number }
  | { accepted: false; state: State; reason: string };

const reject = (state: State, reason: string): Result => ({ accepted: false, state, reason });
const accept = (state: State, decision?: Decision, statusTimeoutMs?: number): Result => ({
  accepted: true,
  state,
  ...(decision ? { decision } : {}),
  ...(statusTimeoutMs !== undefined ? { statusTimeoutMs } : {}),
});
/** Headless-only launch policy. Filesystem, process and receipt facts are shell observations. */
export function step(state: State, event: Event): Result {
  switch (event.type) {
    case "begin":
      if (!event.epoch || !Number.isSafeInteger(event.deadline) || event.deadline < 0)
        return reject(state, "invalid launch identity or deadline");
      if (!["idle", "failed"].includes(state.phase))
        return reject(state, "launch is already active");
      return accept({
        phase: "preparing",
        epoch: event.epoch,
        deadline: event.deadline,
        processRequested: false,
      });
    case "authorizeProcess":
      if (state.phase !== "preparing") return reject(state, "process launch is not prepared");
      if (!event.parentActive)
        return reject(state, "Parent authority is not active. Refusing headless launch");
      return accept({ ...state, phase: "launching", processRequested: true });
    case "validateContract":
      return accept(
        state,
        event.committedLaunchMode === event.observedLaunchMode ? "launch" : "refuseFallback",
      );
    case "processCreated":
      if (state.phase !== "launching" || !state.processRequested)
        return reject(state, "process creation was not authorized");
      return accept(state);
    case "ready":
      if (state.phase !== "launching") return reject(state, "worker is not launching");
      if (!event.ready || !event.runtimeAuthenticated)
        return reject(state, "worker readiness is not authenticated");
      return accept({ ...state, phase: "ready" });
    case "readyBegin":
      if (!Number.isFinite(event.now) || !Number.isFinite(event.timeoutMs) || event.timeoutMs < 0)
        return reject(state, "invalid readiness deadline");
      return accept({
        ...state,
        readiness: {
          startedAt: event.now,
          deadline: event.now + event.timeoutMs,
          timeoutMs: event.timeoutMs,
          tries: 0,
        },
      });
    case "readyLoop": {
      const readiness = state.readiness;
      if (!readiness) return reject(state, "readiness was not started");
      return accept(
        state,
        event.now >= readiness.deadline
          ? event.runtimeAuthenticated
            ? "timeoutAuthenticated"
            : "timeoutUnauthenticated"
          : "readyStatus",
      );
    }
    case "readyRequest": {
      const readiness = state.readiness;
      if (!readiness) return reject(state, "readiness was not started");
      const timeouts = [1000, 2000, 5000, 10_000];
      const timeout = Math.max(
        100,
        Math.min(
          timeouts[Math.min(readiness.tries, timeouts.length - 1)],
          readiness.deadline - event.now,
        ),
      );
      return accept(
        {
          ...state,
          readiness: {
            ...readiness,
            tries: readiness.tries + 1,
            statusTimeoutMs: timeout,
          },
        },
        "readyStatus",
        timeout,
      );
    }
    case "readyAuthority":
      return accept(
        state,
        event.ownerClosed ? "ownerShutdown" : event.cancelled ? "cancelled" : "readyStatus",
      );
    case "readyStatus": {
      const readiness = state.readiness;
      if (!readiness) return reject(state, "readiness was not started");
      if (event.statusOk && event.hasPid)
        return accept(
          { ...state, readiness: { ...readiness, pendingReady: event.reportedReady } },
          "recordIdentity",
        );
      if (event.statusOk && event.reportedReady && event.runtimeAuthenticated)
        return accept({ ...state, phase: "ready" }, "ready");
      return accept(state, event.runtimeAuthenticated ? "checkRuntime" : "retry");
    }
    case "readyIdentity": {
      const readiness = state.readiness;
      if (!readiness) return reject(state, "readiness was not started");
      if (readiness.pendingReady && event.authenticated && event.identityConfirmed)
        return accept({ ...state, phase: "ready" }, "ready");
      return accept(state, event.authenticated ? "checkRuntime" : "retry");
    }
    case "readyRuntime":
      return accept(
        state,
        event.process === "dead"
          ? "runtimeExited"
          : event.process === "unknown"
            ? "runtimeUnknown"
            : "retry",
      );
    case "readyRetry":
      if (!state.readiness) return reject(state, "readiness was not started");
      return accept(state, "retry");
    case "beforeInitialPrompt":
      return accept(
        state,
        event.cancelled ? "cancelWorker" : event.compact ? "compact" : "continue",
      );
    case "afterCompaction":
      return accept(state, event.cancelled ? "cancelWorker" : "dispatchPrompt");
    case "authorizePrompt":
      return accept({ ...state, phase: "prompting" });
    case "promptResult":
      if (state.phase !== "prompting") return reject(state, "initial prompt was not authorized");
      if (event.dispatch !== "queued" && event.dispatch !== "dispatched")
        return reject(state, "initial prompt dispatch is undecided");
      return accept({ ...state, phase: "started" });
    case "confirmDecision":
      if (event.record === "other" || event.failing) return accept(state, "none");
      if (event.dispatch === undefined) return accept(state, "readDispatch");
      if (event.record === "legacy") return accept(state, "recoverLegacy");
      if (event.dispatch === "dispatched") return accept({ ...state, phase: "started" }, "confirm");
      if (event.processGone && event.epochChanged)
        return accept({ ...state, phase: "failed" }, "adopt");
      return accept(state, "none");
    case "timeoutDecision":
      if (!event.launchActive || !event.elapsed) return accept(state, "none");
      if (!event.epochChanged) return accept(state, "fail");
      if (!event.validParentIdentity || event.parentAlive) return accept(state, "none");
      if (event.runtimeGone || event.gateGone || event.neverSpawned)
        return accept({ ...state, phase: "failed" }, "expireStopped");
      if (event.unspawnedCandidate) return accept(state, "probeNeverSpawned");
      return accept(state, "fail");
    case "failureObservation":
      if (!event.recordLaunching) return accept(state, "none");
      return accept(state, !event.alreadyFailing && event.epochChanged ? "observe" : "stop");
    case "authorizeFailure":
      if (!event.recordLaunching) return accept(state, "none");
      if (!event.alreadyFailing && event.epochChanged && !event.processAlive)
        return reject(state, "launch cannot fail in this epoch");
      return accept({ ...state, phase: "failing" }, event.beforeProcess ? "beforeProcess" : "stop");
    case "failureStopped":
      if (state.phase !== "failing") return reject(state, "launch failure was not authorized");
      return accept({ ...state, phase: "failed" }, "settleTerminal");
    case "failureStopError":
      return accept(
        { ...state, phase: event.stopped ? "failed" : "failing" },
        event.stopped ? "terminalStopError" : "retryStop",
      );
    case "cancelDecision":
      if (event.fenced === undefined) return accept(state, "probeFence");
      if (event.fenced && event.epochChanged) return accept(state, "adopt");
      return accept(state, event.fenced ? "cancelBeforeProcess" : "fail");
    case "workerDeath":
      if (event.tombstoneMatches) return accept({ ...state, phase: "failed" }, "settleReaped");
      return accept(
        { ...state, phase: event.runActive ? "failed" : "started" },
        event.runActive ? "settleLost" : "settleTerminal",
      );
  }
}

export const idleState: State = { phase: "idle", processRequested: false };

export function restoredState(epoch: string, deadline: number, phase: Phase = "launching"): State {
  return { phase, epoch, deadline, processRequested: true };
}
