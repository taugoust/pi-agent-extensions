// Replay Quint retained-control scenario transitions against their real reducers and protocols.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { step as controlStep } from "../../../subagent/native-lifecycle-control-machine.ts";
import { step as lifecycleStep } from "../../../subagent/native-lifecycle-machine.ts";
import { step as publicationStep } from "../../../subagent/native-lifecycle-publication-machine.ts";
import {
  initial as initialReapPlan,
  step as reapPlanStep,
} from "../../../shared/worktree-reap-plan-machine.ts";
import {
  initialWorkerState,
  initialWorkerTurnControl,
  stepWorkerTurn,
  WORKER_RECEIPT_CAPACITY,
} from "../../../subagent/worker-turn-machine.ts";
import {
  reconcilePendingAcceptanceAmendment,
  shouldResetVerificationForAmendmentRecovery,
} from "../../../subagent/acceptance-amendment-recovery-machine.ts";
import { TuiWorkerServer } from "../../../subagent/tui-worker-server.ts";
import { TuiWorkerStore } from "../../../subagent/tui-worker-store.ts";
import { callTuiWorker } from "../../../subagent/tui-worker-client.ts";
import { resolveStopControlRequest } from "../../../subagent/headless-control-machine.ts";

export const name = "retained-control";
export const scenarios = {
  file: "retained-control-scenarios.qnt",
  state: "s",
  moveField: "lastMove",
};
export const scenarioOnly = true;
export const traces = 1;
export const sandbox = true;

function mismatch(rule, step, move, detail) {
  return { rule, step, move, detail };
}

function waitingToken(state, report, sequence) {
  return publicationStep(
    { kind: "publication" },
    {
      type: "identifyToken",
      report,
      attempt: state.attempt,
      sequence,
      waiting: state.waiting,
      waitingSummary: JSON.stringify({
        summary: state.summary,
        state: "partial",
        outcomeRevision: state.outcomeRevision,
      }),
      verificationRequired: false,
    },
  ).token;
}

function modelScopeTurn(before) {
  return {
    durable: {
      ...initialWorkerState(),
      acceptanceScope: {
        revision: before.scopeRevision,
        criteria: before.criteria.map((criterion) => `criterion-${criterion}`),
        audit: [],
      },
      lastReport: "old-report",
      lastOutcome: "old-outcome",
      reportOutcome: "old-report-outcome",
      outcomeScopeRevision: before.scopeRevision,
    },
    control: initialWorkerTurnControl(),
  };
}

function modelRootResult(state) {
  const root = {
    version: 1,
    ownerSessionId: "owner",
    taskId: "task",
    childId: `child-${state.currentRootChild}`,
    title: "root",
    repo: "/repo",
    commonDir: "/common",
    path: "/tree",
    cwd: "/tree",
    branch: "branch",
    baseCommit: "a".repeat(40),
    includedChanges: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    released: true,
    state: "ready",
    physicalIdentity: { dev: "1", ino: "2", birthtimeMs: "3", gitDir: "/git" },
    checkoutIdentity: { dev: "4", ino: "5", birthtimeMs: "6" },
  };
  let plan = initialReapPlan({
    actorSessionId: "owner",
    root: {
      ownerSessionId: "owner",
      taskId: "task",
      childId: `child-${state.requestedRootChild}`,
    },
    descendants: [],
    ownedSessionIds: ["owner"],
  });
  const inventory = reapPlanStep(plan, { type: "inventory", inventory: [root] });
  if (!inventory.ok) return inventory;
  plan = inventory.state;
  const latest = state.rootRegistryStable ? root : { ...root, path: "/replacement" };
  return reapPlanStep(plan, {
    type: "stale-root-inspection",
    record: root,
    latest,
    inspection: {
      owned: state.rootOwnerAuthenticated,
      released: true,
      retained: false,
      active: false,
      remainingFiles: false,
      identityChanged: false,
      worktreeExists: state.rootExists,
      registeredWorktree: state.rootRegistered,
    },
  });
}

