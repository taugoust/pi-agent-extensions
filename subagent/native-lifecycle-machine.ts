/** Native lifecycle decisions. Process evidence never follows from a terminal status. */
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
export type State =
  | { kind: "child"; status: Status; reaped?: boolean; exited?: boolean }
  | { kind: "group"; reaping: boolean; allChildrenReaped?: boolean };
export type GoalIdentity = {
  ownerSessionId: string;
  /** The Goal registry persists no owner lease epoch. A process token is not an epoch. */
  ownerEpoch: null;
  goalId: string;
  taskId: string;
  jobId: string;
  childId: string;
  attempt: number;
  /** The Goal registry does not persist worker epochs, so this is deliberately null. */
  workerEpoch: null;
};
export type GoalEvidence =
  | { kind: "unavailable"; expected: GoalIdentity }
  | { kind: "pending"; expected: GoalIdentity }
  | {
      kind: "registry";
      expected: GoalIdentity;
      sessionId: string;
      entries: Array<{
        id: string;
        status: string;
        child: { taskId: string; jobId: string; childId: string; attempt: number } | null;
      }>;
    };
export type Event =
  | {
      type: "settleRetained";
      waitingOnJobs?: boolean;
      error: boolean;
      stopReason?: string;
      cancelled: boolean;
      waiting: boolean;
    }
  | {
      type: "admitReap";
      children: Array<{ status: Status; finishedGoal: boolean }>;
      allowFinishedWaiters: boolean;
      descendantBlockers: string[];
    }
  | {
      type: "processProof";
      manifest: "present" | "absent";
      launchDidNothing: boolean;
      inspection: "dead" | "alive" | "unknown";
    }
  | { type: "goalLeftAttempt"; evidence: GoalEvidence }
  | { type: "goalRecordsAttempt"; evidence: GoalEvidence }
  | {
      type: "goalAttemptCandidate";
      background: boolean;
      groupReaping: boolean;
      reapReserved: boolean;
      childCount: number;
      assignedGoal: boolean;
      childReaped: boolean;
      status: Status;
    }
  | {
      type: "deadGoalAttempt";
      assignedGoal: boolean;
      goalLeft: boolean | "unknown";
      process: boolean | "unknown";
    }
  | { type: "descendantsReaped"; groups: boolean[][] | "unknown" }
  | {
      type: "settledReapCandidate";
      background: boolean;
      groupReaping: boolean;
      reapReserved: boolean;
      childReaped: boolean;
      status: Status;
      goalAssigned: boolean;
      hasVerification: boolean;
      cleanupWorktreeRequested: boolean;
      cleanupWorktreesOnReap: boolean;
      /** Owns a worktree and its last outcome asks for a next action. */
      unfinishedWorktree: boolean;
    }
  | { type: "settledReapNotificationProof"; notificationCurrent: boolean }
  | { type: "settledReapProcessProof"; exited: boolean; neverLaunched: boolean }
  | { type: "settledReapDeliveryProof"; completionDelivered: boolean }
  | { type: "autoReap"; completionDelivered: boolean; descendantsReaped: boolean }
  | {
      type: "autoReapDescendants";
      descendants: Array<{
        ownerProcessGone: boolean | "unknown";
        settled: boolean;
        leaseAvailable: boolean;
      }>;
    }
  | { type: "schedulerLeaseAdmission"; ownerProcessGone: boolean | "unknown" }
  | {
      type: "restoreReapingFence";
      reaping: boolean;
      ownerLiveness: "alive" | "dead" | "unknown" | "legacy" | "completed";
    }
  | {
      type: "reapChildAdmission";
      status: Status;
      allowFinishedWaiter: boolean;
    }
  | {
      type: "reapAfterExitCandidate";
      background: boolean;
      childReaped: boolean;
      status: Status;
      goalAssigned: boolean;
      hasVerification: boolean;
      cleanupWorktreeRequested: boolean;
      cleanupWorktreesOnReap: boolean;
      /** Owns a worktree and its last outcome asks for a next action. */
      unfinishedWorktree: boolean;
    }
  | {
      type: "prepareReapAdmission";
      children: Array<{ status: Status; finishedWaiter: boolean }>;
    }
  | { type: "markExited"; processProof: boolean | "unknown" }
  | { type: "markReaped"; cleanupComplete: boolean }
  | { type: "finishGroupReap"; childrenReaped: boolean[] }
  | { type: "reapFlightOwner"; closed: boolean; ownerMatches: boolean }
  | {
      type: "coordinatorWorktree";
      gitCheckout: boolean;
      retainedWorktree: boolean;
      borrowedWorktree: boolean;
    }
  | {
      type: "coordinatorResume";
      gitCheckout: boolean;
      priorProcessDead: boolean;
      ownedIntegrationWorktree: boolean;
    };
