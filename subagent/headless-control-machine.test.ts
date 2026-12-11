import assert from "node:assert/strict";
import { test } from "node:test";
import {
  initial,
  step,
  worktreePolicy,
  type Event,
  type State,
} from "./headless-control-machine.ts";

function decision(state: State, event: Event) {
  const before = structuredClone(state);
  const input = structuredClone(event);
  const result = step(state, event);
  assert.deepEqual(state, before);
  assert.deepEqual(event, input);
  return result;
}

test("execute and operation admissions reject stale authority and cleanup reservation", () => {
  const state = initial();
  const execute = {
    type: "execute",
    closed: false,
    reapReserved: false,
    ownerMatches: true,
    epochMatches: true,
  } as const;
  assert.equal(decision(state, execute).decision, "allow");
  for (const change of [
    { closed: true },
    { reapReserved: true },
    { ownerMatches: false },
    { epochMatches: false },
  ])
    assert.equal(decision(state, { ...execute, ...change }).decision, "stale-session");
  assert.equal(
    decision(state, { type: "operation", ownerMatches: true, reapReserved: true }).decision,
    "reserved",
  );
  assert.equal(
    decision(state, { type: "operation", ownerMatches: false, reapReserved: false }).decision,
    "not-owner",
  );
  assert.equal(
    decision(state, { type: "operation", ownerMatches: true, reapReserved: false }).decision,
    "allow",
  );
});

test("operation target lookup preserves exact owner, group, task, and index checks", () => {
  const state = initial();
  assert.equal(
    decision(state, { type: "group-lookup", requested: true, found: true, ownerMatches: false })
      .decision,
    "foreign-group",
  );
  assert.equal(
    decision(state, { type: "group-lookup", requested: true, found: false, ownerMatches: true })
      .decision,
    "allow",
  );
  const child = {
    type: "child-lookup",
    requested: true,
    found: true,
    groupExists: true,
    ownerMatches: true,
    belongsToGroup: true,
    jobMatches: true,
  } as const;
  assert.equal(decision(state, child).decision, "allow");
  assert.equal(decision(state, { ...child, found: false }).decision, "missing-child-target");
  assert.equal(decision(state, { ...child, groupExists: false, found: false }).decision, "allow");
  assert.equal(decision(state, { ...child, ownerMatches: false }).decision, "foreign-child");
  assert.equal(decision(state, { ...child, belongsToGroup: false }).decision, "child-not-in-group");
  assert.equal(decision(state, { ...child, jobMatches: false }).decision, "child-job-mismatch");
  const task = {
    type: "task-lookup",
    requested: true,
    found: true,
    groupExists: true,
    ownerMatches: true,
    belongsToGroup: true,
    jobMatches: true,
    childMatches: true,
  } as const;
  assert.equal(decision(state, task).decision, "allow");
  assert.equal(decision(state, { ...task, found: false }).decision, "missing-task-target");
  assert.equal(decision(state, { ...task, groupExists: false, found: false }).decision, "allow");
  assert.equal(decision(state, { ...task, ownerMatches: false }).decision, "foreign-task");
  assert.equal(decision(state, { ...task, belongsToGroup: false }).decision, "task-not-in-group");
  assert.equal(decision(state, { ...task, jobMatches: false }).decision, "task-job-mismatch");
  assert.equal(decision(state, { ...task, childMatches: false }).decision, "task-child-mismatch");
  const index = {
    type: "index-lookup",
    requested: true,
    valid: true,
    groupExists: true,
    slotExists: true,
    childMatches: true,
  } as const;
  assert.equal(decision(state, index).decision, "allow");
  assert.equal(decision(state, { ...index, valid: false }).decision, "invalid-child-index");
  assert.equal(decision(state, { ...index, groupExists: false }).decision, "missing-group-index");
  assert.equal(decision(state, { ...index, slotExists: false }).decision, "unknown-child-index");
  assert.equal(decision(state, { ...index, childMatches: false }).decision, "index-child-mismatch");
  assert.equal(
    decision(state, { type: "group-operation", accepted: false }).decision,
    "group-operation-unsupported",
  );
  assert.equal(decision(state, { type: "group-operation", accepted: true }).decision, "allow");
});

