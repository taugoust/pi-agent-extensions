import { step as nativeReapPolicyStep } from "./native-reap-policy-machine.ts";

/** Pure policy decisions for headless foreground control and cleanup. */
export type State = { cancelled: boolean; preserveComplete: boolean };

export function canReuseStopControlRequest(
  existing:
    | { sourceDigest: string; workerEpoch: string; attempt: number; settled?: boolean }
    | undefined,
  sourceDigest: string,
  workerEpoch: string,
  attempt: number,
  stableRequestId = false,
): boolean {
  return (
    existing?.sourceDigest === sourceDigest &&
    existing.workerEpoch === workerEpoch &&
    existing.attempt === attempt &&
    (stableRequestId || existing.settled !== true)
  );
}
export function resolveStopControlRequest(input: {
  existing?: {
    sourceDigest: string;
    requestId: string;
    workerEpoch: string;
    attempt: number;
    settled?: boolean;
  };
  childId: string;
  workerEpoch: string;
  attempt: number;
  userRequestDigest?: string;
  freshRequestDigest: string;
}): { sourceDigest: string; requestId: string; reused: boolean } {
  const stableRequestId = input.userRequestDigest !== undefined;
  const sameWorker =
    input.existing?.workerEpoch === input.workerEpoch && input.existing.attempt === input.attempt;
  const pendingStop = sameWorker && input.existing!.settled !== true;
  const sourceDigest =
    input.userRequestDigest ??
    (pendingStop ? input.existing!.sourceDigest : input.freshRequestDigest);
  const reused = canReuseStopControlRequest(
    input.existing,
    sourceDigest,
    input.workerEpoch,
    input.attempt,
    stableRequestId,
  );
  return {
    sourceDigest,
    requestId: reused
      ? input.existing!.requestId
      : `${stableRequestId ? "user-stop" : "cancel"}:${
          stableRequestId ? sourceDigest : `${input.childId}:${sourceDigest}`
        }`,
    reused,
  };
}

export type Event =
  | {
      type: "execute";
      closed: boolean;
      reapReserved: boolean;
      ownerMatches: boolean;
      epochMatches: boolean;
    }
  | { type: "operation"; ownerMatches: boolean; reapReserved: boolean }
  | { type: "group-lookup"; requested: boolean; found: boolean; ownerMatches: boolean }
  | {
      type: "child-lookup";
      requested: boolean;
      found: boolean;
      groupExists: boolean;
      ownerMatches: boolean;
      belongsToGroup: boolean;
      jobMatches: boolean;
    }
  | {
      type: "task-lookup";
      requested: boolean;
      found: boolean;
      groupExists: boolean;
      ownerMatches: boolean;
      belongsToGroup: boolean;
      jobMatches: boolean;
      childMatches: boolean;
    }
  | {
      type: "index-lookup";
      requested: boolean;
      valid: boolean;
      groupExists: boolean;
      slotExists: boolean;
      childMatches: boolean;
    }
  | { type: "group-operation"; accepted: boolean }
  | { type: "operation-capability"; operation: string }
  | { type: "cancel-group" }
  | { type: "result-admission"; childReaped: boolean }
  | {
      type: "result-status";
      unavailable: boolean;
      retained: boolean;
      active: boolean;
      hasReport: boolean;
      hasRetainedReport: boolean;
    }
  | { type: "result-fallback"; aborted: boolean; hasRetainedReport: boolean }
  | { type: "result-availability"; unavailable: boolean; hasReport: boolean }
  | { type: "wait-duration"; valid: boolean }
  | { type: "wait-control"; aborted: boolean; hasActive: boolean; timedOut: boolean }
  | {
      type: "input-control";
      operation: "prompt" | "respond";
      started: boolean;
      ownerMatches: boolean;
    }
  | {
      type: "stop";
      workerAlive: boolean | undefined;
      started: boolean;
      initialPromptDispatching: boolean;
    }
  | {
      type: "resume";
      taskId: string;
      childId: string;
      latestChildId: string;
      siblings: Array<{ taskId: string; childId: string; status: string }>;
    }
  | { type: "resume-entry"; started: boolean; launchNoEffect: boolean; hasManifest: boolean }
  | { type: "resume-source"; launch: "no-effect" | "started" | "undecided"; hasManifest: boolean }
  | {
      type: "resume-compaction";
      operation: "prompt" | "resume";
      required: boolean;
      compact: boolean | undefined;
    }
  | { type: "dead-resume-endpoint"; endpointStillLive: boolean }
  | { type: "worker-command"; operation: "prompt" | "respond" | "prepare-reap"; ok: boolean }
  | { type: "verification-response"; ok: boolean; hasStructuredStatus: boolean }
  | {
      type: "resume-runtime";
      runtime: "alive" | "dead" | "unknown";
      operation: "prompt" | "resume";
      ownerMatches: boolean;
    }
  | { type: "resume-attempt"; attempt: number }
  | { type: "prompt-accepted" }
  | { type: "seal-runtime"; runtime: "alive" | "dead" | "unknown" }
  | { type: "runtime-exited"; runtime: "alive" | "dead" | "unknown" }
  | {
      type: "cleanup-proof-metadata";
      sealed: boolean;
      reservation: boolean;
      cleanupWorkerEpoch?: string;
      workerEpoch: string;
      artifactValid: boolean;
    }
  | {
      type: "cleanup-proof-receipt";
      reportWorkerEpoch?: string;
      workerEpoch: string;
      retainedAt?: string;
      reportDefined: boolean;
    }
  | { type: "verification-bypass"; force: boolean; gatesConfigured: boolean }
  | { type: "reap-result"; stopRequested: boolean }
  | {
      type: "dead-cleanup";
      force: boolean;
      sealed: boolean;
      hasReservation: boolean;
      hasJobCleanup: boolean;
    }
  | {
      type: "reconcile-worktrees";
      configured: boolean;
      requested: boolean;
      hasOwnWorktree: boolean;
      borrowedWorktree: boolean;
      superseded: boolean;
    }
  | { type: "worktree-idle"; status: string }
  | { type: "verification-selection"; explicitlyRequested: boolean; configured: boolean }
  | { type: "verification-target"; hasManifest: boolean; reaped: boolean }
  | { type: "verification-summary"; statuses: string[]; timedOut: boolean }
  | {
      type: "missing-manifest-reap";
      requireCancelled: boolean;
      directoryAbsent: boolean | undefined;
      status: string;
      started: boolean;
      workerAlive?: boolean;
      launching: boolean;
      initialPromptDispatching: boolean;
      launcherPidPresent: boolean;
      launcherTokenPresent: boolean;
    }
  | { type: "reap-already-complete"; reaped: boolean }
  | { type: "reap-group"; statuses: string[] }
  | { type: "reap-inventory"; hasErrors: boolean }
  | { type: "preserve-complete" }
  | { type: "cleanup-after-preserve" };
