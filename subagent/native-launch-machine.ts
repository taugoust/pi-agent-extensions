import { launchStarted, type LaunchRecord } from "./launch-record-machine.ts";

export type Action =
  | "observe"
  | "observeFailure"
  | "successor"
  | "successorLease"
  | "relaunchUnstarted"
  | "startPrompt"
  | "sendPromptsAfterStart"
  | "sendPromptsAfterStartWrapper"
  | "afterStartPromptResult"
  | "confirm"
  | "confirmPath"
  | "confirmRecordOutcome"
  | "startPromptMode"
  | "observeMissingManifest"
  | "failState"
  | "resendInitialPrompt"
  | "recoverInitial"
  | "initialPromptReceipt"
  | "scheduleGroup"
  | "launchContract"
  | "timeoutParentResult"
  | "timeoutManifestResult"
  | "timeoutInspectResult"
  | "expire"
  | "timeoutPath"
  | "fail"
  | "failurePath";
export type State = Record<string, never>;
export type Facts = {
  closed?: boolean;
  reaped?: boolean;
  pending?: boolean;
  skippedUnstarted?: boolean;
  runningCount?: number;
  chainReady?: boolean;
  resuming?: boolean;
  currentAttempt?: boolean;
  noEffect?: boolean;
  canceled?: boolean;
  reaping?: boolean;
  exited?: boolean;
  ready?: boolean;
  disposition?: string;
  launchMode?: string;
  contractLaunchMode?: string;
  started?: boolean;
  hasPendingPrompts?: boolean;
  assignedGoal?: boolean;
  compactBeforePrompt?: boolean;
  launching?: boolean;
  launchRecord?: string;
  sameRecord?: boolean;
  nextLaunch?: LaunchRecord;
  alreadyFailing?: boolean;
  launchEpoch?: string;
  currentEpoch?: string;
  processAlive?: boolean;
  failing?: boolean;
  canRetry?: boolean;
  deadlinePassed?: boolean;
  epochCurrent?: boolean;
  validPreviousEpoch?: boolean;
  manifestPresent?: boolean;
  legacy?: boolean;
  dispatchDispatched?: boolean;
  processGone?: boolean;
  epochDifferent?: boolean;
  parentProcessAlive?: boolean;
  manifestProcessKnown?: boolean;
  manifestProcessAlive?: boolean;
  paneDead?: boolean;
  receiptAccepted?: boolean;
  receipt?: string;
  reapReserved?: boolean;
  beforeProcessFailure?: boolean;
  hasWorktree?: boolean;
  queuedOk?: boolean;
  promptMatches?: boolean;
  parentCancelledIdle?: boolean;
  dispatchNone?: boolean;
  dispatchNotDispatched?: boolean;
  exactWorkerEpoch?: boolean;
  undecidedLaunch?: boolean;
  processDead?: boolean;
  readyForPrompts?: boolean;
};
export type Event =
  | { type: "authorize"; action: Action; facts: Facts }
  | {
      type: "scheduleCandidate";
      facts: { closed: boolean; candidatePending: boolean; runningCount: number };
    }
  | {
      type: "scheduleChain";
      facts: { chain: boolean; priorActive: boolean; priorSatisfied: boolean };
    };
export type Result =
  | {
      accepted: true;
      decision?:
        | "launch"
        | "continue"
        | "break"
        | "skipChild"
        | "goal"
        | "compact"
        | "prompt"
        | "retryFailure"
        | "return"
        | "recover"
        | "fail"
        | "failurePath"
        | "defer"
        | "manifestStop"
        | "uncommittedStop"
        | "noStop"
        | "releaseWorktree"
        | "launchSuccessor"
        | "joinFlight"
        | "failPrompt"
        | "consumePrompt"
        | "consumePromptRunning"
        | "recoverLegacy"
        | "confirmDispatch"
        | "adopt"
        | "retain"
        | "inspectManifest"
        | "stopUncommitted"
        | "inspectPane"
        | "stopWorker"
        | "failLaunch"
        | "receiptFailure"
        | "receiptAccepted"
        | "receiptUndecided"
        | "scheduleGroup"
        | "skipGroup"
        | "rejectContract"
        | "unstartedFailure"
        | "confirmed"
        | "resendPrompt"
        | "retainPrompt"
        | "reconcileDispatched"
        | "reconcileNoEffect"
        | "retainRecovery"
        | "sendMode"
        | "skipMode"
        | "keepUncommitted"
        | "alreadyFailing"
        | "beginFailure";
      childState?: "failed";
    }
  | { accepted: false; reason: string };