test("prompt and stop decisions preserve owner, startup, and dispatch guards", () => {
  for (const operation of ["prompt", "respond"] as const) {
    assert.equal(
      decision(initial(), { type: "input-control", operation, started: true, ownerMatches: false })
        .decision,
      "previous-owner",
    );
    assert.equal(
      decision(initial(), { type: "input-control", operation, started: false, ownerMatches: true })
        .decision,
      "worker-starting",
    );
    assert.equal(
      decision(initial(), { type: "input-control", operation, started: true, ownerMatches: true })
        .decision,
      "allow",
    );
  }
  const stop = {
    type: "stop",
    workerAlive: true,
    started: false,
    initialPromptDispatching: false,
  } as const;
  assert.equal(decision(initial(), { ...stop, workerAlive: undefined }).decision, "stop-not-ready");
  assert.equal(decision(initial(), { ...stop, workerAlive: false }).decision, "stop-not-ready");
  assert.equal(
    decision(initial(), { ...stop, initialPromptDispatching: true }).decision,
    "stop-dispatching",
  );
  assert.equal(decision(initial(), stop).decision, "stop-pending");
  assert.equal(
    decision(initial(), { ...stop, started: true, initialPromptDispatching: true }).decision,
    "stop-group",
  );
  assert.equal(decision(initial(), { type: "cancel-group" }).decision, "cancel-group");
  const accepted = decision(initial(true), { type: "prompt-accepted" });
  assert.equal(accepted.decision, "prompt-accepted");
  assert.equal(accepted.state.cancelled, false);
  assert.equal(accepted.childStatus, "running");
});

test("resume admission, launch source, runtime, compaction, and endpoint decisions", () => {
  const resume = {
    type: "resume",
    taskId: "task-a",
    childId: "child-a",
    latestChildId: "child-a",
    siblings: [{ taskId: "task-a", childId: "child-a", status: "completed" }],
  } as const;
  assert.equal(decision(initial(), resume).decision, "allow");
  assert.equal(
    decision(initial(), { ...resume, latestChildId: "child-new" }).decision,
    "not-latest",
  );
  assert.equal(
    decision(initial(), {
      ...resume,
      siblings: [...resume.siblings, { taskId: "task-a", childId: "child-b", status: "running" }],
    }).decision,
    "attempt-active",
  );
  assert.equal(
    decision(initial(), {
      ...resume,
      siblings: [...resume.siblings, { taskId: "task-b", childId: "child-b", status: "running" }],
    }).decision,
    "allow",
  );
  assert.equal(
    decision(initial(), {
      type: "resume-entry",
      started: false,
      launchNoEffect: false,
      hasManifest: true,
    }).decision,
    "resume-undecided",
  );
  assert.equal(
    decision(initial(), {
      type: "resume-entry",
      started: false,
      launchNoEffect: true,
      hasManifest: false,
    }).decision,
    "resume-from-retained-session",
  );
  assert.equal(
    decision(initial(), {
      type: "resume-entry",
      started: true,
      launchNoEffect: false,
      hasManifest: false,
    }).decision,
    "resume-no-manifest",
  );
  assert.equal(
    decision(initial(), {
      type: "resume-entry",
      started: true,
      launchNoEffect: false,
      hasManifest: true,
    }).decision,
    "allow",
  );
  assert.equal(
    decision(initial(), { type: "resume-source", launch: "undecided", hasManifest: false })
      .decision,
    "resume-undecided",
  );
  assert.equal(
    decision(initial(), { type: "resume-source", launch: "no-effect", hasManifest: false })
      .decision,
    "resume-from-retained-session",
  );
  assert.equal(
    decision(initial(), { type: "resume-source", launch: "started", hasManifest: true }).decision,
    "resume-from-worker-session",
  );
  assert.equal(
    decision(initial(), { type: "resume-source", launch: "started", hasManifest: false }).decision,
    "resume-undecided",
  );
  for (const operation of ["prompt", "resume"] as const) {
    assert.equal(
      decision(initial(), {
        type: "resume-runtime",
        runtime: "unknown",
        operation,
        ownerMatches: true,
      }).decision,
      "unknown-runtime",
    );
    assert.equal(
      decision(initial(), {
        type: "resume-runtime",
        runtime: "alive",
        operation,
        ownerMatches: true,
      }).decision,
      "allow",
    );
    assert.equal(
      decision(initial(), {
        type: "resume-runtime",
        runtime: "dead",
        operation,
        ownerMatches: false,
      }).decision,
      operation === "resume" ? "resume-attempt" : "closed-worker",
    );
    assert.equal(
      decision(initial(), {
        type: "resume-runtime",
        runtime: "unknown",
        operation,
        ownerMatches: false,
      }).decision,
      "previous-owner",
    );
  }
  assert.equal(
    decision(initial(), {
      type: "resume-compaction",
      operation: "resume",
      required: true,
      compact: false,
    }).decision,
    "compaction-required",
  );
  assert.equal(
    decision(initial(), {
      type: "resume-compaction",
      operation: "prompt",
      required: true,
      compact: false,
    }).decision,
    "allow",
  );
  assert.equal(
    decision(initial(), {
      type: "resume-compaction",
      operation: "resume",
      required: true,
      compact: true,
    }).decision,
    "allow",
  );
  assert.equal(
    decision(initial(), { type: "dead-resume-endpoint", endpointStillLive: true }).decision,
    "live-endpoint",
  );
  assert.equal(
    decision(initial(), { type: "dead-resume-endpoint", endpointStillLive: false }).decision,
    "resume-attempt",
  );
  assert.equal(decision(initial(), { type: "resume-attempt", attempt: 9 }).attempt, 10);
});

