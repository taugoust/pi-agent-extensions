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
export type State = {
  phase: Phase;
  epoch?: string;
  deadline?: number;
  processRequested: boolean;
};
export type Event =
  | { type: "begin"; epoch: string; deadline: number }
  | { type: "authorizeProcess"; parentActive: boolean }
  | { type: "processCreated" }
  | { type: "ready"; ready: boolean; runtimeAuthenticated: boolean }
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
      type: "authorizeFailure";
      recordLaunching: boolean;
      epochChanged: boolean;
      processAlive: boolean;
      beforeProcess: boolean;
    }
  | { type: "failureStopped"; dispatch: Dispatch }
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
  | "beforeProcess"
  | "probeFence"
  | "cancelBeforeProcess"
  | "settleLost"
  | "settleTerminal"
  | "settleReaped";
export type Result =
  | { accepted: true; state: State; decision?: Decision }
  | { accepted: false; state: State; reason: string };

const reject = (state: State, reason: string): Result => ({ accepted: false, state, reason });
const accept = (state: State, decision?: Decision): Result => ({
  accepted: true,
  state,
  ...(decision ? { decision } : {}),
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
    case "processCreated":
      if (state.phase !== "launching" || !state.processRequested)
        return reject(state, "process creation was not authorized");
      return accept(state);
    case "ready":
      if (state.phase !== "launching") return reject(state, "worker is not launching");
      if (!event.ready || !event.runtimeAuthenticated)
        return reject(state, "worker readiness is not authenticated");
      return accept({ ...state, phase: "ready" });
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
    case "authorizeFailure":
      if (!event.recordLaunching) return accept(state, "none");
      if (event.epochChanged && !event.processAlive)
        return reject(state, "launch cannot fail in this epoch");
      return accept(
        { ...state, phase: "failing" },
        event.beforeProcess ? "beforeProcess" : "stop",
      );
    case "failureStopped":
      if (state.phase !== "failing") return reject(state, "launch failure was not authorized");
      return accept({ ...state, phase: "failed" }, "settleTerminal");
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
