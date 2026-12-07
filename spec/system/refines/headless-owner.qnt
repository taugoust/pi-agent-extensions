// The concrete headless service maps to one abstract session service. Lock contents stay in the
// focused machine. An owner is usable only when its exact process identity is live and lock-held.
module headlessOwnerRefinement {
  import headlessOwner as ho from "../../delivery/headless-owner"
  import systemState as sys from "../systemState"
  import refinementStep as rs from "./step"

  pure def processId(pid: int, token: int): str =
    if (pid == 10 and token == 101) "10:101" else "20:202"

  pure def processAlive(s: ho::S, id: str): bool =
    if (id == "10:101") ho::alive(s, 10, 101) else ho::alive(s, 20, 202)

  pure def abstractOwner(s: ho::S, instance: str): sys::HeadlessOwner = {
    val m = ho::manager(s, instance)
    {
      session: sys::ROOT,
      controller: m.instance,
      process: processId(m.pid, m.token),
      usable: ho::lockFor(s, m.pid, m.token) and ho::alive(s, m.pid, m.token),
    }
  }

  // Do not filter controller identities through serviceReady. An active but unusable controller
  // remains visible and can still violate exclusivity with another active controller.
  pure def abs(s: ho::S): sys::S = rs::view(sys::initialState.with("headless", {
    owners: Set("old", "new", "foreign")
      .filter(instance => ho::manager(s, instance).status == ho::Active)
      .map(instance => abstractOwner(s, instance)),
    liveProcesses: Set("10:101", "20:202").filter(id => processAlive(s, id)),
    reloadPending: sys::SESSIONS.mapBy(session =>
      session == sys::ROOT and s.reloadPending),
    reloadCompleted: sys::SESSIONS.mapBy(session =>
      session == sys::ROOT and s.reloadCompleted),
  }))

  pure def ownerCount(s: sys::S, session: str): int =
    s.headless.owners.filter(owner => owner.session == session).size()

  pure def projectedSafety(s: ho::S): bool = and {
    sys::hasUniqueHeadlessOwners(abs(s)),
    sys::headlessReloadFlagsValid(abs(s)),
    sys::headlessReloadServiceValid(abs(s)),
  }

  // The concrete bounded recovery procedure must end in a system-visible usable service.
  // Returning the original projection when recovery is unavailable makes refusal observable.
  pure def recoveryProjection(s: ho::S): sys::S = {
    if (ho::serviceReady(s)) abs(s)
    else if (ho::canRecoverOwnService(s)) abs(ho::doRecoverOwnService(s))
    else if (ho::canCompletePendingActivation(s))
      abs(ho::doCompletePendingActivation(s))
    else if (ho::canFinishShutdown(s)) {
      val stopped = ho::doFinishShutdown(s)
      if (ho::serviceReady(stopped)) abs(stopped)
      else if (ho::canCompletePendingActivation(stopped))
        abs(ho::doCompletePendingActivation(stopped))
      else if (ho::canActivateNew(stopped) and ho::serviceReady(ho::doActivateNew(stopped)))
        abs(ho::doActivateNew(stopped))
      else abs(stopped)
    }
    else if (ho::canActivateNew(s)) abs(ho::doActivateNew(s))
    else abs(s)
  }

  pure def boundedRecoveryHasProjectedService(s: ho::S): bool =
    ho::boundedRecovery(s)
      and sys::headlessAvailable(recoveryProjection(s), sys::ROOT)
      and sys::headlessReloadServiceValid(recoveryProjection(s))

  pure def allows(
    name: str, guard: bool, a: ho::S, b: ho::S, expected: ho::S,
  ): bool = guard and b == expected.with("last", name)
    and rs::stepAllowed(abs(a), abs(b))

  pure def namedStepAllowed(a: ho::S, b: ho::S): bool = or {
    allows("beginShutdown", ho::canBeginShutdown(a), a, b, ho::doBeginShutdown(a)),
    allows("waitForShutdown", ho::canWaitForShutdown(a), a, b, ho::doWaitForShutdown(a)),
    allows("finishShutdown", ho::canFinishShutdown(a), a, b, ho::doFinishShutdown(a)),
    allows("completePendingActivation", ho::canCompletePendingActivation(a), a, b,
      ho::doCompletePendingActivation(a)),
    allows("refusePendingActivation", ho::canRefusePendingActivation(a), a, b,
      ho::doRefusePendingActivation(a)),
    allows("activateNew", ho::canActivateNew(a), a, b, ho::doActivateNew(a)),
    allows("foreignProcessStart", ho::canForeignProcessStart(a), a, b,
      ho::doForeignProcessStart(a)),
    allows("foreignProcessStop", ho::canForeignProcessStop(a), a, b,
      ho::doForeignProcessStop(a)),
    allows("activateForeign", ho::canActivateForeign(a), a, b, ho::doActivateForeign(a)),
    allows("stopForeignOwner", ho::canStopForeignOwner(a), a, b, ho::doStopForeignOwner(a)),
    allows("recoverOwnService", ho::canRecoverOwnService(a), a, b,
      ho::doRecoverOwnService(a)),
    allows("refusedActivateNew", not(ho::canActivateNew(a)), a, b,
      a.with("last", "refusedActivateNew")),
    allows("refusedForeignActivation", not(ho::canActivateForeign(a)), a, b,
      a.with("last", "refusedForeignActivation")),
  }

  var before: ho::S
  var observed: bool
  var allowed: bool
  var abstractBefore: sys::S
  var abstractAfter: sys::S

  action init = all {
    ho::init, before' = ho::initialState, observed' = false, allowed' = false,
    abstractBefore' = abs(ho::initialState), abstractAfter' = abs(ho::initialState),
  }

  action staleInit = all {
    ho::initStaleSelf, before' = ho::staleSelfState, observed' = false, allowed' = false,
    abstractBefore' = abs(ho::staleSelfState), abstractAfter' = abs(ho::staleSelfState),
  }

  action capture = all {
    before' = ho::s, allowed' = false, observed' = false,
    abstractBefore' = abs(ho::s), abstractAfter' = abs(ho::s),
  }

  action snapshot = all {
    ho::s' = ho::s, before' = before,
    allowed' = namedStepAllowed(before, ho::s), observed' = true,
    abstractBefore' = abs(before), abstractAfter' = abs(ho::s),
  }

  action step = all { ho::step, capture }.then(snapshot)
  action takeoverMutationStep = all {
    ho::move("activateNew", ho::canActivateNew(ho::s), ho::doActivateNew(ho::s)), capture,
  }.then(snapshot)

  val refinement = observed implies namedStepAllowed(before, ho::s)
  val observationAccurate = observed implies (allowed == namedStepAllowed(before, ho::s))
  val systemOwnerSafety = observed implies projectedSafety(ho::s)
  val systemBoundedRecovery = boundedRecoveryHasProjectedService(ho::s)
}