test("verification targets, summaries, and forced bypasses are policy decisions", () => {
  assert.equal(
    decision(initial(), {
      type: "verification-selection",
      explicitlyRequested: false,
      configured: false,
    }).decision,
    "skip-verification",
  );
  assert.equal(
    decision(initial(), {
      type: "verification-selection",
      explicitlyRequested: false,
      configured: true,
    }).decision,
    "inspect-verification-target",
  );
  assert.equal(
    decision(initial(), {
      type: "verification-selection",
      explicitlyRequested: true,
      configured: false,
    }).decision,
    "inspect-verification-target",
  );
  const target = { type: "verification-target" } as const;
  assert.equal(
    decision(initial(), { ...target, hasManifest: false, reaped: false }).decision,
    "closed-worker",
  );
  assert.equal(
    decision(initial(), { ...target, hasManifest: true, reaped: true }).decision,
    "closed-worker",
  );
  assert.equal(
    decision(initial(), { ...target, hasManifest: true, reaped: false }).decision,
    "verify-target",
  );
  const summary = decision(initial(), {
    type: "verification-summary",
    statuses: ["passed", "checking"],
    timedOut: true,
  });
  assert.equal(summary.pending, true);
  assert.equal(summary.failed, false);
  assert.equal(summary.timedOut, true);
  assert.equal(
    decision(initial(), { type: "verification-summary", statuses: ["failed"], timedOut: false })
      .failed,
    true,
  );
  assert.equal(
    decision(initial(), { type: "verification-bypass", force: false, gatesConfigured: true })
      .decision,
    "skip-verification-bypass",
  );
  assert.equal(
    decision(initial(), { type: "verification-bypass", force: true, gatesConfigured: false })
      .decision,
    "skip-verification-bypass",
  );
  assert.equal(
    decision(initial(), { type: "verification-bypass", force: true, gatesConfigured: true })
      .decision,
    "record-verification-bypass",
  );
});

