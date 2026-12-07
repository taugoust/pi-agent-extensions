// Deterministic owner handover stories. Reload is deliberately split into distinct steps.
module headlessOwnerScenarios {
  import headlessOwner as ho from "./headless-owner"

  var s: ho::S
  action init = all { s' = ho::initialState }
  action move(name: str, guard: bool, after: ho::S): bool =
    all { guard, s' = after.with("last", name) }
  action refused(name: str, guard: bool): bool =
    all { not(guard), s' = s.with("last", name) }

  run reloadWaitsForOldShutdownTest = init
    .then(move("beginShutdown", ho::canBeginShutdown(s), ho::doBeginShutdown(s)))
    .expect(ho::manager(s, "old").status == ho::Closing and ho::boundedRecovery(s)
      and ho::recoveryDistance(s) == 2)
    .then(move("activateNew", ho::canActivateNew(s), ho::doActivateNew(s)))
    .expect(ho::manager(s, "new").status == ho::Pending and s.locks.contains(ho::OLD_LOCK)
      and ho::boundedRecovery(s) and ho::recoveryDistance(s) == 2)
    .then(move("waitForShutdown", ho::canWaitForShutdown(s), ho::doWaitForShutdown(s)))
    .then(move("foreignProcessStart", ho::canForeignProcessStart(s),
      ho::doForeignProcessStart(s)))
    .then(move("foreignProcessStop", ho::canForeignProcessStop(s),
      ho::doForeignProcessStop(s)))
    .then(move("finishShutdown", ho::canFinishShutdown(s), ho::doFinishShutdown(s)))
    .expect(ho::manager(s, "old").status == ho::Inactive
      and ho::manager(s, "new").status == ho::Pending and s.locks == Set()
      and ho::boundedRecovery(s) and ho::recoveryDistance(s) == 1)
    .then(move("completePendingActivation", ho::canCompletePendingActivation(s),
      ho::doCompletePendingActivation(s)))
    .expect(ho::owns(s, "new") and not(ho::owns(s, "old")) and ho::safety(s)
      and ho::boundedRecovery(s) and ho::recoveryDistance(s) == 0)

  run staleSelfLockIsRecoveredTest = all { s' = ho::staleSelfState }
    .expect(ho::boundedRecovery(s) and ho::recoveryDistance(s) == 1)
    .then(move("recoverOwnService", ho::canRecoverOwnService(s),
      ho::doRecoverOwnService(s)))
    .expect(ho::owns(s, "new") and s.locks.contains(ho::OLD_LOCK) and ho::safety(s)
      and ho::boundedRecovery(s) and ho::recoveryDistance(s) == 0)

  run activeOldManagerCannotBeTakenOverTest = init
    .then(refused("refusedActivateNew", ho::canActivateNew(s)))
    .expect(ho::owns(s, "old") and not(ho::owns(s, "new")) and ho::safety(s))

  run liveForeignProcessCannotBeDisplacedTest = init
    .then(move("foreignProcessStart", ho::canForeignProcessStart(s),
      ho::doForeignProcessStart(s)))
    .then(refused("refusedForeignActivation", ho::canActivateForeign(s)))
    .then(refused("refusedActivateNew", ho::canActivateNew(s)))
    .then(move("beginShutdown", ho::canBeginShutdown(s), ho::doBeginShutdown(s)))
    .then(move("finishShutdown", ho::canFinishShutdown(s), ho::doFinishShutdown(s)))
    .then(move("activateNew", ho::canActivateNew(s), ho::doActivateNew(s)))
    .expect(s.locks.contains(ho::OLD_LOCK) and ho::alive(s, 20, 202)
      and ho::safety(s))

  run foreignClaimsReloadGapRefusesPendingOwnerTest = init
    .then(move("beginShutdown", ho::canBeginShutdown(s), ho::doBeginShutdown(s)))
    .then(move("activateNew", ho::canActivateNew(s), ho::doActivateNew(s)))
    .then(move("waitForShutdown", ho::canWaitForShutdown(s), ho::doWaitForShutdown(s)))
    .then(move("foreignProcessStart", ho::canForeignProcessStart(s),
      ho::doForeignProcessStart(s)))
    .then(move("finishShutdown", ho::canFinishShutdown(s), ho::doFinishShutdown(s)))
    .expect(ho::manager(s, "old").status == ho::Inactive
      and ho::manager(s, "new").status == ho::Pending and s.locks == Set())
    .then(move("activateForeign", ho::canActivateForeign(s), ho::doActivateForeign(s)))
    .expect(ho::ownRecoveryDeferred(s) and ho::boundedRecovery(s)
      and ho::recoveryDistance(s) == 0)
    .then(move("refusePendingActivation", ho::canRefusePendingActivation(s),
      ho::doRefusePendingActivation(s)))
    .expect(ho::manager(s, "new").status == ho::Inactive
      and s.locks.contains(ho::FOREIGN_LOCK) and ho::ownRecoveryDeferred(s)
      and ho::boundedRecovery(s) and ho::safety(s))
    .then(move("stopForeignOwner", ho::canStopForeignOwner(s), ho::doStopForeignOwner(s)))
    .then(move("foreignProcessStop", ho::canForeignProcessStop(s),
      ho::doForeignProcessStop(s)))
    .expect(ho::ownRecoveryApplies(s) and ho::boundedRecovery(s)
      and ho::recoveryDistance(s) == 1)
    .then(move("activateNew", ho::canActivateNew(s), ho::doActivateNew(s)))
    .expect(ho::ownsNewService(s) and not(s.reloadPending) and ho::safety(s))

  run foreignOwnerHoldsExplicitLockIdentityTest = init
    .then(move("beginShutdown", ho::canBeginShutdown(s), ho::doBeginShutdown(s)))
    .then(move("finishShutdown", ho::canFinishShutdown(s), ho::doFinishShutdown(s)))
    .then(move("foreignProcessStart", ho::canForeignProcessStart(s),
      ho::doForeignProcessStart(s)))
    .then(move("activateForeign", ho::canActivateForeign(s), ho::doActivateForeign(s)))
    .then(refused("refusedActivateNew", ho::canActivateNew(s)))
    .expect(s.locks.contains(ho::FOREIGN_LOCK) and ho::owns(s, "foreign")
      and ho::safety(s))
}
