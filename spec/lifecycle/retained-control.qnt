// Focused lifecycle rules for waiting notices, acceptance scope, stale worktree roots,
// bounded worker control receipts and pending descendants.
module retainedControl {
  type State = {
    lastMove: str,
    groupReaping: bool,
    reapingChild: int,
    controlChild: int,
    controlOperation: str,
    controlAccepted: bool,
    attempt: int,
    waiting: bool,
    runSequence: int,
    reportArtifact: int,
    summary: str,
    outcomeRevision: int,
    publishedAttempt: int,
    publishedRunSequence: int,
    publishedSummary: str,
    publishedOutcomeRevision: int,
    scopeRevision: int,
    expectedRevision: int,
    criteria: Set[int],
    proposedCriteria: Set[int],
    parentActor: bool,
    auditReason: str,
    verificationRevision: int,
    requestedRootChild: int,
    currentRootChild: int,
    rootExists: bool,
    rootRegistered: bool,
    rootOwnerAuthenticated: bool,
    rootRegistryStable: bool,
    rootReconciled: bool,
    receiptCount: int,
    receiptCapacity: int,
    unknownReceipts: int,
    prunedRetryAccepted: bool,
    readonlyInspectionAccepted: bool,
    cleanupGeneration: int,
    requestedCleanupGeneration: int,
    cleanupAccepted: bool,
    pendingConcurrentCleanups: int,
    concurrentCleanupAccepted: bool,
    amendmentPending: bool,
    offlineIdentityExact: bool,
    offlineScopeRevision: int,
    offlineScopeMatches: bool,
    offlineAuditMatches: bool,
    offlineReceiptNoEffect: bool,
    offlineApplied: bool,
    offlineAborted: bool,
    stopRequestId: int,
    stopRequestSource: int,
    stopRequestPending: bool,
    stopRequestSettled: bool,
    stopRequestAttempt: int,
    stopRequestPromptGeneration: int,
    stopPromptGeneration: int,
    stopRequestReused: bool,
    pendingChild: bool,
    pendingOwnerStopped: bool,
    pendingExactGroup: bool,
    pendingExactChild: bool,
    pendingAllocated: bool,
    pendingHasManifest: bool,
    pendingLaunchAmbiguous: bool,
    pendingReaped: bool,
    pendingChildCancelled: bool,
  }
  var s: State

  pure val initialState: State = {
    lastMove: "init",
    groupReaping: false,
    reapingChild: 0,
    controlChild: 0,
    controlOperation: "status",
    controlAccepted: false,
    attempt: 2,
    waiting: true,
    runSequence: 4,
    reportArtifact: 10,
    summary: "checks are running",
    outcomeRevision: 3,
    publishedAttempt: 2,
    publishedRunSequence: 4,
    publishedSummary: "checks are running",
    publishedOutcomeRevision: 3,
    scopeRevision: 1,
    expectedRevision: 1,
    criteria: Set(1, 2),
    proposedCriteria: Set(1),
    parentActor: true,
    auditReason: "scope narrowed by parent",
    verificationRevision: 1,
    requestedRootChild: 1,
    currentRootChild: 2,
    rootExists: false,
    rootRegistered: false,
    rootOwnerAuthenticated: true,
    rootRegistryStable: true,
    rootReconciled: false,
    receiptCount: 4096,
    receiptCapacity: 4096,
    unknownReceipts: 4096,
    prunedRetryAccepted: false,
    readonlyInspectionAccepted: false,
    cleanupGeneration: 0,
    requestedCleanupGeneration: 1,
    cleanupAccepted: false,
    pendingConcurrentCleanups: 0,
    concurrentCleanupAccepted: false,
    amendmentPending: false,
    offlineIdentityExact: false,
    offlineScopeRevision: 1,
    offlineScopeMatches: false,
    offlineAuditMatches: false,
    offlineReceiptNoEffect: false,
    offlineApplied: false,
    offlineAborted: false,
    stopRequestId: 0,
    stopRequestSource: 0,
    stopRequestPending: false,
    stopRequestSettled: false,
    stopRequestAttempt: 2,
    stopRequestPromptGeneration: 0,
    stopPromptGeneration: 0,
    stopRequestReused: false,
    pendingChild: true,
    pendingOwnerStopped: true,
    pendingExactGroup: true,
    pendingExactChild: true,
    pendingAllocated: false,
    pendingHasManifest: false,
    pendingLaunchAmbiguous: false,
    pendingReaped: false,
    pendingChildCancelled: false,
  }