test("seal and cleanup decisions keep unknown distinct and validate exact worker identity", () => {
  assert.equal(
    decision(initial(), { type: "seal-runtime", runtime: "unknown" }).decision,
    "unknown-runtime",
  );
  assert.equal(
    decision(initial(), { type: "seal-runtime", runtime: "alive" }).decision,
    "seal-live-runtime",
  );
  assert.equal(
    decision(initial(), { type: "seal-runtime", runtime: "dead" }).decision,
    "verify-dead-cleanup",
  );
  assert.equal(
    decision(initial(), { type: "runtime-exited", runtime: "unknown" }).decision,
    "runtime-not-dead",
  );
  assert.equal(
    decision(initial(), { type: "runtime-exited", runtime: "alive" }).decision,
    "runtime-not-dead",
  );
  assert.equal(decision(initial(), { type: "runtime-exited", runtime: "dead" }).decision, "allow");
  const proof = {
    type: "cleanup-proof-metadata",
    sealed: true,
    reservation: true,
    cleanupWorkerEpoch: "epoch-a",
    workerEpoch: "epoch-a",
    artifactValid: true,
  } as const;
  assert.equal(decision(initial(), proof).decision, "allow");
  assert.equal(decision(initial(), { ...proof, sealed: false }).decision, "cleanup-proof-invalid");
  assert.equal(
    decision(initial(), { ...proof, reservation: false }).decision,
    "cleanup-proof-invalid",
  );
  assert.equal(
    decision(initial(), { ...proof, cleanupWorkerEpoch: undefined }).decision,
    "cleanup-proof-invalid",
  );
  assert.equal(
    decision(initial(), { ...proof, cleanupWorkerEpoch: "epoch-b" }).decision,
    "cleanup-proof-invalid",
  );
  assert.equal(
    decision(initial(), { ...proof, artifactValid: false }).decision,
    "cleanup-proof-invalid",
  );
  const receipt = {
    type: "cleanup-proof-receipt",
    reportWorkerEpoch: "epoch-a",
    workerEpoch: "epoch-a",
    retainedAt: "now",
    reportDefined: true,
  } as const;
  assert.equal(decision(initial(), receipt).decision, "allow");
  assert.equal(
    decision(initial(), { ...receipt, reportWorkerEpoch: "epoch-b" }).decision,
    "cleanup-receipt-invalid",
  );
  assert.equal(
    decision(initial(), { ...receipt, retainedAt: undefined }).decision,
    "cleanup-receipt-invalid",
  );
  assert.equal(
    decision(initial(), { ...receipt, reportDefined: false }).decision,
    "cleanup-receipt-invalid",
  );
  const cleanupRecord = {
    type: "dead-cleanup",
    force: false,
    sealed: false,
    hasReservation: false,
    hasJobCleanup: false,
  } as const;
  assert.equal(decision(initial(), { ...cleanupRecord, sealed: true }).decision, "seal-required");
  assert.equal(
    decision(initial(), { ...cleanupRecord, hasReservation: true }).decision,
    "seal-required",
  );
  assert.equal(
    decision(initial(), { ...cleanupRecord, hasJobCleanup: true }).decision,
    "seal-required",
  );
  assert.equal(decision(initial(), cleanupRecord).decision, "allow");
  assert.equal(
    decision(initial(), { ...cleanupRecord, force: true, sealed: true }).decision,
    "allow",
  );
});