function replayFence(state, operation) {
  const receipts = Object.fromEntries(
    Array.from({ length: WORKER_RECEIPT_CAPACITY }, (_, index) => [
      `model:old-${index}`,
      {
        digest: `d${index}`,
        response: {
          protocol: 1,
          requestId: `old-${index}`,
          workerEpoch: "a".repeat(32),
          ok: true,
          receipt: "applied",
          sequence: index,
        },
      },
    ]),
  );
  const admission = stepWorkerTurn(
    { durable: { ...initialWorkerState(), receipts }, control: initialWorkerTurnControl() },
    { type: "capacity", mutation: true, operation: "compact", key: "model:capacity" },
  );
  if (!admission.accepted) throw new Error("Ordinary capacity preflight did not prune receipts");
  const request = {
    protocol: 1,
    requestId: operation === "status" ? "inspect" : "old-0",
    token: "b".repeat(64),
    ownerSessionId: "owner",
    taskId: "task",
    runtimeId: "runtime",
    groupId: `subagent-job-${"c".repeat(24)}`,
    childId: `subagent-child-${"d".repeat(24)}`,
    attempt: 1,
    workerEpoch: "a".repeat(32),
    operation,
  };
  const key = operation === "status" ? "model:inspect" : "model:old-0";
  const digest = operation === "status" ? "status-digest" : "d0";
  return stepWorkerTurn(
    {
      durable:
        operation === "status"
          ? { ...admission.state.durable, receiptFence: "f".repeat(131072) }
          : admission.state.durable,
      control: initialWorkerTurnControl(),
    },
    { type: "retry", request, key, digest, lane: "dispatch" },
  );
}

