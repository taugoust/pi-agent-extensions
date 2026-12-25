import assert from "node:assert/strict";
import { test } from "node:test";
import { probeProductConformance } from "./product-conformance.mjs";

// Expected current main classes, not desired reference behavior. A product fix MUST fail these
// assertions until the finite main envelope and its expected counterexamples are updated together.
const facts = await probeProductConformance();

test("a settled worker retains its watch until explicit cleanup", () => {
  assert.equal(facts.watchInfrastructureHiddenFromJobsList, true);
  assert.equal(facts.hungWatchUnwatchOnlyRequestsStop, true);
  assert.equal(facts.hungWatchIdleWorkerKeepsInfrastructure, true);
  assert.equal(facts.hungWatchNormalAndForceReapBlocked, true);
});

test("authenticated known-ID cancellation kills the runner but leaves watch reap blocked", () => {
  assert.equal(facts.hungWatchKnownRunnerCancelKillsButWatchRuns, true);
  assert.equal(facts.hungWatchKilledRunnerStillBlocksReap, true);
  assert.equal(facts.hungWatchKnownRunnerReapStillBlocksWatch, true);
  assert.equal(facts.hungWatchTrace[4].accepted, true);
  assert.equal(facts.hungWatchTrace[4].runnerAlive, false);
  assert.equal(facts.hungWatchTrace[4].watchStatus, "running");
  assert.equal(facts.hungWatchTrace[5].accepted, false);
});

test("responsive daemon completion is a separate environment control that permits reap", () => {
  assert.equal(facts.responsiveWatchScanCompletesStop, true);
  assert.equal(facts.responsiveWatchReapSucceeds, true);
});

test("actual Goal exit settles its watch without consuming unread output", () => {
  assert.equal(facts.hungWatchGoalExitSettlesWatch, true);
  assert.equal(facts.hungWatchOwnerSettlementPreservesUnread, true);
  assert.equal(facts.hungWatchOwnerSettlementHasCancellationEvidence, true);
  const shutdown = facts.hungWatchTrace.find((step) => step.shutdownCalls !== undefined);
  assert.equal(shutdown.shutdownCalls, 1);
  assert.equal(shutdown.ownerCancelResult.status, "cancelled");
  assert.equal(shutdown.runnerRecordExists, false);
  assert.equal(shutdown.watchBeforeGoalExit.offset, shutdown.watchAfterGoalExit.offset);
  assert.ok(shutdown.watchAfterGoalExit.sequence > shutdown.watchBeforeGoalExit.sequence);
  assert.equal(shutdown.watchAfterGoalExit.status, "stopped");
  assert.ok(
    shutdown.watchAfterGoalExit.events.some(
      (event) => event.kind === "stopped" && event.reason === "session-shutdown",
    ),
  );
  assert.equal(shutdown.unreadBytesPreserved, true);
  assert.equal(shutdown.stopMarkerRemains, false);
});

test("real supervisor recovery replaces the killed runner and responsive scan permits reap", () => {
  assert.equal(facts.watchSupervisorRecoverStartsReplacement, true);
  assert.equal(facts.watchPostKillSupervisorContinuationPermitsReap, true);
  const recovery = facts.hungWatchTrace.find((step) => step.replacementRunner !== undefined);
  assert.notEqual(recovery.replacementRunner, recovery.previousRunner);
  assert.equal(recovery.replacementIdChanged, true);
  assert.equal(recovery.ownershipVerified, true);
  assert.equal(recovery.launches, 1);
  assert.equal(recovery.watchStatus, "running");
});

test("actual dead-worker force reap succeeds after owner watch settlement", () => {
  assert.equal(facts.hungWatchDeadForceReapSucceedsWithStoppedWatch, true);
  const dead = facts.hungWatchTrace.find((step) => step.tombstonePublished !== undefined);
  assert.equal(dead.accepted, true);
  assert.equal(dead.watchStatus, "stopped");
  assert.equal(dead.tombstonePublished, true);
  assert.equal(dead.deadJobCleanup, true);
});

test("cleared Goal metadata and native assigned-task controls both reject Resume", () => {
  assert.equal(facts.hungWatchClearedGoalCannotResume, true);
  assert.equal(facts.hungWatchNativeGoalResumeRejected, true);
  const terminal = facts.hungWatchTrace.find((step) => step.resumeDispatches !== undefined);
  assert.equal(terminal.goalStatus, "cleared");
  assert.equal(terminal.resumeDispatches, 0);
});

test("a prompt after cancellation allocates a new attempt with the saved session", () => {
  assert.equal(facts.ordinaryPromptAfterCancelStartsNewAttempt, true);
  const ordinary = facts.hungWatchTrace.find((step) => step.successorAllocated !== undefined);
  assert.equal(ordinary.previousAttempt, 1);
  assert.equal(ordinary.nextAttempt, 2);
  assert.equal(ordinary.childIdentityChanged, true);
  assert.equal(ordinary.sessionFilePreserved, true);
  assert.equal(ordinary.inheritedOwnerVerified, true);
  assert.equal(ordinary.workerLaunches, 0);
});