test("wait and worker-command decisions distinguish cancellation and rejection", () => {
  assert.equal(
    decision(initial(), { type: "wait-duration", valid: false }).decision,
    "invalid-wait-duration",
  );
  assert.equal(decision(initial(), { type: "wait-duration", valid: true }).decision, "allow");
  assert.equal(
    decision(initial(), { type: "wait-control", aborted: true, hasActive: false, timedOut: true })
      .decision,
    "wait-cancelled",
  );
  assert.equal(
    decision(initial(), { type: "wait-control", aborted: false, hasActive: false, timedOut: false })
      .decision,
    "wait-complete",
  );
  assert.equal(
    decision(initial(), { type: "wait-control", aborted: false, hasActive: true, timedOut: true })
      .decision,
    "wait-complete",
  );
  assert.equal(
    decision(initial(), { type: "wait-control", aborted: false, hasActive: true, timedOut: false })
      .decision,
    "wait-again",
  );
  for (const operation of ["prompt", "respond", "prepare-reap"] as const) {
    assert.equal(
      decision(initial(), { type: "worker-command", operation, ok: true }).decision,
      "allow",
    );
    assert.equal(
      decision(initial(), { type: "worker-command", operation, ok: false }).decision,
      "worker-command-rejected",
    );
  }
  assert.equal(
    decision(initial(), { type: "operation-capability", operation: "promote" }).decision,
    "promotion-unsupported",
  );
  assert.equal(
    decision(initial(), { type: "operation-capability", operation: "jobs" }).decision,
    "jobs-unavailable",
  );
  assert.equal(
    decision(initial(), { type: "operation-capability", operation: "wait" }).decision,
    "allow",
  );
  assert.equal(
    decision(initial(), { type: "result-admission", childReaped: true }).decision,
    "retained-result",
  );
  assert.equal(
    decision(initial(), { type: "result-admission", childReaped: false }).decision,
    "query-worker",
  );
  assert.equal(
    decision(initial(), {
      type: "result-status",
      unavailable: true,
      retained: false,
      active: false,
      hasReport: false,
      hasRetainedReport: false,
    }).decision,
    "result-unavailable",
  );
  assert.equal(
    decision(initial(), {
      type: "result-status",
      unavailable: false,
      retained: true,
      active: false,
      hasReport: false,
      hasRetainedReport: true,
    }).decision,
    "retained-result",
  );
  assert.equal(
    decision(initial(), {
      type: "result-status",
      unavailable: false,
      retained: false,
      active: true,
      hasReport: true,
      hasRetainedReport: false,
    }).decision,
    "result-pending",
  );
  assert.equal(
    decision(initial(), {
      type: "result-status",
      unavailable: false,
      retained: false,
      active: false,
      hasReport: false,
      hasRetainedReport: false,
    }).decision,
    "result-pending",
  );
  assert.equal(
    decision(initial(), {
      type: "result-status",
      unavailable: false,
      retained: false,
      active: false,
      hasReport: true,
      hasRetainedReport: false,
    }).decision,
    "read-result",
  );
  assert.equal(
    decision(initial(), { type: "result-fallback", aborted: true, hasRetainedReport: true })
      .decision,
    "result-interrupted",
  );
  assert.equal(
    decision(initial(), { type: "result-fallback", aborted: false, hasRetainedReport: false })
      .decision,
    "result-unavailable",
  );
  assert.equal(
    decision(initial(), { type: "result-fallback", aborted: false, hasRetainedReport: true })
      .decision,
    "retained-result",
  );
  assert.equal(
    decision(initial(), { type: "result-availability", unavailable: true, hasReport: false })
      .decision,
    "result-unavailable",
  );
  assert.equal(
    decision(initial(), { type: "result-availability", unavailable: true, hasReport: true })
      .decision,
    "allow",
  );
  assert.equal(
    decision(initial(), { type: "verification-response", ok: false, hasStructuredStatus: true })
      .decision,
    "worker-command-rejected",
  );
  assert.equal(
    decision(initial(), { type: "verification-response", ok: true, hasStructuredStatus: false })
      .decision,
    "verification-invalid",
  );
  assert.equal(
    decision(initial(), { type: "verification-response", ok: true, hasStructuredStatus: true })
      .decision,
    "allow",
  );
});