/** Pure authorization for native launch and startup decisions. The shell supplies observations. */
export function step(_state: State, event: Event): Result {
  if (event.type === "scheduleCandidate") {
    const f = event.facts;
    const decision = f.closed || !f.candidatePending || f.runningCount >= 4 ? "continue" : "launch";
    return { accepted: true, decision };
  }
  if (event.type === "scheduleChain") {
    const f = event.facts;
    const decision = !f.chain
      ? "launch"
      : f.priorActive
        ? "break"
        : f.priorSatisfied
          ? "launch"
          : "skipChild";
    return { accepted: true, decision };
  }
  const { action, facts: f } = event;
  let accepted: boolean;
  switch (action) {
    case "observe":
      accepted = !f.reaped && !f.pending && !f.skippedUnstarted;
      break;
    case "observeFailure":
      accepted = !!f.failing;
      break;
    case "successor":
      accepted = !f.resuming && !!f.currentAttempt;
      break;
    case "successorLease":
      accepted = true;
      break;
    case "relaunchUnstarted":
      accepted = !!f.noEffect;
      break;
    case "startPrompt":
      accepted =
        !f.closed &&
        !f.canceled &&
        !!f.ready &&
        (f.launchMode === "guard-only"
          ? f.disposition === "guard-only"
          : f.launchMode === "pi-auto-controller"
            ? f.disposition === "full" && f.piAutoController === true
            : f.launchMode === "agentsh-child"
              ? f.disposition === "full"
              : f.disposition === "native");
      break;
    case "sendPromptsAfterStart":
      accepted =
        !f.closed &&
        !f.reaping &&
        !f.canceled &&
        !f.reaped &&
        !f.exited &&
        !!f.ready &&
        (f.launchMode === "guard-only"
          ? f.disposition === "guard-only"
          : f.launchMode === "pi-auto-controller"
            ? f.disposition === "full" && f.piAutoController === true
            : f.launchMode === "agentsh-child"
              ? f.disposition === "full"
              : f.disposition === "native");
      break;
    case "sendPromptsAfterStartWrapper":
      accepted = true;
      break;
    case "afterStartPromptResult":
      accepted = true;
      break;
    case "confirm":
      accepted = !!f.launching && !f.failing;
      break;
    case "confirmPath":
    case "startPromptMode":
    case "observeMissingManifest":
    case "failState":
    case "resendInitialPrompt":
    case "recoverInitial":
    case "initialPromptReceipt":
    case "scheduleGroup":
    case "launchContract":
    case "timeoutParentResult":
    case "timeoutManifestResult":
    case "timeoutInspectResult":
      accepted = true;
      break;
    case "confirmRecordOutcome":
      accepted = !!f.nextLaunch;
      break;
    case "expire":
      accepted = !!f.launching && !!f.deadlinePassed;
      break;
    case "timeoutPath":
      accepted = !!f.launching;
      break;
    case "fail":
      accepted = !!f.launching;
      break;
    case "failurePath":
      accepted = true;
      break;
  }
  if (!accepted)
    return { accepted: false, reason: `Native launch action ${action} is not authorized.` };
  if (action === "observeFailure")
    return { accepted: true, decision: f.canRetry ? "retryFailure" : "return" };
  if (action === "confirmPath")
    return {
      accepted: true,
      decision: f.legacy
        ? "recoverLegacy"
        : f.dispatchDispatched
          ? "confirmDispatch"
          : f.processGone && f.epochDifferent
            ? "adopt"
            : "retain",
    };
  if (action === "confirmRecordOutcome")
    return f.sameRecord
      ? { accepted: true, decision: "retain" }
      : launchStarted(f.nextLaunch!)
        ? { accepted: true, decision: "confirmed" }
        : { accepted: true, decision: "unstartedFailure", childState: "failed" };
  if (action === "startPromptMode")
    return {
      accepted: true,
      decision: f.launchMode === "guard-only" ? "sendMode" : "skipMode",
    };
  if (action === "observeMissingManifest")
    return {
      accepted: true,
      decision:
        f.launchRecord === "launching" &&
        (f.launchEpoch === f.currentEpoch || (!!f.launchEpoch && f.processAlive === true))
          ? "keepUncommitted"
          : "stopUncommitted",
    };
  if (action === "failState")
    return {
      accepted: true,
      decision: f.alreadyFailing ? "alreadyFailing" : "beginFailure",
    };
  if (action === "resendInitialPrompt")
    return {
      accepted: true,
      decision:
        !f.parentCancelledIdle &&
        f.launchRecord === "launching" &&
        f.dispatchNone &&
        f.readyForPrompts &&
        !f.canceled
          ? "resendPrompt"
          : "retainPrompt",
    };
  if (action === "recoverInitial")
    return {
      accepted: true,
      decision:
        f.currentAttempt && f.exactWorkerEpoch && f.undecidedLaunch && f.dispatchDispatched
          ? "reconcileDispatched"
          : f.currentAttempt &&
              f.exactWorkerEpoch &&
              f.undecidedLaunch &&
              f.dispatchNotDispatched &&
              f.processDead
            ? "reconcileNoEffect"
            : "retainRecovery",
    };
  if (action === "initialPromptReceipt")
    return {
      accepted: true,
      decision: !f.receiptAccepted
        ? "receiptFailure"
        : f.receipt === "queued" || f.receipt === "accepted"
          ? "receiptAccepted"
          : "receiptUndecided",
    };
  if (action === "scheduleGroup")
    return {
      accepted: true,
      decision:
        !f.reapReserved &&
        !f.canceled &&
        f.ready &&
        (f.launchMode === "guard-only"
          ? f.disposition === "guard-only"
          : f.launchMode === "pi-auto-controller"
            ? f.disposition === "full" && f.piAutoController === true
            : f.launchMode === "agentsh-child"
              ? f.disposition === "full"
              : f.disposition === "native")
          ? "scheduleGroup"
          : "skipGroup",
    };
  if (action === "launchContract")
    return {
      accepted: true,
      decision: f.contractLaunchMode === f.launchMode ? "launch" : "rejectContract",
    };
  if (action === "timeoutParentResult")
    return {
      accepted: true,
      decision: f.parentProcessAlive ? "defer" : "inspectManifest",
    };
  if (action === "timeoutManifestResult")
    return {
      accepted: true,
      decision: !f.manifestPresent
        ? "stopUncommitted"
        : f.manifestProcessKnown && f.manifestProcessAlive
          ? "failLaunch"
          : "inspectPane",
    };
  if (action === "timeoutInspectResult")
    return { accepted: true, decision: f.paneDead ? "stopWorker" : "defer" };
  if (action === "timeoutPath")
    return {
      accepted: true,
      decision: f.epochCurrent ? "fail" : f.validPreviousEpoch ? "recover" : "defer",
    };
  if (action === "successorLease")
    return {
      accepted: true,
      decision: f.hasWorktree && !f.reaped ? "releaseWorktree" : "launchSuccessor",
    };
  if (action === "sendPromptsAfterStartWrapper")
    return {
      accepted: true,
      decision: f.started && f.hasPendingPrompts ? "joinFlight" : "return",
    };
  if (action === "afterStartPromptResult")
    return {
      accepted: true,
      decision: !f.queuedOk
        ? "failPrompt"
        : f.closed || !f.promptMatches
          ? "return"
          : !f.canceled && !f.reaping && !f.reaped && !f.exited
            ? "consumePromptRunning"
            : "consumePrompt",
    };
  if (action === "failurePath")
    return {
      accepted: true,
      decision: f.manifestPresent
        ? "manifestStop"
        : f.beforeProcessFailure
          ? "noStop"
          : "uncommittedStop",
    };
  if (action === "startPrompt")
    return {
      accepted: true,
      decision: f.assignedGoal ? "goal" : f.compactBeforePrompt ? "compact" : "prompt",
    };
  return { accepted: true };
}