  action init = all { s' = initialState }

  action beginChildReap = all {
    not(s.groupReaping) and s.reapingChild == 0,
    s' = s.with("reapingChild", 1).with("lastMove", "beginChildReap"),
  }
  action finishChildReap = all {
    s.reapingChild == 1,
    s' = s.with("reapingChild", 0).with("lastMove", "finishChildReap"),
  }
  pure def canBeginGroupReap(x: State): bool = not(x.groupReaping) and x.reapingChild == 0

  action beginGroupReap = all {
    canBeginGroupReap(s),
    s' = s.with("groupReaping", true).with("lastMove", "beginGroupReap"),
  }
  pure def canReapControl(x: State, child: int, operation: str): bool =
    Set("status", "output", "result").contains(operation) or
    (x.reapingChild != child and
      (not(x.groupReaping) or operation == "cancel"))

  action reapControl(child: int, operation: str): bool = all {
    s' = s
      .with("controlChild", child)
      .with("controlOperation", operation)
      .with("controlAccepted", canReapControl(s, child, operation))
      .with("lastMove", "reapControl"),
  }

  action setCurrentRoot = all {
    s' = s
      .with("currentRootChild", s.requestedRootChild)
      .with("lastMove", "setCurrentRoot")
  }
  action setRootPresent = all {
    s' = s.with("rootExists", true).with("lastMove", "setRootPresent")
  }
  action setRootAbsent = all {
    s' = s.with("rootExists", false).with("lastMove", "setRootAbsent")
  }
  action setRootRegistered = all {
    s' = s.with("rootRegistered", true).with("lastMove", "setRootRegistered")
  }
  action clearRootRegistration = all {
    s' = s.with("rootRegistered", false).with("lastMove", "clearRootRegistration")
  }
  action setPendingAllocated = all {
    s' = s.with("pendingAllocated", true).with("lastMove", "setPendingAllocated")
  }
  action setStaleCleanupGeneration = all {
    s' = s
      .with("requestedCleanupGeneration", s.cleanupGeneration)
      .with("lastMove", "setStaleCleanupGeneration")
  }

  action selfWake = all {
    s.waiting,
    s' = s
      .with("runSequence", s.runSequence + 1)
      .with("reportArtifact", s.reportArtifact + 1)
      .with("lastMove", "selfWake"),
  }

  pure def waitingNoticeChanged(x: State): bool =
    x.waiting and
    (x.attempt != x.publishedAttempt or
      x.summary != x.publishedSummary or
      x.outcomeRevision != x.publishedOutcomeRevision)

  action publishWaiting = all {
    waitingNoticeChanged(s),
    s' = s
      .with("publishedAttempt", s.attempt)
      .with("publishedRunSequence", s.runSequence)
      .with("publishedSummary", s.summary)
      .with("publishedOutcomeRevision", s.outcomeRevision)
      .with("lastMove", "publishWaiting"),
  }

  action changeWaitingOutcome = all {
    s.waiting,
    s' = s
      .with("outcomeRevision", s.outcomeRevision + 1)
      .with("lastMove", "changeWaitingOutcome"),
  }

  pure def canAmendScope(x: State): bool =
    x.parentActor and
    x.expectedRevision == x.scopeRevision and
    x.proposedCriteria != Set() and
    x.proposedCriteria.forall(criterion => x.criteria.contains(criterion)) and
    x.auditReason != ""

  action amendScope = all {
    canAmendScope(s),
    s' = s
      .with("scopeRevision", s.scopeRevision + 1)
      .with("outcomeRevision", 0)
      .with("verificationRevision", 0)
      .with("lastMove", "amendScope"),
  }

  action applyAmendmentRecovery = all {
    s' = s.with("verificationRevision", 0).with("lastMove", "applyAmendmentRecovery"),
  }

  action confirmAmendmentRetry = all {
    s' = s.with("lastMove", "confirmAmendmentRetry"),
  }

  pure def deliveredCurrent(x: State): bool =
    x.outcomeRevision > 0 and x.outcomeRevision == x.scopeRevision

  pure def canReconcileRoot(x: State): bool =
    x.rootOwnerAuthenticated and
    x.rootRegistryStable and
    x.requestedRootChild != x.currentRootChild and
    not(x.rootExists) and
    not(x.rootRegistered)

  action reconcileAbsentRoot = all {
    canReconcileRoot(s),
    s' = s
      .with("rootReconciled", true)
      .with("lastMove", "reconcileAbsentRoot"),
  }

  pure def canCancelPendingDescendant(x: State): bool =
    x.pendingOwnerStopped and
    x.pendingExactGroup and
    x.pendingExactChild and
    x.pendingChild and
    not(x.pendingAllocated) and
    not(x.pendingHasManifest) and
    not(x.pendingLaunchAmbiguous) and
    not(x.pendingReaped)

  action cancelUnallocatedPendingDescendant = all {
    canCancelPendingDescendant(s),
    s' = s
      .with("pendingChildCancelled", true)
      .with("lastMove", "cancelUnallocatedPendingDescendant"),
  }

  action rejectPrunedMutation = all {
    s.receiptCount == s.receiptCapacity,
    s.unknownReceipts > 0,
    s' = s.with("lastMove", "rejectPrunedMutation"),
  }
  action allowReadOnlyInspection = all {
    s.receiptCount == s.receiptCapacity,
    s' = s
      .with("readonlyInspectionAccepted", true)
      .with("lastMove", "allowReadOnlyInspection"),
  }

  // Cleanup controls use a reserved lifecycle lane and stay admitted even when
  // the ordinary receipt window is full or its conservative filter saturates.
  pure def canCleanupAtCapacity(x: State): bool =
    x.receiptCount >= x.receiptCapacity and
    x.unknownReceipts > 0 and
    x.requestedCleanupGeneration == x.cleanupGeneration + 1

  action cleanupAtCapacity = all {
    canCleanupAtCapacity(s),
    s' = s
      .with("cleanupAccepted", true)
      .with("cleanupGeneration", s.requestedCleanupGeneration)
      .with("lastMove", "cleanupAtCapacity"),
  }

  action queueConcurrentCleanups = all {
    s.pendingConcurrentCleanups == 0,
    s' = s.with("pendingConcurrentCleanups", 2).with("lastMove", "queueConcurrentCleanups"),
  }

  action completeFirstConcurrentCleanup = all {
    s.pendingConcurrentCleanups == 2,
    s' = s
      .with("cleanupGeneration", s.cleanupGeneration + 1)
      .with("pendingConcurrentCleanups", 1)
      .with("lastMove", "completeFirstConcurrentCleanup"),
  }

  action completeSecondConcurrentCleanup = all {
    s.pendingConcurrentCleanups == 1,
    s' = s
      .with("cleanupGeneration", s.cleanupGeneration + 1)
      .with("requestedCleanupGeneration", s.cleanupGeneration + 1)
      .with("pendingConcurrentCleanups", 0)
      .with("concurrentCleanupAccepted", true)
      .with("cleanupAccepted", true)
      .with("lastMove", "concurrentCleanup"),
  }

  pure def canConfirmOfflineAmendment(x: State): bool =
    x.amendmentPending and
    x.offlineIdentityExact and
    x.offlineScopeMatches and
    x.offlineAuditMatches and
    x.offlineScopeRevision == x.expectedRevision + 1

  pure def canAbortOfflineAmendment(x: State): bool =
    x.amendmentPending and
    x.offlineIdentityExact and
    x.offlineScopeMatches and
    not(x.offlineAuditMatches) and
    x.offlineReceiptNoEffect and
    x.offlineScopeRevision == x.expectedRevision

  action persistOfflineAmendmentIntent = all {
    not(s.amendmentPending),
    s' = s
      .with("amendmentPending", true)
      .with("outcomeRevision", 0)
      .with("verificationRevision", 0)
      .with("lastMove", "persistOfflineAmendmentIntent"),
  }

  action observeAppliedAmendment = all {
    s.amendmentPending,
    s' = s
      .with("offlineIdentityExact", true)
      .with("offlineScopeRevision", s.expectedRevision + 1)
      .with("offlineScopeMatches", true)
      .with("offlineAuditMatches", true)
      .with("offlineReceiptNoEffect", false)
      .with("lastMove", "observeAppliedAmendment"),
  }

  action reconcileOfflineAppliedAmendment = all {
    canConfirmOfflineAmendment(s),
    s' = s
      .with("scopeRevision", s.offlineScopeRevision)
      .with("amendmentPending", false)
      .with("offlineApplied", true)
      .with("lastMove", "reconcileOfflineAppliedAmendment"),
  }

  action observeNoEffectAmendment = all {
    s.amendmentPending,
    s' = s
      .with("offlineIdentityExact", true)
      .with("offlineScopeRevision", s.expectedRevision)
      .with("offlineScopeMatches", true)
      .with("offlineAuditMatches", false)
      .with("offlineReceiptNoEffect", true)
      .with("lastMove", "observeNoEffectAmendment"),
  }

  action reconcileOfflineNoEffectAmendment = all {
    canAbortOfflineAmendment(s),
    s' = s
      .with("amendmentPending", false)
      .with("offlineAborted", true)
      .with("lastMove", "reconcileOfflineNoEffectAmendment"),
  }

  action observeAmbiguousAmendment = all {
    s.amendmentPending,
    s' = s
      .with("offlineIdentityExact", false)
      .with("offlineScopeRevision", s.expectedRevision)
      .with("offlineScopeMatches", true)
      .with("offlineAuditMatches", false)
      .with("offlineReceiptNoEffect", false)
      .with("lastMove", "observeAmbiguousAmendment"),
  }

  action createUnresolvedStop = all {
    not(s.stopRequestPending),
    s' = s
      .with("stopRequestId", 1)
      .with("stopRequestSource", 1)
      .with("stopRequestPending", true)
      .with("stopRequestSettled", false)
      .with("stopRequestPromptGeneration", 1)
      .with("stopPromptGeneration", 1)
      .with("lastMove", "createUnresolvedStop"),
  }

  action retryUnresolvedStop = all {
    s.stopRequestPending and
    not(s.stopRequestSettled) and
    s.stopRequestPromptGeneration == s.stopPromptGeneration,
    s' = s.with("stopRequestReused", true).with("lastMove", "retryUnresolvedStop"),
  }

  action settleStopRequest = all {
    s.stopRequestPending,
    s' = s.with("stopRequestSettled", true).with("lastMove", "settleStopRequest"),
  }

  action newPromptAfterStop = all {
    s.stopRequestSettled,
    s' = s
      .with("stopPromptGeneration", s.stopPromptGeneration + 1)
      .with("lastMove", "newPromptAfterStop"),
  }

  action stopAfterNewPrompt = all {
    s.stopRequestSettled and s.stopPromptGeneration > s.stopRequestPromptGeneration,
    s' = s
      .with("stopRequestId", s.stopRequestId + 1)
      .with("stopRequestSource", s.stopRequestSource + 1)
      .with("stopRequestPending", true)
      .with("stopRequestSettled", false)
      .with("stopRequestPromptGeneration", s.stopPromptGeneration)
      .with("stopRequestReused", false)
      .with("lastMove", "stopAfterNewPrompt"),
  }

  val invariants = and {
    not(deliveredCurrent(s)) or s.outcomeRevision == s.scopeRevision,
    not(s.rootReconciled) or canReconcileRoot(s),
    not(s.cleanupAccepted) or s.cleanupGeneration == s.requestedCleanupGeneration,
    not(s.concurrentCleanupAccepted) or s.cleanupGeneration == 2,
    not(s.offlineApplied) or (s.scopeRevision == 2 and not(s.amendmentPending)),
    not(s.offlineAborted) or (s.scopeRevision == 1 and not(s.amendmentPending)),
    not(s.stopRequestReused) or s.stopRequestPending,
  }
}