export type Result =
  | { accepted: true; state: State }
  | {
      accepted: false;
      reason:
        | "wrongState"
        | "alreadyReaping"
        | "busy"
        | "pending"
        | "descendants"
        | "evidenceUnavailable"
        | "incompleteCleanup";
    }
  | {
      accepted: true;
      decision:
        | boolean
        | "unknown"
        | "skip"
        | "reuse"
        | "create"
        | "relaunch"
        | "stop-and-relaunch";
    };

/** Report and Goal facts are authenticated by the shell before entering this reducer.
 * Admission does not prove any process stopped and does not authorize physical removal.
 */
function descendantsAreReaped(groups: boolean[][] | "unknown"): boolean | "unknown" {
  return groups === "unknown" ? "unknown" : groups.every((group) => group.every(Boolean));
}
function goalEvidenceAvailable(
  evidence: GoalEvidence,
): evidence is Extract<GoalEvidence, { kind: "registry" }> {
  return evidence.kind === "registry" && evidence.sessionId === evidence.expected.ownerSessionId;
}
function findGoalEntry(evidence: Extract<GoalEvidence, { kind: "registry" }>) {
  return evidence.entries.find((entry) => entry.id === evidence.expected.goalId);
}
function exactGoalChild(
  evidence: Extract<GoalEvidence, { kind: "registry" }>,
  child: NonNullable<ReturnType<typeof findGoalEntry>>["child"],
): boolean {
  return (
    !!child &&
    child.taskId === evidence.expected.taskId &&
    child.jobId === evidence.expected.jobId &&
    child.childId === evidence.expected.childId &&
    child.attempt === evidence.expected.attempt
  );
}
function goalLeft(evidence: GoalEvidence): boolean | "unknown" {
  if (evidence.kind === "pending" || !goalEvidenceAvailable(evidence)) return "unknown";
  const entry = findGoalEntry(evidence);
  if (!entry?.child || entry.child.taskId !== evidence.expected.taskId) return true;
  if (exactGoalChild(evidence, entry.child)) return entry.status !== "active";
  return entry.child.attempt > evidence.expected.attempt;
}
function goalRecords(evidence: GoalEvidence): boolean | "unknown" {
  if (evidence.kind === "pending" || !goalEvidenceAvailable(evidence)) return "unknown";
  const entry = findGoalEntry(evidence);
  return !!entry && exactGoalChild(evidence, entry.child);
}
export function step(state: State, event: Event): Result {
  switch (event.type) {
    case "settleRetained":
      if (state.kind !== "child") return { accepted: false, reason: "wrongState" };
      return {
        accepted: true,
        state: {
          ...state,
          status: event.waitingOnJobs
            ? "waiting"
            : event.error || event.stopReason === "error"
              ? "failed"
              : event.stopReason === "aborted" || event.cancelled
                ? "cancelled"
                : event.waiting
                  ? "waiting"
                  : "completed",
        },
      };
    case "admitReap":
      if (state.kind !== "group") return { accepted: false, reason: "wrongState" };
      if (state.reaping) return { accepted: false, reason: "alreadyReaping" };
      if (
        event.children.some(
          (child) =>
            child.status === "running" ||
            (child.status === "waiting" && !(event.allowFinishedWaiters && child.finishedGoal)),
        )
      )
        return { accepted: false, reason: "busy" };
      if (
        event.children.some((child) => child.status === "pending" || child.status === "launching")
      )
        return { accepted: false, reason: "pending" };
      if (event.descendantBlockers.length) return { accepted: false, reason: "descendants" };
      return { accepted: true, state: { ...state, reaping: true } };
    case "processProof":
      return {
        accepted: true,
        decision:
          event.manifest === "absent"
            ? event.launchDidNothing
            : event.inspection === "unknown"
              ? "unknown"
              : event.inspection === "dead",
      };
    case "goalLeftAttempt":
      return { accepted: true, decision: goalLeft(event.evidence) };
    case "goalRecordsAttempt":
      return { accepted: true, decision: goalRecords(event.evidence) };
    case "goalAttemptCandidate":
      return {
        accepted: true,
        decision:
          event.background &&
          !event.groupReaping &&
          !event.reapReserved &&
          event.childCount === 1 &&
          event.assignedGoal &&
          !event.childReaped &&
          !["pending", "launching", "running", "waiting"].includes(event.status),
      };
    case "deadGoalAttempt":
      return {
        accepted: true,
        decision:
          !event.assignedGoal || event.goalLeft === false || event.process === false
            ? false
            : event.goalLeft === "unknown" || event.process === "unknown"
              ? "unknown"
              : true,
      };
    case "descendantsReaped":
      return { accepted: true, decision: descendantsAreReaped(event.groups) };
    case "settledReapCandidate":
      return {
        accepted: true,
        decision:
          event.background &&
          !event.groupReaping &&
          !event.reapReserved &&
          !event.childReaped &&
          !["pending", "launching", "running", "waiting"].includes(event.status) &&
          !event.goalAssigned &&
          !event.hasVerification &&
          !event.cleanupWorktreeRequested &&
          !event.cleanupWorktreesOnReap &&
          !event.unfinishedWorktree,
      };
    case "settledReapNotificationProof":
      return { accepted: true, decision: event.notificationCurrent };
    case "settledReapProcessProof":
      return { accepted: true, decision: event.exited || event.neverLaunched };
    case "settledReapDeliveryProof":
      return { accepted: true, decision: event.completionDelivered };
    case "autoReap":
      return {
        accepted: true,
        decision: event.completionDelivered && event.descendantsReaped,
      };
    case "autoReapDescendants":
      return {
        accepted: true,
        decision: event.descendants.some((descendant) => descendant.ownerProcessGone === "unknown")
          ? "unknown"
          : event.descendants.every(
              (descendant) =>
                descendant.ownerProcessGone && descendant.settled && descendant.leaseAvailable,
            ),
      };
    case "schedulerLeaseAdmission":
      return { accepted: true, decision: event.ownerProcessGone === true };
    case "restoreReapingFence":
      return {
        accepted: true,
        decision:
          event.reaping && (event.ownerLiveness === "alive" || event.ownerLiveness === "unknown"),
      };
    case "reapChildAdmission":
      return {
        accepted: true,
        decision:
          !["pending", "launching", "running"].includes(event.status) &&
          !(event.status === "waiting" && !event.allowFinishedWaiter),
      };
    case "reapAfterExitCandidate":
      return {
        accepted: true,
        decision:
          event.background &&
          !event.childReaped &&
          !["pending", "launching", "running", "waiting"].includes(event.status) &&
          !event.goalAssigned &&
          !event.hasVerification &&
          !event.cleanupWorktreeRequested &&
          !event.cleanupWorktreesOnReap &&
          !event.unfinishedWorktree,
      };
    case "prepareReapAdmission":
      return {
        accepted: true,
        decision: event.children.every(
          (child) =>
            !["pending", "launching", "running"].includes(child.status) &&
            !(child.status === "waiting" && !child.finishedWaiter),
        ),
      };
    case "markExited":
      if (state.kind !== "child") return { accepted: false, reason: "wrongState" };
      if (event.processProof !== true) return { accepted: false, reason: "evidenceUnavailable" };
      return { accepted: true, state: { ...state, exited: true } };
    case "markReaped":
      if (state.kind !== "child") return { accepted: false, reason: "wrongState" };
      if (!event.cleanupComplete) return { accepted: false, reason: "incompleteCleanup" };
      return { accepted: true, state: { ...state, reaped: true } };
    case "finishGroupReap":
      if (state.kind !== "group") return { accepted: false, reason: "wrongState" };
      return {
        accepted: true,
        state: {
          kind: "group",
          reaping: false,
          allChildrenReaped: event.childrenReaped.every(Boolean),
        },
      };
    case "reapFlightOwner":
      if (state.kind !== "group") return { accepted: false, reason: "wrongState" };
      return { accepted: true, decision: !event.closed && event.ownerMatches };
    case "coordinatorWorktree":
      return {
        accepted: true,
        decision: !event.gitCheckout
          ? "skip"
          : event.retainedWorktree && !event.borrowedWorktree
            ? "reuse"
            : "create",
      };
    case "coordinatorResume":
      return {
        accepted: true,
        decision: event.priorProcessDead
          ? "relaunch"
          : !event.gitCheckout || event.ownedIntegrationWorktree
            ? "reuse"
            : "stop-and-relaunch",
      };
  }
}
