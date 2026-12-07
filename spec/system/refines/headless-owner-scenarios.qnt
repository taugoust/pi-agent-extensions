// Deterministic owner-refinement walks plus system-projection sensitivity checks.
module headlessOwnerRefinementScenarios {
  import headlessOwnerRefinement.* from "./headless-owner"
  import headlessOwner as ho from "../../delivery/headless-owner"
  import systemState as sys from "../systemState"

  action move(name: str, guard: bool, after: ho::S): bool =
    all { ho::move(name, guard, after), capture }

  val stale = ho::staleSelfState
  val takeover = ho::initialState.with("managers", ho::initialState.managers.map(m =>
    if (m.instance == "new") m.with("status", ho::Active) else m))
  val foreignGap = sys::initialState.with("headless", {
    owners: Set({ session: sys::ROOT, controller: "foreign", process: "20:202", usable: true }),
    liveProcesses: Set("10:101", "20:202"),
    reloadPending: sys::NO_HEADLESS_SERVICE.reloadPending.set(sys::ROOT, true),
    reloadCompleted: sys::NO_HEADLESS_SERVICE.reloadCompleted.set(sys::ROOT, false),
  })

  run normalReloadRefinesTest = init
    .then(move("beginShutdown", ho::canBeginShutdown(ho::s), ho::doBeginShutdown(ho::s)))
    .then(snapshot).expect(allowed and refinement and projectedSafety(ho::s))
    .then(move("activateNew", ho::canActivateNew(ho::s), ho::doActivateNew(ho::s)))
    .then(snapshot)
    .expect(allowed and refinement and abstractBefore == abstractAfter)
    .expect(ho::manager(ho::s, "new").status == ho::Pending)
    .then(move("foreignProcessStart", ho::canForeignProcessStart(ho::s),
      ho::doForeignProcessStart(ho::s))).then(snapshot).expect(allowed and refinement)
    .then(move("foreignProcessStop", ho::canForeignProcessStop(ho::s),
      ho::doForeignProcessStop(ho::s))).then(snapshot).expect(allowed and refinement)
    .then(move("waitForShutdown", ho::canWaitForShutdown(ho::s),
      ho::doWaitForShutdown(ho::s))).then(snapshot)
    .expect(allowed and refinement and abstractBefore == abstractAfter)
    .then(move("finishShutdown", ho::canFinishShutdown(ho::s),
      ho::doFinishShutdown(ho::s))).then(snapshot)
    .expect(allowed and refinement and projectedSafety(ho::s))
    .expect(not(sys::headlessAvailable(abstractAfter, sys::ROOT)))
    .expect(boundedRecoveryHasProjectedService(ho::s))
    .then(move("completePendingActivation", ho::canCompletePendingActivation(ho::s),
      ho::doCompletePendingActivation(ho::s))).then(snapshot)
    .expect(allowed and refinement and projectedSafety(ho::s))
    .expect(sys::headlessAvailable(abstractAfter, sys::ROOT))

  run shutdownCompletesBeforeNewActivationTest = init
    .then(move("beginShutdown", ho::canBeginShutdown(ho::s), ho::doBeginShutdown(ho::s)))
    .then(snapshot).expect(allowed and refinement)
    .then(move("finishShutdown", ho::canFinishShutdown(ho::s),
      ho::doFinishShutdown(ho::s))).then(snapshot).expect(allowed and refinement)
    .then(move("activateNew", ho::canActivateNew(ho::s), ho::doActivateNew(ho::s)))
    .then(snapshot)
    .expect(allowed and refinement and sys::headlessAvailable(abstractAfter, sys::ROOT))

  run staleSelfRecoveryHasProjectedServiceTest = staleInit
    .then(move("recoverOwnService", ho::canRecoverOwnService(ho::s),
      ho::doRecoverOwnService(ho::s))).then(snapshot)
    .expect(allowed and refinement and boundedRecoveryHasProjectedService(stale))
    .expect(sys::headlessAvailable(abs(ho::s), sys::ROOT))

  run foreignOwnerEdgesRefineTest = init
    .then(move("beginShutdown", ho::canBeginShutdown(ho::s), ho::doBeginShutdown(ho::s)))
    .then(snapshot).expect(allowed and refinement)
    .then(move("activateNew", ho::canActivateNew(ho::s), ho::doActivateNew(ho::s)))
    .then(snapshot).expect(allowed and refinement and abstractBefore == abstractAfter)
    .then(move("waitForShutdown", ho::canWaitForShutdown(ho::s),
      ho::doWaitForShutdown(ho::s))).then(snapshot).expect(allowed and refinement)
    .then(move("finishShutdown", ho::canFinishShutdown(ho::s),
      ho::doFinishShutdown(ho::s))).then(snapshot)
    .expect(allowed and refinement and not(sys::headlessAvailable(abstractAfter, sys::ROOT)))
    .then(move("foreignProcessStart", ho::canForeignProcessStart(ho::s),
      ho::doForeignProcessStart(ho::s))).then(snapshot).expect(allowed and refinement)
    .then(move("activateForeign", ho::canActivateForeign(ho::s),
      ho::doActivateForeign(ho::s))).then(snapshot)
    .expect(allowed and refinement and sys::headlessAvailable(abstractAfter, sys::ROOT))
    .then(move("refusePendingActivation", ho::canRefusePendingActivation(ho::s),
      ho::doRefusePendingActivation(ho::s))).then(snapshot)
    .expect(allowed and refinement and boundedRecoveryHasProjectedService(ho::s))
    .then(move("stopForeignOwner", ho::canStopForeignOwner(ho::s),
      ho::doStopForeignOwner(ho::s))).then(snapshot).expect(allowed and refinement)
    .then(move("foreignProcessStop", ho::canForeignProcessStop(ho::s),
      ho::doForeignProcessStop(ho::s))).then(snapshot).expect(allowed and refinement)

  run activeTakeoverIsVisibleAtSystemLevelTest = init
    .expect(ownerCount(abs(takeover), sys::ROOT) == 2)
    .expect(not(sys::hasUniqueHeadlessOwners(abs(takeover))))

  run refusalEdgesRefineTest = init
    .then(move("refusedActivateNew", not(ho::canActivateNew(ho::s)),
      ho::s.with("last", "refusedActivateNew"))).then(snapshot)
    .expect(allowed and refinement and abstractBefore == abstractAfter)
    .then(move("refusedForeignActivation", not(ho::canActivateForeign(ho::s)),
      ho::s.with("last", "refusedForeignActivation"))).then(snapshot)
    .expect(allowed and refinement and abstractBefore == abstractAfter)

  run wrongConcreteActionEffectRejectedTest = init.expect(not(allows(
    "beginShutdown", ho::canBeginShutdown(ho::initialState), ho::initialState,
    ho::initialState, ho::doBeginShutdown(ho::initialState))))

  run boundedRecoveryProjectsUsableServiceTest = staleInit
    .expect(boundedRecoveryHasProjectedService(ho::s))
    .expect(sys::headlessReloadServiceValid(recoveryProjection(ho::s)))

  run liveForeignOwnerCannotBeDisplacedTest = init.expect(and {
    not(sys::canClaimHeadlessOwner(foreignGap, sys::ROOT, "new", "10:101")),
    not(sys::canCompleteHeadlessReload(foreignGap, sys::ROOT, "new", "10:101")),
    sys::canClaimHeadlessOwner(foreignGap, sys::ROOT, "foreign", "20:202"),
  })
}
