/** Pure decisions for native worker observation and terminal publication. */
export type Status =
  | "pending"
  | "launching"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled"
  | "lost"
  | "skipped";
export type State = { kind: "child"; status: Status } | { kind: "group"; reaping: boolean };
export type WaitingEvidence =
  | boolean
  | {
      verificationRequired: boolean;
      outcomeState?: string;
      waitingOnJobs: unknown;
      activeJobs: unknown;
      verificationStatus?: string;
      hasOutcome: boolean;
    };
export type Event =
  | { type: "liveActivity" }
  | {
      type: "liveReport";
      error: boolean;
      stopReason?: string;
      cancelled: boolean;
      waiting: WaitingEvidence;
      assignedGoalIncomplete: boolean;
      parentCancelledIdle: boolean;
    }
  | {
      type: "workerGone";
      active: boolean;
      assignedGoal: boolean;
      retainedSettled: boolean;
      retainedWaiting: boolean;
    }
  | { type: "initialLaunchPublished"; confirmed: boolean }
  | { type: "prepareLaunch" }
  | { type: "beginLaunch" }
  | { type: "skipLaunch" }
  | { type: "launchFailurePublished"; stopped: boolean }
  | { type: "unstartedLaunchPublished"; policyStatus?: Status }
  | { type: "reaped"; active: boolean; retainedSettled: boolean };
export type Result =
  | { accepted: true; state: State; exited?: boolean }
  | { accepted: false; reason: "wrongState" };

/** Facts are authenticated/observed by the shell. No event proves process liveness. */
export function step(state: State, event: Event): Result {
  if (state.kind !== "child") return { accepted: false, reason: "wrongState" };
  switch (event.type) {
    case "liveActivity":
      return { accepted: true, state: { ...state, status: "running" } };
    case "liveReport": {
      const waitingOnJobs =
        typeof event.waiting !== "boolean" &&
        (event.waiting.waitingOnJobs === true ||
          (Number.isSafeInteger(event.waiting.activeJobs) &&
            (event.waiting.activeJobs as number) > 0));
      const waiting =
        typeof event.waiting === "boolean"
          ? event.waiting
          : (event.waiting.verificationRequired && event.waiting.outcomeState !== "delivered") ||
            (event.waiting.verificationRequired &&
              event.waiting.verificationStatus === "checking") ||
            (event.stopReason === "toolUse" && !event.waiting.hasOutcome);
      return {
        accepted: true,
        state: {
          ...state,
          status: event.parentCancelledIdle
            ? "cancelled"
            : waitingOnJobs || event.assignedGoalIncomplete
              ? "waiting"
              : event.error || event.stopReason === "error"
                ? "failed"
                : event.stopReason === "aborted" || event.cancelled
                  ? "cancelled"
                  : waiting
                    ? "waiting"
                    : "completed",
        },
      };
    }
    case "workerGone": {
      if (!event.active)
        return {
          accepted: true,
          state,
          ...(event.assignedGoal ? {} : { exited: true }),
        };
      const finished = !event.assignedGoal && event.retainedSettled && !event.retainedWaiting;
      return {
        accepted: true,
        state: finished ? state : { ...state, status: "lost" },
        ...(event.assignedGoal ? {} : { exited: true }),
      };
    }
    case "initialLaunchPublished":
      return {
        accepted: true,
        state: {
          ...state,
          status: event.confirmed && state.status === "launching" ? "running" : state.status,
        },
      };
    case "prepareLaunch":
      return { accepted: true, state: { ...state, status: "pending" } };
    case "beginLaunch":
      return { accepted: true, state: { ...state, status: "launching" } };
    case "skipLaunch":
      return { accepted: true, state: { ...state, status: "skipped" } };
    case "unstartedLaunchPublished":
      return {
        accepted: true,
        state:
          state.status === "cancelled"
            ? state
            : { ...state, status: event.policyStatus ?? "failed" },
      };
    case "launchFailurePublished":
      return {
        accepted: true,
        state: { ...state, status: event.stopped ? "failed" : "launching" },
      };
    case "reaped":
      return {
        accepted: true,
        state: event.active && !event.retainedSettled ? { ...state, status: "lost" } : state,
      };
  }
}
