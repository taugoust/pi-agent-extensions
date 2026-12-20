// Regression stories for retained worker control and delivery fences.
module retainedControlScenarios {
  import retainedControl.* from "./retained-control"

  action refused(guard: bool, move: str): bool = all {
    not(guard),
    s' = s.with("lastMove", move),
  }

  run automaticReapReservesOnlyItsChildTest =
    init
      .then(beginChildReap)
      .expect(not(s.groupReaping) and s.reapingChild == 1)
      .then(refused(canBeginGroupReap(s), "refuseOverlappingGroupReap"))
      .then(reapControl(1, "prompt"))
      .expect(not(s.controlAccepted))
      .then(reapControl(1, "cancel"))
      .expect(not(s.controlAccepted))
      .then(reapControl(1, "status"))
      .expect(s.controlAccepted)
      .then(reapControl(2, "prompt"))
      .expect(s.controlAccepted)
      .then(reapControl(2, "cancel"))
      .expect(s.controlAccepted)
      .then(finishChildReap)
      .then(beginGroupReap)
      .then(reapControl(2, "prompt"))
      .expect(not(s.controlAccepted))
      .then(reapControl(2, "verify"))
      .expect(not(s.controlAccepted))
      .then(reapControl(2, "reap"))
      .expect(not(s.controlAccepted))
      .then(reapControl(2, "status"))
      .expect(s.controlAccepted)
      .then(reapControl(2, "cancel"))
      .expect(s.controlAccepted)

  run waitingSelfWakeDoesNotRepublishTest =
    init
      .then(selfWake)
      .expect(s.runSequence == 5 and s.reportArtifact == 11 and not(waitingNoticeChanged(s)))
      .then(changeWaitingOutcome)
      .expect(waitingNoticeChanged(s))
      .then(publishWaiting)
      .expect(not(waitingNoticeChanged(s)))

  run parentAcceptanceAmendmentInvalidatesOldEvidenceTest =
    init
      .then(amendScope)
      .expect(s.scopeRevision == 2 and s.outcomeRevision == 0 and s.verificationRevision == 0)
      .then(refused(canAmendScope(s), "refuseSecondScopeAmendment"))
      .expect(not(deliveredCurrent(s)))

  run applyingAnAmendmentRecoveryInvalidatesPriorVerificationTest =
    init
      .then(applyAmendmentRecovery)
      .expect(s.verificationRevision == 0)

  run confirmingAnAmendmentRetryPreservesFreshVerificationTest =
    init
      .then(confirmAmendmentRetry)
      .expect(s.verificationRevision == 1)

  run currentRootCannotBeReconciledAsStaleTest =
    init
      .then(setCurrentRoot)
      .then(refused(canReconcileRoot(s), "refuseCurrentRoot"))
      .expect(not(s.rootReconciled))

  run staleOrReappearedRootKeepsAuthorityFenceTest =
    init
      .then(setRootPresent)
      .then(refused(canReconcileRoot(s), "refusePresentRoot"))
      .then(setRootAbsent)
      .then(setRootRegistered)
      .then(refused(canReconcileRoot(s), "refuseRegisteredRoot"))
      .then(clearRootRegistration)
      .then(reconcileAbsentRoot)
      .expect(s.rootReconciled)

  run cleanupControlsRemainAvailableAtReceiptCapacityTest =
    init
      .then(cleanupAtCapacity)
      .expect(s.cleanupAccepted and s.receiptCount == s.receiptCapacity)

  run staleCleanupGenerationStaysFencedTest =
    init
      .then(setStaleCleanupGeneration)
      .then(refused(canCleanupAtCapacity(s), "refuseStaleCleanupGeneration"))
      .expect(not(s.cleanupAccepted))

  run concurrentCleanupClientsGetDistinctSerializedGenerationsTest =
    init
      .then(queueConcurrentCleanups)
      .then(completeFirstConcurrentCleanup)
      .expect(s.cleanupGeneration == 1 and s.pendingConcurrentCleanups == 1)
      .then(completeSecondConcurrentCleanup)
      .expect(s.cleanupGeneration == 2 and s.concurrentCleanupAccepted)

  run offlineAmendmentCommitsOnlyFromExactRetainedAuditTest =
    init
      .then(persistOfflineAmendmentIntent)
      .then(observeAppliedAmendment)
      .then(reconcileOfflineAppliedAmendment)
      .expect(s.offlineApplied and s.scopeRevision == 2 and not(s.amendmentPending))

  run offlineAmendmentAbortsOnlyWithUnchangedScopeAndNoEffectTest =
    init
      .then(persistOfflineAmendmentIntent)
      .then(observeNoEffectAmendment)
      .then(reconcileOfflineNoEffectAmendment)
      .expect(s.offlineAborted and s.scopeRevision == 1 and not(s.amendmentPending))

  run offlineAmendmentRetainsAmbiguousFenceTest =
    init
      .then(persistOfflineAmendmentIntent)
      .then(observeAmbiguousAmendment)
      .then(refused(canAbortOfflineAmendment(s), "refuseAmbiguousOfflineAmendment"))
      .expect(s.amendmentPending and not(s.offlineApplied) and not(s.offlineAborted))

  run headlessStopIdSurvivesUncertainRetryAndRefreshesAfterNewPromptTest =
    init
      .then(createUnresolvedStop)
      .then(retryUnresolvedStop)
      .expect(s.stopRequestId == 1 and s.stopRequestReused)
      .then(settleStopRequest)
      .then(newPromptAfterStop)
      .then(stopAfterNewPrompt)
      .expect(s.stopRequestId == 2 and s.stopRequestSource == 2 and not(s.stopRequestReused))

  run replayFenceRejectsPrunedMutationButAllowsInspectionTest =
    init
      .then(rejectPrunedMutation)
      .expect(not(s.prunedRetryAccepted))
      .then(allowReadOnlyInspection)
      .expect(s.readonlyInspectionAccepted)

  run rootCancelsOnlyUnallocatedPendingDescendantTest =
    init
      .then(cancelUnallocatedPendingDescendant)
      .expect(s.pendingChildCancelled and s.pendingChild)
      .then(setPendingAllocated)
      .then(refused(canCancelPendingDescendant(s), "refuseAllocatedAfterCancellation"))
      .expect(s.pendingChildCancelled)

  run allocatedPendingDescendantCannotBeRootCancelledTest =
    init
      .then(setPendingAllocated)
      .then(refused(canCancelPendingDescendant(s), "refuseAllocatedPendingDescendant"))
      .expect(not(s.pendingChildCancelled))
}
