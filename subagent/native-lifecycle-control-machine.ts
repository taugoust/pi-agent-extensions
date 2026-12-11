import type { Status } from "./native-lifecycle-machine.ts";

/** Published lifecycle control state. Missing fields mean the shell did not supply that record. */
export type State = {
  childStatus?: Status;
  groupCancelled?: boolean;
  childExited?: boolean;
  groupReaping?: boolean;
  finishedSince?: { token: string; at: number };
  exitAttempt?: string;
};

export type Event =
  | { type: "operation"; operation: string }
  | { type: "exitGrace"; token: string; now: number; graceMs: number }
  | { type: "publishExitAttempt"; token: string }
  | { type: "abortForeground"; background: boolean; closed: boolean }
  | { type: "foregroundContinuation"; closed: boolean; aborted: boolean }
  | { type: "cancelChild"; pending: boolean; reaped: boolean; launching: boolean }
  | {
      type: "cancelPendingDescendant";
      exactGroup: boolean;
      exactChild: boolean;
      ownerCannotSchedule: boolean;
      pending: boolean;
      allocated: boolean;
      hasManifest: boolean;
      launchAmbiguous: boolean;
      reaped: boolean;
    }
  | { type: "goalStop"; stopped: boolean }
  | { type: "goalResume"; cancelled: boolean; childCancelled: boolean; restart?: boolean }
  | { type: "goalPriorAttempt"; reaped: boolean; processDead: boolean }
  | { type: "goalStopResult"; status: string }
  | { type: "goalCancelResult"; accepted: boolean }
  | { type: "goalPromptStatus"; active: boolean }
  | { type: "goalCancelFailure" }
  | { type: "publishGoalStart" }
  | { type: "publishPrompt"; running: boolean }
  | { type: "publishCancellation"; cancelled: boolean }
  | { type: "publishGroupCancellation"; cancelled: boolean }
  | { type: "publishExit"; exited: boolean }
  | { type: "cancelLaunchResult"; launchFailed: boolean }
  | { type: "finishedWorkerProcess"; processDead: boolean }
  | {
      type: "finishedWorkerExitCandidate";
      active: boolean;
      reaped: boolean;
      exited: boolean;
      reaping: boolean;
    }
  | {
      type: "finishedWorkerExit";
      active: boolean;
      reaped: boolean;
      exited: boolean;
      reaping: boolean;
      isGoal: boolean;
      goalLeftAttempt: boolean;
      hasVerification: boolean;
      needsAttention: boolean;
      hasPendingPrompts: boolean;
      hasReport: boolean;
      notificationCurrent: boolean;
      exitAttemptCurrent: boolean;
    }
  | {
      type: "promptTarget";
      operation: "prompt" | "resume";
      pending: boolean;
      hasManifest: boolean;
      cancelled: boolean;
      launching: boolean;
      dead: boolean;
      exited: boolean;
    };

export type Decision =
  | "operationAllowed"
  | "stampExitGrace"
  | "waitExitGrace"
  | "exitGraceElapsed"
  | "exitAttemptPublished"
  | "abortForeground"
  | "skipForegroundAbort"
  | "cancelForeground"
  | "continueForeground"
  | "cancelPending"
  | "discardReaped"
  | "failLaunching"
  | "cancelWorker"
  | "verifyStopped"
  | "cancelGoal"
  | "keepGoalState"
  | "resumeGoal"
  | "reuseGoalWorker"
  | "resumeGoalSession"
  | "goalCompleted"
  | "goalCancelled"
  | "goalCancelConfirmed"
  | "goalCancelUnconfirmed"
  | "goalPromptAllowed"
  | "goalPromptRejected"
  | "recordGoalCancelFailure"
  | "goalStartPublished"
  | "promptRunningPublished"
  | "promptUnchanged"
  | "cancellationPublished"
  | "cancellationUnchanged"
  | "groupCancellationPublished"
  | "groupCancellationUnchanged"
  | "exitPublished"
  | "exitUnchanged"
  | "cancelLaunchSettled"
  | "cancelLaunchUnconfirmed"
  | "exitWorker"
  | "workerAlreadyExited"
  | "collectExitEvidence"
  | "exitEligible"
  | "skipExit"
  | "holdWithInitialPrompt"
  | "holdAfterStart"
  | "continuePrompt"
  | "resumeDeadWorker"
  | "rejectDeadWorker";

export type Result =
  | { accepted: true; decision: Decision; state: State }
  | {
      accepted: false;
      reason: "groupReaping" | "controllerClosed" | "pendingDescendantUnavailable";
    };

const accepted = (state: State, decision: Decision, nextState: State = state): Result => ({
  accepted: true,
  decision,
  state: nextState,
});