export type Decision =
  | "allow"
  | "stale-session"
  | "reserved"
  | "not-owner"
  | "worker-starting"
  | "previous-owner"
  | "not-latest"
  | "resume-in-progress"
  | "attempt-active"
  | "closed-worker"
  | "unknown-runtime"
  | "active-work"
  | "reap-reserved"
  | "seal-required"
  | "resume-attempt"
  | "seal-live-runtime"
  | "verify-dead-cleanup"
  | "reconcile-worktrees"
  | "reconcile-borrowed-worktree"
  | "worktree-idle"
  | "worktree-active"
  | "skip-worktree-cleanup"
  | "verify-target"
  | "inspect-verification-target"
  | "skip-verification"
  | "reap-unlaunched"
  | "manifest-required"
  | "stop-not-ready"
  | "stop-dispatching"
  | "stop-pending"
  | "stop-group"
  | "resume-undecided"
  | "resume-no-manifest"
  | "resume-from-retained-session"
  | "resume-from-worker-session"
  | "compaction-required"
  | "live-endpoint"
  | "runtime-not-dead"
  | "cleanup-proof-invalid"
  | "cleanup-receipt-invalid"
  | "record-verification-bypass"
  | "skip-verification-bypass"
  | "reaped-cancelled"
  | "reaped"
  | "verification-summary"
  | "skip-completed-reap"
  | "worker-command-rejected"
  | "verification-invalid"
  | "foreign-group"
  | "foreign-child"
  | "missing-child-target"
  | "child-not-in-group"
  | "child-job-mismatch"
  | "foreign-task"
  | "missing-task-target"
  | "task-not-in-group"
  | "task-job-mismatch"
  | "task-child-mismatch"
  | "invalid-child-index"
  | "missing-group-index"
  | "unknown-child-index"
  | "index-child-mismatch"
  | "group-operation-unsupported"
  | "cancel-group"
  | "invalid-wait-duration"
  | "wait-cancelled"
  | "wait-complete"
  | "wait-again"
  | "prompt-accepted"
  | "inventory-unverifiable"
  | "preserve-required"
  | "probe-directory"
  | "promotion-unsupported"
  | "jobs-unavailable"
  | "query-worker"
  | "retained-result"
  | "result-pending"
  | "read-result"
  | "result-unavailable"
  | "result-interrupted";
