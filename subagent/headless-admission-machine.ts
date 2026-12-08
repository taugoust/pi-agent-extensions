/** Pure admission and worktree policy for headless foreground operations. */
export type Identity = {
  ownerSessionId: string;
  taskId: string;
  childId: string;
  attempt: number;
};
export type State = Record<string, never>;
export const initial = (): State => ({});
export type Event =
  | {
      type: "authorize-launch";
      ownerMatches: boolean;
      closed: boolean;
      reapReserved: boolean;
      ready: boolean;
    }
  | {
      type: "authorize-provisioning";
      ownerMatches: boolean;
      closed: boolean;
      reapReserved: boolean;
      ready: boolean;
    }
  | {
      type: "guidance-yield";
      observing: boolean;
      activeChild: boolean;
      pendingGuidance: boolean;
    }
  | {
      type: "worktree-candidate";
      candidate: Identity;
      supervisors: (Omit<Identity, "ownerSessionId"> & {
        ownerSessionId: string;
        attempt?: number;
      })[];
      status: string;
      workerAlive?: boolean;
      reaped?: boolean;
      active: boolean;
      legacyFlatDead: boolean;
      runtime: "alive" | "dead" | "unknown" | "not-checked";
      pending: boolean;
      targetWithinPending: boolean;
      hasActivityIdentity: boolean;
      activityIdentityChanged: boolean;
      targetWithinActivity: boolean;
      physicalIdentityValid: boolean;
      observationUnavailable: boolean;
    }
  | {
      type: "retained-target";
      ownerVerified: boolean;
      candidate: Identity;
      candidateReaped: boolean;
      candidateActive: boolean;
      priorAttempt?: number;
    }
  | { type: "owner-handover"; previousOwnerClosing: boolean }
  | { type: "predecessor-wait"; observing: boolean; closed: boolean }
  | { type: "predecessor-wait-settled"; observing: boolean; aborted: boolean }
  | {
      type: "worktree-reap-authorization";
      absolutePath: boolean;
      ownerMatches: boolean;
      reapReserved: boolean;
      justReaped: boolean;
    }
  | {
      type: "launch-recovery";
      signalAborted: boolean;
      ownerClosed: boolean;
      childHasTerminalReport: boolean;
    };
export type Decision =
  | "authorized"
  | "reject-owner"
  | "reject-closed"
  | "reject-reap-reserved"
  | "reject-not-ready"
  | "yield-guidance"
  | "continue"
  | "skip-supervisor"
  | "skip-reaped"
  | "skip-legacy-dead"
  | "block-activity"
  | "reject-activity-identity"
  | "reject-observation"
  | "retain-reaped"
  | "retain-active"
  | "ignore-candidate"
  | "wait-predecessor"
  | "no-predecessor-wait"
  | "allow-predecessor-wait"
  | "reject-owner-shutdown"
  | "reject-cancelled"
  | "allow-worktree-reap"
  | "reject-worktree-reap"
  | "startup-error"
  | "rethrow-launch-error";
export type Result =
  | { accepted: true; state: State; decision: Decision }
  | { accepted: false; state: State; decision: Decision };
const accept = (state: State, decision: Decision): Result => ({ accepted: true, state, decision });
const reject = (state: State, decision: Decision): Result => ({ accepted: false, state, decision });
export function step(state: State, event: Event): Result {
  switch (event.type) {
    case "authorize-launch":
    case "authorize-provisioning":
      if (!event.ownerMatches) return reject(state, "reject-owner");
      if (event.closed) return reject(state, "reject-closed");
      if (event.reapReserved) return reject(state, "reject-reap-reserved");
      if (!event.ready) return reject(state, "reject-not-ready");
      return accept(state, "authorized");
    case "guidance-yield":
      return accept(
        state,
        event.observing && event.activeChild && event.pendingGuidance
          ? "yield-guidance"
          : "continue",
      );
    case "worktree-candidate": {
      if (
        event.supervisors.some(
          (supervisor) =>
            supervisor.ownerSessionId === event.candidate.ownerSessionId &&
            supervisor.taskId === event.candidate.taskId &&
            supervisor.childId === event.candidate.childId &&
            (supervisor.attempt === undefined || supervisor.attempt === event.candidate.attempt),
        )
      )
        return accept(state, "skip-supervisor");
      if (event.status === "reaped" && event.workerAlive === false && !event.active)
        return accept(state, "skip-reaped");
      if (event.legacyFlatDead && !event.active && event.workerAlive === false) {
        if (event.runtime === "dead") return accept(state, "skip-legacy-dead");
        if (event.runtime === "unknown") return reject(state, "reject-observation");
      }
      if (event.pending)
        return accept(state, event.targetWithinPending ? "block-activity" : "continue");
      if (!event.hasActivityIdentity || event.activityIdentityChanged)
        return reject(state, "reject-activity-identity");
      if (!event.targetWithinActivity) return accept(state, "continue");
      if (!event.physicalIdentityValid) return reject(state, "reject-activity-identity");
      if (event.observationUnavailable) return reject(state, "reject-observation");
      return accept(
        state,
        event.reaped && event.status === "reaped" && event.workerAlive === false && !event.active
          ? "continue"
          : "block-activity",
      );
    }
    case "retained-target":
      if (!event.ownerVerified) return accept(state, "ignore-candidate");
      if (event.priorAttempt !== undefined && event.priorAttempt >= event.candidate.attempt)
        return accept(state, "ignore-candidate");
      return accept(
        state,
        event.candidateReaped && !event.candidateActive ? "retain-reaped" : "retain-active",
      );
    case "owner-handover":
      return accept(state, event.previousOwnerClosing ? "wait-predecessor" : "no-predecessor-wait");
    case "predecessor-wait":
      return !event.observing && event.closed
        ? reject(state, "reject-owner-shutdown")
        : accept(state, "allow-predecessor-wait");
    case "predecessor-wait-settled":
      return !event.observing && event.aborted
        ? reject(state, "reject-cancelled")
        : accept(state, "allow-predecessor-wait");
    case "worktree-reap-authorization":
      return event.absolutePath && (event.justReaped || (event.ownerMatches && event.reapReserved))
        ? accept(state, "allow-worktree-reap")
        : reject(state, "reject-worktree-reap");
    case "launch-recovery":
      if (event.signalAborted || event.ownerClosed) return accept(state, "rethrow-launch-error");
      return accept(state, event.childHasTerminalReport ? "continue" : "startup-error");
  }
}
