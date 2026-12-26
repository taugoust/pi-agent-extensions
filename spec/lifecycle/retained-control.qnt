// Focused lifecycle rules for waiting notices, stale worktree roots,
// bounded worker control receipts and pending descendants.
module retainedControl {
  type State = {
    lastMove: str,
    groupReaping: bool,
    reapingChild: int,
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

  val invariants = and {
    not(s.rootReconciled) or canReconcileRoot(s),
    not(s.cleanupAccepted) or s.cleanupGeneration == s.requestedCleanupGeneration,
    not(s.concurrentCleanupAccepted) or s.cleanupGeneration == 2,
  }
}