export type Result = {
  state: State;
  decision: Decision;
  attempt?: number;
  pending?: boolean;
  failed?: boolean;
  timedOut?: boolean;
  childStatus?: "running";
};
export const initial = (cancelled = false): State => ({ cancelled, preserveComplete: false });
export function worktreePolicy(event: Extract<Event, { type: "reconcile-worktrees" }>) {
  return nativeReapPolicyStep({
    type: "worktreePolicy",
    superseded: event.superseded,
    hasOwnWorktree: event.hasOwnWorktree,
    borrowedWorktree: event.borrowedWorktree,
    cleanupRequested: event.requested,
    cleanupConfigured: event.configured,
  }).decision;
}
export function step(state: State, event: Event): Result {
  const result = (
    decision: Decision,
    next = state,
    attempt?: number,
    summary?: Pick<Result, "pending" | "failed" | "timedOut">,
  ): Result => ({
    state: next,
    decision,
    ...(attempt === undefined ? {} : { attempt }),
    ...summary,
  });
  switch (event.type) {
    case "execute":
      return result(
        event.closed || event.reapReserved || !event.ownerMatches || !event.epochMatches
          ? "stale-session"
          : "allow",
      );
    case "operation":
      return result(event.reapReserved ? "reserved" : event.ownerMatches ? "allow" : "not-owner");
    case "group-lookup":
      return result(
        !event.requested || !event.found || event.ownerMatches ? "allow" : "foreign-group",
      );
    case "child-lookup":
      if (!event.requested) return result("allow");
      if (!event.found) return result(event.groupExists ? "missing-child-target" : "allow");
      if (!event.ownerMatches) return result("foreign-child");
      if (event.groupExists && !event.belongsToGroup) return result("child-not-in-group");
      if (!event.jobMatches) return result("child-job-mismatch");
      return result("allow");
    case "task-lookup":
      if (!event.requested) return result("allow");
      if (!event.found) return result(event.groupExists ? "missing-task-target" : "allow");
      if (!event.ownerMatches) return result("foreign-task");
      if (event.groupExists && !event.belongsToGroup) return result("task-not-in-group");
      if (!event.jobMatches) return result("task-job-mismatch");
      if (!event.childMatches) return result("task-child-mismatch");
      return result("allow");
    case "index-lookup":
      if (!event.requested) return result("allow");
      if (!event.valid) return result("invalid-child-index");
      if (!event.groupExists) return result("missing-group-index");
      if (!event.slotExists) return result("unknown-child-index");
      if (!event.childMatches) return result("index-child-mismatch");
      return result("allow");
    case "group-operation":
      return result(event.accepted ? "allow" : "group-operation-unsupported");
    case "operation-capability":
      return result(
        event.operation === "promote"
          ? "promotion-unsupported"
          : event.operation === "jobs"
            ? "jobs-unavailable"
            : "allow",
      );
    case "cancel-group":
      return result("cancel-group");
    case "result-admission":
      return result(event.childReaped ? "retained-result" : "query-worker");
    case "result-status":
      if (event.unavailable || event.retained)
        return result(event.hasRetainedReport ? "retained-result" : "result-unavailable");
      if (event.active || !event.hasReport) return result("result-pending");
      return result("read-result");
    case "result-fallback":
      if (event.aborted) return result("result-interrupted");
      return result(event.hasRetainedReport ? "retained-result" : "result-unavailable");
    case "result-availability":
      return result(event.unavailable && !event.hasReport ? "result-unavailable" : "allow");
    case "wait-duration":
      return result(event.valid ? "allow" : "invalid-wait-duration");
    case "wait-control":
      if (event.aborted) return result("wait-cancelled");
      return result(!event.hasActive || event.timedOut ? "wait-complete" : "wait-again");
    case "input-control":
      return result(
        !event.ownerMatches ? "previous-owner" : event.started ? "allow" : "worker-starting",
      );
    case "stop":
      if (event.workerAlive !== true) return result("stop-not-ready");
      if (!event.started && event.initialPromptDispatching) return result("stop-dispatching");
      return result(event.started ? "stop-group" : "stop-pending");
    case "resume":
      if (event.latestChildId !== event.childId) return result("not-latest");
      if (
        event.siblings.some(
          (sibling) =>
            sibling.taskId === event.taskId &&
            sibling.childId !== event.childId &&
            ["pending", "running", "waiting-input", "waiting-permission"].includes(sibling.status),
        )
      )
        return result("attempt-active");
      return result("allow");
    case "resume-entry":
      if (!event.started && !event.launchNoEffect) return result("resume-undecided");
      if (event.launchNoEffect) return result("resume-from-retained-session");
      return result(event.hasManifest ? "allow" : "resume-no-manifest");
    case "resume-source":
      if (event.launch === "no-effect") return result("resume-from-retained-session");
      if (event.launch === "started" && event.hasManifest)
        return result("resume-from-worker-session");
      return result("resume-undecided");
    case "resume-compaction":
      return result(
        event.operation === "resume" && event.required && event.compact === false
          ? "compaction-required"
          : "allow",
      );
    case "dead-resume-endpoint":
      return result(event.endpointStillLive ? "live-endpoint" : "resume-attempt");
    case "worker-command":
      return result(event.ok ? "allow" : "worker-command-rejected");
    case "verification-response":
      return result(
        !event.ok
          ? "worker-command-rejected"
          : !event.hasStructuredStatus
            ? "verification-invalid"
            : "allow",
      );
    case "resume-runtime":
      if (!event.ownerMatches && event.runtime !== "dead") return result("previous-owner");
      if (event.runtime === "unknown") return result("unknown-runtime");
      if (event.runtime === "dead")
        return result(event.operation === "resume" ? "resume-attempt" : "closed-worker");
      return result("allow");
    case "resume-attempt":
      return {
        state,
        decision: "resume-attempt",
        attempt: event.attempt + 1,
      };
    case "prompt-accepted":
      return {
        ...result("prompt-accepted", { ...state, cancelled: false }),
        childStatus: "running",
      };
    case "seal-runtime":
      if (event.runtime === "unknown") return result("unknown-runtime");
      return result(event.runtime === "alive" ? "seal-live-runtime" : "verify-dead-cleanup");
    case "runtime-exited":
      return result(event.runtime === "dead" ? "allow" : "runtime-not-dead");
    case "cleanup-proof-metadata":
      return result(
        event.sealed &&
          event.reservation &&
          event.cleanupWorkerEpoch === event.workerEpoch &&
          event.artifactValid
          ? "allow"
          : "cleanup-proof-invalid",
      );
    case "cleanup-proof-receipt":
      return result(
        event.reportWorkerEpoch === event.workerEpoch &&
          typeof event.retainedAt === "string" &&
          event.reportDefined
          ? "allow"
          : "cleanup-receipt-invalid",
      );
    case "verification-bypass":
      return result(
        event.force && event.gatesConfigured
          ? "record-verification-bypass"
          : "skip-verification-bypass",
      );
    case "reap-result":
      return result(event.stopRequested ? "reaped-cancelled" : "reaped");
    case "dead-cleanup":
      return result(
        !event.force && (event.sealed || event.hasReservation || event.hasJobCleanup)
          ? "seal-required"
          : "allow",
      );
    case "reconcile-worktrees": {
      const policy = worktreePolicy(event);
      return result(
        !policy.cleanup
          ? "skip-worktree-cleanup"
          : !policy.mergedRootPolicy && event.requested
            ? "reconcile-borrowed-worktree"
            : "reconcile-worktrees",
      );
    }
    case "worktree-idle":
      return result(
        ["pending", "running", "waiting-input", "waiting-permission"].includes(event.status)
          ? "worktree-active"
          : "worktree-idle",
      );
    case "verification-selection":
      return result(
        event.explicitlyRequested || event.configured
          ? "inspect-verification-target"
          : "skip-verification",
      );
    case "verification-target":
      return result(!event.hasManifest || event.reaped ? "closed-worker" : "verify-target");
    case "verification-summary": {
      const timedOut = event.timedOut;
      const pending = event.statuses.some((status) => status === "checking");
      const failed = event.statuses.some((status) => !["passed", "checking"].includes(status));
      return result("verification-summary", state, undefined, { pending, failed, timedOut });
    }
    case "missing-manifest-reap": {
      const candidate =
        (!event.requireCancelled || event.status === "cancelled") &&
        !event.started &&
        !event.workerAlive &&
        !event.launching &&
        !event.initialPromptDispatching &&
        !event.launcherPidPresent &&
        (!event.requireCancelled || !event.launcherTokenPresent);
      if (!candidate) return result("manifest-required");
      if (event.directoryAbsent === undefined) return result("probe-directory");
      return result(event.directoryAbsent ? "reap-unlaunched" : "manifest-required");
    }
    case "reap-already-complete":
      return result(event.reaped ? "skip-completed-reap" : "allow");
    case "reap-group":
      return result(
        event.statuses.some((status) =>
          ["pending", "running", "waiting-input", "waiting-permission"].includes(status),
        )
          ? "active-work"
          : "allow",
      );
    case "reap-inventory":
      return result(event.hasErrors ? "inventory-unverifiable" : "allow");
    case "preserve-complete":
      return result("allow", { ...state, preserveComplete: true });
    case "cleanup-after-preserve":
      return result(state.preserveComplete ? "allow" : "preserve-required");
  }
}