test("reap decisions cover active groups, absent manifests, worktrees, and terminal state", () => {
  for (const status of ["pending", "running", "waiting-input", "waiting-permission"])
    assert.equal(
      decision(initial(), { type: "reap-group", statuses: [status] }).decision,
      "active-work",
    );
  for (const status of ["completed", "failed", "cancelled", "lost", "reaped"])
    assert.equal(decision(initial(), { type: "reap-group", statuses: [status] }).decision, "allow");
  const unlaunched = {
    type: "missing-manifest-reap",
    requireCancelled: true,
    directoryAbsent: true,
    status: "cancelled",
    started: false,
    workerAlive: false,
    launching: false,
    initialPromptDispatching: false,
    launcherPidPresent: false,
    launcherTokenPresent: false,
  } as const;
  assert.equal(decision(initial(), unlaunched).decision, "reap-unlaunched");
  assert.equal(
    decision(initial(), { ...unlaunched, directoryAbsent: undefined }).decision,
    "probe-directory",
  );
  assert.equal(
    decision(initial(), { ...unlaunched, requireCancelled: false, status: "pending" }).decision,
    "reap-unlaunched",
  );
  assert.equal(
    decision(initial(), {
      ...unlaunched,
      requireCancelled: false,
      status: "running",
      launcherTokenPresent: true,
    }).decision,
    "reap-unlaunched",
  );
  assert.equal(
    decision(initial(), { ...unlaunched, directoryAbsent: false }).decision,
    "manifest-required",
  );
  for (const change of [
    { started: true },
    { workerAlive: true },
    { launching: true },
    { initialPromptDispatching: true },
    { launcherPidPresent: true },
    { launcherTokenPresent: true },
    { status: "pending" },
  ])
    assert.equal(decision(initial(), { ...unlaunched, ...change }).decision, "manifest-required");
  const ownedRoot = {
    type: "reconcile-worktrees" as const,
    configured: false,
    requested: false,
    hasOwnWorktree: true,
    borrowedWorktree: false,
    superseded: false,
  };
  assert.equal(
    decision(initial(), { ...ownedRoot, hasOwnWorktree: false }).decision,
    "skip-worktree-cleanup",
  );
  assert.equal(
    decision(initial(), { ...ownedRoot, configured: true }).decision,
    "reconcile-worktrees",
  );
  assert.equal(decision(initial(), ownedRoot).decision, "reconcile-worktrees");
  assert.deepEqual(worktreePolicy(ownedRoot), { cleanup: true, mergedRootPolicy: true });
  assert.equal(
    decision(initial(), { ...ownedRoot, borrowedWorktree: true, configured: true }).decision,
    "reconcile-worktrees",
  );
  assert.deepEqual(worktreePolicy({ ...ownedRoot, borrowedWorktree: true, configured: true }), {
    cleanup: true,
    mergedRootPolicy: false,
  });
  assert.equal(
    decision(initial(), { ...ownedRoot, borrowedWorktree: true, requested: true }).decision,
    "reconcile-borrowed-worktree",
  );
  assert.equal(
    decision(initial(), { ...ownedRoot, superseded: true, configured: true }).decision,
    "skip-worktree-cleanup",
  );
  assert.equal(
    decision(initial(), { type: "worktree-idle", status: "running" }).decision,
    "worktree-active",
  );
  assert.equal(
    decision(initial(), { type: "worktree-idle", status: "completed" }).decision,
    "worktree-idle",
  );
  assert.equal(
    decision(initial(), { type: "reap-already-complete", reaped: true }).decision,
    "skip-completed-reap",
  );
  assert.equal(
    decision(initial(), { type: "reap-already-complete", reaped: false }).decision,
    "allow",
  );
  assert.equal(
    decision(initial(), { type: "reap-inventory", hasErrors: true }).decision,
    "inventory-unverifiable",
  );
  assert.equal(decision(initial(), { type: "reap-inventory", hasErrors: false }).decision, "allow");
  const preserved = decision(initial(), { type: "preserve-complete" });
  assert.equal(preserved.state.preserveComplete, true);
  assert.equal(
    decision(initial(), { type: "cleanup-after-preserve" }).decision,
    "preserve-required",
  );
  assert.equal(decision(preserved.state, { type: "cleanup-after-preserve" }).decision, "allow");
  assert.equal(
    decision(initial(), { type: "reap-result", stopRequested: true }).decision,
    "reaped-cancelled",
  );
  assert.equal(
    decision(initial(), { type: "reap-result", stopRequested: false }).decision,
    "reaped",
  );
});
