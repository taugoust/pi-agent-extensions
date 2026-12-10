export type Event = {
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

/** Select reap scope and cleanup mode from authenticated child policy facts. */
export function step(event: Event): Result {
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
export function reapOutcome(event: {
  type: "reapOutcome";
  automatic: boolean;
  refused: boolean;
  workerReaped: boolean;
}): { accepted: true; decision: ReapOutcome } {
  const keepWorkerListed = event.refused && !event.workerReaped;
  return {
    accepted: true,
    decision: {
      notifyRefusal: event.automatic && keepWorkerListed,
      keepWorkerListed,
    },
  };
}

export function refusalPolicy(event: {
  type: "reapRefusalPolicy";
  cleanupEnabled: boolean;
  deadGoalAttempt: boolean;
  mergedRootPolicy: boolean;
  root: { ownerSessionId: string; taskId: string; childId: string };
  blocked: { ownerSessionId: string; taskId: string; childId: string }[];
}): { accepted: true; decision: ReapRefusalPolicy } {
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
        event.cleanupEnabled && event.deadGoalAttempt && (!event.mergedRootPolicy || !rootRefused),
    },
  };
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