test("watch trace normalizes verified identities to stable runner roles", () => {
  const recovery = facts.hungWatchTrace.find((step) => step.replacementRunner !== undefined);
  assert.equal(recovery.previousRunner, "original-runner");
  assert.equal(recovery.replacementRunner, "replacement-runner");
  const effects = facts.hungWatchTrace.find((step) => step.processEffects)?.processEffects ?? [];
  assert.ok(effects.length > 0);
  const roles = new Set([
    "original-runner",
    "replacement-runner",
    "cancel-exit-runner",
    "goal-exit-runner",
  ]);
  assert.ok(effects.every((effect) => roles.has(effect.id)));
  assert.deepEqual(
    effects.map((effect) => effect.id),
    effects.map((effect) => effect.id).toSorted(),
  );
});

test("root cancels unallocated Pending descendants after owner stop, reaps after exit", () => {
  assert.equal(facts.pendingDescendantPausedOwnerVerified, true);
  assert.equal(facts.pendingDescendantRootControlsBlocked, false);
  assert.equal(facts.pendingDescendantRootControlsBlockedAfterOwnerExit, false);
  assert.equal(facts.pendingDescendantOwnCancelReapAllowed, true);
  assert.equal(facts.pendingDescendantNoWorkerAllocated, true);
  assert.equal(facts.pendingDescendantRootReapWaitsForOwnerExit, true);
  assert.equal(facts.pendingDescendantTrace.length, 7);
  assert.deepEqual(
    facts.pendingDescendantTrace.slice(0, 2).map((step) => step.accepted),
    [true, false],
  );
  assert.equal(facts.pendingDescendantTrace[2].accepted, true);
  assert.equal(facts.pendingDescendantTrace[2].ownerProcessAlive, false);
  assert.deepEqual(
    facts.pendingDescendantTrace.slice(3, 5).map((step) => step.accepted),
    [true, true],
  );
  assert.equal(facts.pendingDescendantTrace[5].borrower, "cancelled");
  assert.equal(facts.pendingDescendantTrace[6].borrowerReaped, true);
});

test("undecided initial receipt fences Resume while queued evidence holds it", () => {
  assert.equal(facts.receiptResumeFenced, true);
  assert.equal(facts.queuedResumeHeld, true);
});

test("old batch mismatch precedes absent-root inspection but force can audit it", () => {
  assert.equal(facts.staleBatchAbsentRootBlocked, false);
  assert.equal(facts.staleBatchForceEscapes, true);
});

test("reportless sequence-only waiting wake preserves the notice identity", () => {
  assert.equal(facts.terminalNoticeChangesOnInternalWake, false);
  assert.equal(facts.terminalNoticeRenotifiesOnInternalWake, false);
  assert.equal(facts.terminalNoticeSameRunSuppressed, true);
});

test("fixed report suppresses sequence and report-path changes", () => {
  assert.equal(facts.terminalNoticeFixedReportSequenceSuppressed, true);
  assert.equal(facts.terminalNoticeChangedReportRenotifies, false);
});

test("semantic waiting content changes produce another terminal notice", () => {
  assert.equal(facts.terminalNoticeChangedContentRenotifies, true);
});

test("actual terminal eligibility suppresses an active Goal but permits its paused control", () => {
  assert.equal(facts.terminalNoticeActiveGoalSuppressed, true);
});

test("timed-out direct-owner cancel proves the exact process stopped before reap", () => {
  assert.equal(facts.unresponsiveTimedOutCancelPublishesVerifiedStop, true);
  assert.equal(facts.unresponsiveForceReapAfterVerifiedStopSucceeds, true);
  assert.equal(facts.unresponsiveStopUsesOneCancelRpc, true);
});

test("public cancel exits the worker and later guarded reap removes its dead pane", () => {
  assert.equal(facts.responsiveCancelStopsRun, true);
  assert.equal(facts.cancelStopsWorkerProcess, true);
  assert.equal(facts.guardedReapAfterCancelRemovesPane, true);
});

test("public cancel settles owned watches and closes child-local jobs authority", () => {
  assert.equal(facts.workerCancelStopsAndSettlesWatch, true);
  assert.equal(facts.workerCancelRejectsLocalJobsRpc, true);
  const cancelled = facts.hungWatchTrace.find((step) => step.workerExited !== undefined);
  assert.equal(cancelled.workerAlive, false);
  assert.equal(cancelled.workerExited, true);
  assert.equal(cancelled.runnerRecordExists, false);
  assert.equal(cancelled.watchStatus, "stopped");
  assert.equal(cancelled.watchOffsetBefore, cancelled.watchOffsetAfter);
  assert.equal(cancelled.unreadBytesPreserved, true);
});

test("same-runtime unallocated Start cannot Clear or ask the absence verifier", () => {
  assert.equal(facts.sameRuntimeUnallocatedStartClearBlocked, true);
  assert.equal(facts.sameRuntimeUnallocatedStartAbsenceCheckSkipped, true);
});

test("force reap reports and preserves dirty unmerged work while releasing its owner", () => {
  assert.equal(facts.ordinaryDirtyRefused, true);
  assert.equal(facts.forceReapPreservesFiles, true);
  assert.equal(facts.forceReapReportsRemaining, true);
  assert.equal(facts.forceReapReleasesOwnership, true);
});