async function concurrentCleanupProtocol(state) {
  const directory = await mkdtemp(join(tmpdir(), "retained-control-cleanup-"));
  const manifest = {
    protocol: 1,
    ownerSessionId: "owner",
    taskId: "task",
    runtimeId: "runtime",
    groupId: `subagent-job-${"c".repeat(24)}`,
    childId: `subagent-child-${"d".repeat(24)}`,
    attempt: 1,
    workerEpoch: "a".repeat(32),
    controlToken: "b".repeat(64),
    controlSocket: join(directory, "control.sock"),
    sessionFile: join(directory, "session.jsonl"),
    placement: {
      socketPath: "/tmp/retained-control",
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%1",
      ownershipNonce: "d".repeat(64),
    },
    presentation: "background",
  };
  const store = new TuiWorkerStore(directory);
  store.writeManifest(manifest);
  let cancellations = 0;
  const worker = new TuiWorkerServer(store, {
    isIdle: () => true,
    send() {},
    abort() {
      cancellations++;
    },
    shutdown() {},
  });
  worker.state.receipts = Object.fromEntries(
    Array.from({ length: WORKER_RECEIPT_CAPACITY }, (_, index) => [
      `model:old-${index}`,
      {
        digest: `d${index}`,
        response: {
          protocol: 1,
          requestId: `old-${index}`,
          workerEpoch: manifest.workerEpoch,
          ok: true,
          receipt: "applied",
          sequence: index,
        },
      },
    ]),
  );
  worker.state.receiptFence = "f".repeat(131072);
  store.writeState(worker.state);
  try {
    await worker.start();
    const requests = [];
    const [first, second] = await Promise.all([
      callTuiWorker(
        manifest,
        { operation: "cancel" },
        {
          requestId: "scenario-cleanup-first",
          onRequestId: (requestId) => requests.push(requestId),
        },
      ),
      callTuiWorker(
        manifest,
        { operation: "cancel" },
        {
          requestId: "scenario-cleanup-second",
          onRequestId: (requestId) => requests.push(requestId),
        },
      ),
    ]);
    return {
      accepted: first.ok && second.ok,
      generation: worker.state.cleanupSequences?.cancel ?? 0,
      requests,
      cancellations,
      expectedGeneration: state.cleanupGeneration,
    };
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
}

function offlineAmendmentDecision(state) {
  const previous = state.criteria.map((criterion) => `criterion-${criterion}`);
  const acceptance = state.proposedCriteria.map((criterion) => `criterion-${criterion}`);
  const requestId = "acceptance-amend:model";
  const pending = {
    expectedRevision: state.expectedRevision,
    revision: state.expectedRevision + 1,
    acceptance,
    reason: state.auditReason,
    workerEpoch: "a".repeat(32),
    attempt: state.attempt,
    requestId,
  };
  const audit = state.offlineAuditMatches
    ? [
        {
          revision: state.expectedRevision + 1,
          previous,
          criteria: acceptance,
          reason: state.auditReason,
          at: "2026-01-01T00:00:00.000Z",
          ownerSessionId: "owner",
          attempt: state.attempt,
          workerEpoch: "a".repeat(32),
          requestId,
        },
      ]
    : [];
  const actual = reconcilePendingAcceptanceAmendment(pending, previous, "owner", {
    identityMatches: state.offlineIdentityExact,
    scopeRevision: state.offlineScopeRevision,
    scopeCriteria: state.offlineScopeMatches
      ? state.offlineAuditMatches
        ? acceptance
        : previous
      : ["criterion-foreign"],
    audit,
    receipt: state.offlineAuditMatches
      ? "applied"
      : state.offlineReceiptNoEffect
        ? "intent"
        : "ambiguous",
    receiptDigestMatches: true,
  });
  return actual;
}

function stopDigest(value) {
  return String(value).repeat(64);
}

function stopRequestIdentity(state, before, move) {
  const existing = {
    sourceDigest: stopDigest(before.stopRequestSource),
    requestId: `cancel:child:${stopDigest(before.stopRequestSource)}`,
    workerEpoch: "a".repeat(32),
    attempt: before.stopRequestAttempt,
    settled: before.stopRequestSettled,
  };
  return resolveStopControlRequest({
    existing,
    childId: "child",
    workerEpoch: existing.workerEpoch,
    attempt: existing.attempt,
    freshRequestDigest: stopDigest(
      move === "retryUnresolvedStop" ? before.stopRequestSource + 1 : state.stopRequestSource,
    ),
  });
}

function cleanupTurn(state) {
  const receipts = Object.fromEntries(
    Array.from({ length: WORKER_RECEIPT_CAPACITY }, (_, index) => [
      `model:old-${index}`,
      {
        digest: `d${index}`,
        response: {
          protocol: 1,
          requestId: `old-${index}`,
          workerEpoch: "a".repeat(32),
          ok: true,
          receipt: "applied",
          sequence: index,
        },
      },
    ]),
  );
  const requestId = `cleanup-cancel-${state.requestedCleanupGeneration}:${"1".repeat(24)}`;
  const request = {
    protocol: 1,
    requestId,
    cleanupGeneration: state.requestedCleanupGeneration,
    token: "b".repeat(64),
    ownerSessionId: "owner",
    taskId: "task",
    runtimeId: "runtime",
    groupId: `subagent-job-${"c".repeat(24)}`,
    childId: `subagent-child-${"d".repeat(24)}`,
    attempt: 1,
    workerEpoch: "a".repeat(32),
    operation: "cancel",
  };
  const key = `model:${requestId}`;
  const digest = "cleanup-digest";
  const admitted = stepWorkerTurn(
    {
      durable: {
        ...initialWorkerState(),
        receipts,
        receiptFence: "f".repeat(131072),
        cleanupSequences: { cancel: state.cleanupGeneration },
      },
      control: initialWorkerTurnControl(),
    },
    { type: "retry", request, key, digest, lane: "dispatch" },
  );
  if (!admitted.accepted) return admitted;
  return stepWorkerTurn(admitted.state, {
    type: "receipt",
    key,
    digest,
    operation: "cancel",
    generation: state.requestedCleanupGeneration,
    response: {
      protocol: 1,
      requestId,
      workerEpoch: request.workerEpoch,
      ok: true,
      receipt: "applied",
      sequence: 1,
    },
  });
}

export async function replay(steps) {
  const mismatches = [];
  const covered = new Set();
  let scopeTurn;
  let descendantState = { childStatus: "pending" };

  for (const { index, move, state, before } of steps) {
    if (["selfWake", "publishWaiting", "changeWaitingOutcome"].includes(move)) {
      const current = waitingToken(state, String(state.reportArtifact), state.runSequence);
      const published = waitingToken(
        {
          ...state,
          attempt: state.publishedAttempt,
          summary: state.publishedSummary,
          outcomeRevision: state.publishedOutcomeRevision,
        },
        String(state.publishedRunSequence),
        state.publishedRunSequence,
      );
      const modelIdentityUnchanged =
        state.attempt === state.publishedAttempt &&
        state.summary === state.publishedSummary &&
        state.outcomeRevision === state.publishedOutcomeRevision;
      if ((current === published) !== modelIdentityUnchanged)
        mismatches.push(
          mismatch("waiting-notification-model-diverged", index, move, JSON.stringify(state)),
        );
      covered.add("waiting-notification-identity");
    }

    if (move === "amendScope") {
      scopeTurn = modelScopeTurn(before);
      const actual = stepWorkerTurn(scopeTurn, {
        type: "amend-acceptance",
        expectedRevision: before.scopeRevision,
        revision: state.scopeRevision,
        criteria: state.proposedCriteria.map((criterion) => `criterion-${criterion}`),
        reason: state.auditReason,
        at: "2026-01-01T00:00:00.000Z",
        ownerSessionId: "owner",
        attempt: before.attempt,
        workerEpoch: "a".repeat(32),
        requestId: "acceptance-amend:model",
      });
      scopeTurn = actual.state;
      if (
        !actual.accepted ||
        scopeTurn.durable.acceptanceScope?.revision !== state.scopeRevision ||
        scopeTurn.durable.lastReport !== undefined ||
        scopeTurn.durable.lastOutcome !== undefined ||
        scopeTurn.durable.reportOutcome !== undefined ||
        scopeTurn.durable.outcomeScopeRevision !== undefined ||
        scopeTurn.durable.acceptanceScope.audit.at(-1)?.reason !== state.auditReason
      )
        mismatches.push(
          mismatch("acceptance-scope-model-diverged", index, move, JSON.stringify(actual)),
        );
      covered.add("acceptance-scope-invalidation");
    }

    if (move === "refuseSecondScopeAmendment" && scopeTurn) {
      const actual = stepWorkerTurn(scopeTurn, {
        type: "amend-acceptance",
        expectedRevision: state.expectedRevision,
        revision: state.scopeRevision,
        criteria: state.proposedCriteria.map((criterion) => `criterion-${criterion}`),
        reason: state.auditReason,
        at: "2026-01-01T00:00:01.000Z",
        ownerSessionId: "owner",
        attempt: state.attempt,
        workerEpoch: "a".repeat(32),
        requestId: "acceptance-amend:model-stale-retry",
      });
      if (actual.accepted || actual.state.durable.acceptanceScope.revision !== state.scopeRevision)
        mismatches.push(
          mismatch("stale-scope-amendment-was-accepted", index, move, JSON.stringify(actual)),
        );
      covered.add("acceptance-scope-invalidation");
    }

    if (
      move === "reconcileAbsentRoot" ||
      move === "refuseCurrentRoot" ||
      move === "refusePresentRoot" ||
      move === "refuseRegisteredRoot"
    ) {
      const actual = modelRootResult(state);
      if (actual.ok !== state.rootReconciled)
        mismatches.push(mismatch("stale-root-model-diverged", index, move, JSON.stringify(actual)));
      covered.add("stale-root-absence-fence");
    }

    if (move === "rejectPrunedMutation") {
      const actual = replayFence(state, "compact");
      if (actual.accepted !== state.prunedRetryAccepted)
        mismatches.push(
          mismatch("pruned-receipt-replay-model-diverged", index, move, JSON.stringify(actual)),
        );
      covered.add("bounded-receipt-replay-fence");
    }

    if (move === "allowReadOnlyInspection") {
      const actual = replayFence(state, "status");
      if (actual.accepted !== state.readonlyInspectionAccepted)
        mismatches.push(
          mismatch("readonly-receipt-fence-model-diverged", index, move, JSON.stringify(actual)),
        );
      covered.add("bounded-receipt-replay-fence");
    }

    if (move === "cleanupAtCapacity" || move === "refuseStaleCleanupGeneration") {
      const source = move === "cleanupAtCapacity" ? before : state;
      const actual = cleanupTurn(source);
      if (actual.accepted !== state.cleanupAccepted)
        mismatches.push(
          mismatch("cleanup-capacity-model-diverged", index, move, JSON.stringify(actual)),
        );
      if (
        actual.accepted &&
        actual.state.durable.cleanupSequences?.cancel !== state.cleanupGeneration
      )
        mismatches.push(
          mismatch("cleanup-generation-model-diverged", index, move, JSON.stringify(actual)),
        );
      covered.add("bounded-receipt-replay-fence");
    }

    if (move === "beginGroupReap" || move === "refuseOverlappingGroupReap") {
      const actual = lifecycleStep(
        { kind: "group", reaping: before.groupReaping || before.reapingChild !== 0 },
        {
          type: "admitReap",
          children: [],
          allowFinishedWaiters: false,
          descendantBlockers: [],
        },
      );
      if (actual.accepted !== (move === "beginGroupReap"))
        mismatches.push(
          mismatch("child-reap-group-admission-diverged", index, move, JSON.stringify(actual)),
        );
      covered.add("child-reap-group-admission");
    }

    if (move === "reapControl") {
      const actual = controlStep(
        {
          groupReaping: before.groupReaping,
          childReaping: before.reapingChild === state.controlChild,
        },
        { type: "operation", operation: state.controlOperation },
      );
      if (actual.accepted !== state.controlAccepted)
        mismatches.push(
          mismatch("child-reap-control-model-diverged", index, move, JSON.stringify(actual)),
        );
      covered.add("child-reap-control-isolation");
    }

    if (move === "retryUnresolvedStop" || move === "stopAfterNewPrompt") {
      const actual = stopRequestIdentity(state, before, move);
      const expectedSource = stopDigest(state.stopRequestSource);
      const expectedRequestId = `cancel:child:${expectedSource}`;
      if (
        actual.reused !== state.stopRequestReused ||
        actual.sourceDigest !== expectedSource ||
        actual.requestId !== expectedRequestId
      )
        mismatches.push(
          mismatch("headless-stop-request-identity-diverged", index, move, JSON.stringify(actual)),
        );
      covered.add("headless-stop-request-identity");
    }

    if (move === "concurrentCleanup") {
      const actual = await concurrentCleanupProtocol(state);
      const generations = actual.requests
        .map((requestId) => Number(requestId.match(/-([0-9]+):/)?.[1]))
        .sort();
      if (
        !actual.accepted ||
        actual.generation !== state.cleanupGeneration ||
        actual.expectedGeneration !== state.cleanupGeneration ||
        !state.concurrentCleanupAccepted ||
        JSON.stringify(generations) !== JSON.stringify([1, 2]) ||
        actual.cancellations !== 2
      )
        mismatches.push(
          mismatch("cleanup-client-server-race-diverged", index, move, JSON.stringify(actual)),
        );
      covered.add("cleanup-client-server-generations");
    }

    if (move === "applyAmendmentRecovery" || move === "confirmAmendmentRetry") {
      const action = move === "applyAmendmentRecovery" ? "apply" : "confirm";
      const actual = shouldResetVerificationForAmendmentRecovery(action);
      const expected = action === "apply";
      if (actual !== expected || state.verificationRevision !== (expected ? 0 : 1))
        mismatches.push(
          mismatch("amendment-verification-boundary-diverged", index, move, JSON.stringify(state)),
        );
      covered.add("acceptance-amendment-verifier-boundary");
    }

    if (
      move === "reconcileOfflineAppliedAmendment" ||
      move === "reconcileOfflineNoEffectAmendment" ||
      move === "refuseAmbiguousOfflineAmendment"
    ) {
      const actual = offlineAmendmentDecision(state);
      const expected = state.offlineApplied
        ? "confirm-applied"
        : state.offlineAborted
          ? "abort-not-applied"
          : "retain-pending";
      if (actual.decision !== expected)
        mismatches.push(
          mismatch("offline-amendment-model-diverged", index, move, JSON.stringify(actual)),
        );
      covered.add("offline-amendment-evidence");
    }

    if (
      move === "cancelUnallocatedPendingDescendant" ||
      move === "refuseAllocatedPendingDescendant" ||
      move === "refuseAllocatedAfterCancellation"
    ) {
      const actual = controlStep(descendantState, {
        type: "cancelPendingDescendant",
        exactGroup: state.pendingExactGroup,
        exactChild: state.pendingExactChild,
        ownerCannotSchedule: state.pendingOwnerStopped,
        pending: state.pendingChild,
        allocated: state.pendingAllocated,
        hasManifest: state.pendingHasManifest,
        launchAmbiguous: state.pendingLaunchAmbiguous,
        reaped: state.pendingReaped,
      });
      if (actual.accepted) descendantState = actual.state;
      if ((descendantState.childStatus === "cancelled") !== state.pendingChildCancelled)
        mismatches.push(
          mismatch("pending-descendant-model-diverged", index, move, JSON.stringify(actual)),
        );
      covered.add("pending-descendant-cancel");
    }
  }

  return { mismatches, covered: [...covered], lastStep: steps.at(-1)?.index };
}
