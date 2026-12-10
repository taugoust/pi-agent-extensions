export type WorktreePolicyEvent = {
  type: "worktreePolicy";
  superseded: boolean;
  hasOwnWorktree: boolean;
  borrowedWorktree: boolean;
  cleanupRequested: boolean;
  cleanupConfigured: boolean;
};
export type Decision = { cleanup: boolean; mergedRootPolicy: boolean };
export type Result = { accepted: true; decision: Decision };
export type ReapOutcome = { notifyRefusal: boolean; keepWorkerListed: boolean };
export type ReapRefusalPolicy = { keepRefused: boolean };
export type ReapOutcomeEvent = {
  type: "reapOutcome";
  automatic: boolean;
  refused: boolean;
  workerReaped: boolean;
};
export type ReapRefusalPolicyEvent = {
  type: "reapRefusalPolicy";
  cleanupEnabled: boolean;
  deadGoalAttempt: boolean;
  mergedRootPolicy: boolean;
  root: { ownerSessionId: string; taskId: string; childId: string };
  blocked: { ownerSessionId: string; taskId: string; childId: string }[];
};
export type Event = WorktreePolicyEvent | ReapOutcomeEvent | ReapRefusalPolicyEvent;
type OutcomeResult = { accepted: true; decision: ReapOutcome };
type RefusalResult = { accepted: true; decision: ReapRefusalPolicy };
type TransitionResult = Result | OutcomeResult | RefusalResult;
export type ReapRefusalNoticeEvent = {
  type: "reapRefusalNotice";
  id: string;
  jobId: string;
  childId: string;
  displayName: string;
  state: string;
  reason: string;
  workerReaped: boolean;
};

/** Decide reap scope and refusal handling from authenticated child policy facts. */
export function step(event: WorktreePolicyEvent): Result;
export function step(event: ReapOutcomeEvent): OutcomeResult;
export function step(event: ReapRefusalPolicyEvent): RefusalResult;
export function step(event: Event): TransitionResult;
export function step(event: Event): TransitionResult {
  if (event.type === "reapOutcome") {
    const keepWorkerListed = event.refused && !event.workerReaped;
    return {
      accepted: true,
      decision: {
        notifyRefusal: event.automatic && keepWorkerListed,
        keepWorkerListed,
      },
    };
  }
  if (event.type === "reapRefusalPolicy") {
    const rootRefused = event.blocked.some(
      (identity) =>
        identity.ownerSessionId === event.root.ownerSessionId &&
        identity.taskId === event.root.taskId &&
        identity.childId === event.root.childId,
    );
    return {
      accepted: true,
      decision: {
        keepRefused:
          event.cleanupEnabled &&
          event.deadGoalAttempt &&
          (!event.mergedRootPolicy || !rootRefused),
      },
    };
  }
  const mergedRootPolicy = !event.superseded && event.hasOwnWorktree && !event.borrowedWorktree;
  return {
    accepted: true,
    decision: {
      cleanup:
        !event.superseded &&
        (mergedRootPolicy || event.cleanupRequested || event.cleanupConfigured),
      mergedRootPolicy,
    },
  };
}

/** A failed automatic reap remains actionable and explains the refusal to the parent. */
export function reapOutcome(event: ReapOutcomeEvent): OutcomeResult {
  return step(event);
}

export function refusalPolicy(event: ReapRefusalPolicyEvent): RefusalResult {
  return step(event);
}

export function refusalNotice(event: ReapRefusalNoticeEvent) {
  const outcome = reapOutcome({
    type: "reapOutcome",
    automatic: true,
    refused: true,
    workerReaped: event.workerReaped,
  }).decision;
  if (!outcome.notifyRefusal) return undefined;
  return {
    kind: "subagent" as const,
    id: `${event.id}:reap-refusal`,
    job_id: event.jobId,
    child_id: event.childId,
    displayName: event.displayName,
    state: event.state,
    message: `Automatic reap was refused. ${event.reason}`,
    completion: true as const,
  };
}