/** Pure lifecycle-control policy and publication reducer. The shell supplies observed facts. */
export function step(state: State, event: Event): Result {
  switch (event.type) {
    case "exitGrace":
      if (state.finishedSince?.token !== event.token)
        return accepted(state, "stampExitGrace", {
          ...state,
          finishedSince: { token: event.token, at: event.now },
        });
      return accepted(
        state,
        event.now - state.finishedSince.at < event.graceMs ? "waitExitGrace" : "exitGraceElapsed",
      );
    case "publishExitAttempt":
      return accepted(state, "exitAttemptPublished", { ...state, exitAttempt: event.token });
    case "abortForeground":
      return !event.background && !event.closed
        ? accepted(state, "abortForeground", { ...state, groupCancelled: true })
        : accepted(state, "skipForegroundAbort");
    case "foregroundContinuation":
      if (event.closed) return { accepted: false, reason: "controllerClosed" };
      return accepted(state, event.aborted ? "cancelForeground" : "continueForeground");
    case "operation":
      if (state.groupReaping && !["status", "output", "result", "cancel"].includes(event.operation))
        return { accepted: false, reason: "groupReaping" };
      return accepted(state, "operationAllowed");
    case "cancelPendingDescendant":
      if (
        !event.exactGroup ||
        !event.exactChild ||
        !event.ownerCannotSchedule ||
        !event.pending ||
        event.allocated ||
        event.hasManifest ||
        event.launchAmbiguous ||
        event.reaped
      )
        return { accepted: false, reason: "pendingDescendantUnavailable" };
      return accepted(state, "cancelPending", { ...state, childStatus: "cancelled" });
    case "cancelChild": {
      const decision = event.pending
        ? "cancelPending"
        : event.reaped
          ? "discardReaped"
          : event.launching
            ? "failLaunching"
            : "cancelWorker";
      return accepted(
        state,
        decision,
        event.pending ? { ...state, childStatus: "cancelled" } : state,
      );
    }
    case "goalStop":
      return accepted(state, event.stopped ? "verifyStopped" : "cancelGoal");
    case "goalResume": {
      const resume = event.cancelled || event.childCancelled || event.restart === true;
      return accepted(
        state,
        resume ? "resumeGoal" : "keepGoalState",
        resume
          ? {
              ...state,
              groupCancelled: false,
              ...(event.childCancelled || event.restart ? { childStatus: "waiting" } : {}),
            }
          : state,
      );
    }
    case "goalPriorAttempt":
      return accepted(
        state,
        !event.reaped && !event.processDead ? "reuseGoalWorker" : "resumeGoalSession",
      );
    case "goalStopResult": {
      const completed = event.status === "complete";
      return accepted(state, completed ? "goalCompleted" : "goalCancelled", {
        ...state,
        childStatus: completed ? "completed" : "cancelled",
        groupCancelled: !completed,
      });
    }
    case "goalCancelResult":
      return accepted(state, event.accepted ? "goalCancelConfirmed" : "goalCancelUnconfirmed");
    case "goalPromptStatus":
      return accepted(state, event.active ? "goalPromptAllowed" : "goalPromptRejected");
    case "goalCancelFailure":
      return accepted(state, "recordGoalCancelFailure", { ...state, groupCancelled: true });
    case "publishGoalStart":
      return accepted(state, "goalStartPublished", { ...state, childStatus: "waiting" });
    case "publishPrompt":
      return accepted(
        state,
        event.running ? "promptRunningPublished" : "promptUnchanged",
        event.running ? { ...state, childStatus: "running", groupCancelled: false } : state,
      );
    case "publishCancellation":
      return accepted(
        state,
        event.cancelled ? "cancellationPublished" : "cancellationUnchanged",
        event.cancelled ? { ...state, childStatus: "cancelled" } : state,
      );
    case "publishGroupCancellation":
      return accepted(
        state,
        event.cancelled ? "groupCancellationPublished" : "groupCancellationUnchanged",
        event.cancelled ? { ...state, groupCancelled: true } : state,
      );
    case "publishExit":
      return accepted(
        state,
        event.exited ? "exitPublished" : "exitUnchanged",
        event.exited ? { ...state, childExited: true } : state,
      );
    case "cancelLaunchResult":
      return accepted(
        state,
        event.launchFailed ? "cancelLaunchSettled" : "cancelLaunchUnconfirmed",
        event.launchFailed ? { ...state, childStatus: "cancelled" } : state,
      );
    case "finishedWorkerProcess":
      return accepted(state, event.processDead ? "workerAlreadyExited" : "exitWorker");
    case "finishedWorkerExitCandidate":
      return accepted(
        state,
        !event.active && !event.reaped && !event.exited && !event.reaping
          ? "collectExitEvidence"
          : "skipExit",
      );
    case "finishedWorkerExit":
      return accepted(
        state,
        !event.active &&
          !event.reaped &&
          !event.exited &&
          !event.reaping &&
          (!event.isGoal || event.goalLeftAttempt) &&
          !event.hasVerification &&
          !event.needsAttention &&
          !event.hasPendingPrompts &&
          event.hasReport &&
          event.notificationCurrent &&
          !event.exitAttemptCurrent
          ? "exitEligible"
          : "skipExit",
      );
    case "promptTarget":
      if (
        !event.dead &&
        event.operation === "prompt" &&
        event.pending &&
        !event.hasManifest &&
        !event.cancelled
      )
        return accepted(state, "holdWithInitialPrompt");
      if (!event.dead && event.launching && !event.hasManifest)
        return accepted(state, "holdAfterStart");
      if (event.dead)
        return accepted(
          state,
          event.operation === "resume" || (event.operation === "prompt" && event.exited)
            ? "resumeDeadWorker"
            : "rejectDeadWorker",
        );
      return accepted(state, "continuePrompt");
  }
}
