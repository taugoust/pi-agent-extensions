// Focused ownership machine for the headless foreground service. Process identity is (pid, token).
module headlessOwner {
  type Status = Inactive | Active | Closing | Pending
  type Manager = { instance: str, pid: int, token: int, status: Status }
  type Process = { pid: int, token: int }
  type Lock = { pid: int, token: int }
  type S = {
    managers: Set[Manager],
    processes: Set[Process],
    locks: Set[Lock],
    sessionPid: int,
    reloadPending: bool,
    reloadCompleted: bool,
    serviceRecovered: bool,
    recoverySteps: int,
    last: str,
  }

  pure val OLD = { instance: "old", pid: 10, token: 101, status: Active }
  pure val NEW = { instance: "new", pid: 10, token: 101, status: Inactive }
  pure val FOREIGN = { instance: "foreign", pid: 20, token: 202, status: Inactive }
  pure val OLD_LOCK = { pid: 10, token: 101 }
  pure val FOREIGN_LOCK = { pid: 20, token: 202 }

  pure val initialState: S = {
    managers: Set(OLD, NEW, FOREIGN),
    processes: Set({ pid: 10, token: 101 }),
    locks: Set(OLD_LOCK),
    sessionPid: 10,
    reloadPending: false,
    reloadCompleted: true,
    serviceRecovered: true,
    recoverySteps: 0,
    last: "init",
  }

  pure def alive(s: S, pid: int, token: int): bool =
    s.processes.contains({ pid: pid, token: token })
  pure def manager(s: S, instance: str): Manager = {
    val candidate = if (instance == "old") OLD else if (instance == "new") NEW else FOREIGN
    val status = if (s.managers.exists(m => m.instance == instance and m.status == Active)) Active
      else if (s.managers.exists(m => m.instance == instance and m.status == Closing)) Closing
      else if (s.managers.exists(m => m.instance == instance and m.status == Pending)) Pending
      else Inactive
    candidate.with("status", status)
  }
  pure def lockFor(s: S, pid: int, token: int): bool =
    s.locks.contains({ pid: pid, token: token })
  pure def owns(s: S, instance: str): bool = manager(s, instance).status == Active

  pure def canBeginShutdown(s: S): bool = manager(s, "old").status == Active
  pure def doBeginShutdown(s: S): S = s
    .with("managers", s.managers.map(m =>
      if (m.instance == "old") m.with("status", Closing) else m))
    .with("reloadPending", true).with("reloadCompleted", false)
    .with("serviceRecovered", false).with("recoverySteps", 0)
    .with("last", "beginShutdown")

  // The replacement can wait while old shutdown is still running. This is a stutter of service
  // ownership, but an explicit named step lets refinement distinguish waiting from failure.
  pure def canWaitForShutdown(s: S): bool =
    Set(Inactive, Pending).contains(manager(s, "new").status)
      and manager(s, "old").status == Closing
  pure def doWaitForShutdown(s: S): S = s.with("last", "waitForShutdown")

  pure def canFinishShutdown(s: S): bool = manager(s, "old").status == Closing
  pure def doFinishShutdown(s: S): S = {
    val old = manager(s, "old")
    s.with("locks", s.locks.exclude(Set(OLD_LOCK)))
      .with("managers", s.managers.map(m =>
        if (m.instance == "old") m.with("status", Inactive) else m))
      .with("sessionPid", if (s.sessionPid == old.pid) 0 else s.sessionPid)
      .with("recoverySteps", s.recoverySteps + 1)
      .with("last", "finishShutdown")
  }

  pure def canCompletePendingActivation(s: S): bool =
    manager(s, "new").status == Pending and manager(s, "old").status == Inactive
      and s.locks == Set() and alive(s, NEW.pid, NEW.token)
  pure def doCompletePendingActivation(s: S): S = s
    .with("locks", Set({ pid: NEW.pid, token: NEW.token }))
    .with("managers", s.managers.map(m =>
      if (m.instance == "new") m.with("status", Active) else m))
    .with("sessionPid", NEW.pid).with("reloadPending", false)
    .with("reloadCompleted", true).with("serviceRecovered", true)
    .with("recoverySteps", s.recoverySteps + 1)
    .with("last", "completePendingActivation")

  pure def canRefusePendingActivation(s: S): bool =
    manager(s, "new").status == Pending and manager(s, "old").status == Inactive
      and manager(s, "foreign").status == Active
      and s.locks.contains(FOREIGN_LOCK) and alive(s, FOREIGN_LOCK.pid, FOREIGN_LOCK.token)
  pure def doRefusePendingActivation(s: S): S = s
    .with("managers", s.managers.map(m =>
      if (m.instance == "new") m.with("status", Inactive) else m))
    .with("last", "refusePendingActivation")

  pure def canActivateNew(s: S): bool = manager(s, "new").status == Active or
    (manager(s, "new").status == Inactive and alive(s, NEW.pid, NEW.token)
      and (s.locks == Set() or (manager(s, "old").status == Closing
        and s.locks == Set(OLD_LOCK))))
  pure def doActivateNew(s: S): S = if (manager(s, "new").status == Active)
    s.with("last", "activateNew")
  else if (manager(s, "old").status == Closing) {
    s.with("managers", s.managers.map(m =>
      if (m.instance == "new") m.with("status", Pending) else m))
      .with("last", "activateNew")
  } else {
    val n = manager(s, "new")
    s.with("locks", Set({ pid: n.pid, token: n.token }))
      .with("managers", s.managers.map(m =>
        if (m.instance == "new") m.with("status", Active) else m))
      .with("sessionPid", n.pid)
      .with("reloadPending", false).with("reloadCompleted", true)
      .with("serviceRecovered", true).with("recoverySteps", s.recoverySteps + 1)
      .with("last", "activateNew")
  }

  pure def canForeignProcessStart(s: S): bool = not(alive(s, 20, 202))
  pure def doForeignProcessStart(s: S): S =
    s.with("processes", s.processes.union(Set({ pid: 20, token: 202 })))
      .with("last", "foreignProcessStart")
  // Process exit while it owns the lock is outside this machine; stop requires its lock released.
  pure def canForeignProcessStop(s: S): bool = alive(s, 20, 202)
    and manager(s, "foreign").status != Active
  pure def doForeignProcessStop(s: S): S =
    s.with("processes", s.processes.exclude(Set({ pid: 20, token: 202 })))
      .with("last", "foreignProcessStop")

  pure def canActivateForeign(s: S): bool = manager(s, "foreign").status == Inactive
    and s.locks == Set() and alive(s, 20, 202)
  pure def doActivateForeign(s: S): S = s
    .with("locks", Set(FOREIGN_LOCK))
    .with("managers", s.managers.map(m =>
      if (m.instance == "foreign") m.with("status", Active) else m))
    .with("sessionPid", 20).with("serviceRecovered", true)
    .with("last", "activateForeign")

  pure def canStopForeignOwner(s: S): bool = manager(s, "foreign").status == Active
  pure def doStopForeignOwner(s: S): S = s
    .with("locks", s.locks.exclude(Set(FOREIGN_LOCK)))
    .with("managers", s.managers.map(m =>
      if (m.instance == "foreign") m.with("status", Inactive) else m))
    .with("sessionPid", if (s.sessionPid == 20) 0 else s.sessionPid)
    .with("serviceRecovered", false).with("last", "stopForeignOwner")

  // Recovery accepts this exact live process identity only after its old manager is gone. It
  // never uses PID equality alone to displace a foreign incarnation.
  // This is the real activation's atomic reclaim-and-publish edge for a same-process stale lock.
  pure def canRecoverOwnService(s: S): bool = s.locks == Set(OLD_LOCK)
    and alive(s, OLD_LOCK.pid, OLD_LOCK.token) and s.sessionPid == 0
    and manager(s, "new").status == Inactive
    and not(s.managers.exists(m => m.status == Active and m.pid == OLD_LOCK.pid
      and m.token == OLD_LOCK.token))
  pure def doRecoverOwnService(s: S): S = s
    .with("locks", Set({ pid: NEW.pid, token: NEW.token }))
    .with("managers", s.managers.map(m =>
      if (m.instance == "new") m.with("status", Active) else m))
    .with("sessionPid", NEW.pid).with("reloadPending", false)
    .with("reloadCompleted", true).with("serviceRecovered", true)
    .with("recoverySteps", s.recoverySteps + 1).with("last", "recoverOwnService")

  pure def atMostOneOwner(s: S): bool = s.managers.filter(m => m.status == Active).size() <= 1
  pure def lockMatchesActiveOwner(s: S): bool = s.managers.forall(m =>
    not(Set(Active, Closing).contains(m.status)) or
      s.locks.contains({ pid: m.pid, token: m.token }))
  pure def liveForeignNotDisplaced(s: S): bool = manager(s, "foreign").status != Active
    or s.locks.contains(FOREIGN_LOCK)
  pure def sessionHasSingleOwner(s: S): bool = s.sessionPid == 0 or
    s.managers.filter(m => Set(Active, Closing).contains(m.status)
      and m.pid == s.sessionPid).size() == 1
  pure def reloadStateConsistent(s: S): bool =
    (s.reloadPending implies not(s.reloadCompleted))
      and (s.reloadCompleted implies not(s.reloadPending))
      and s.serviceRecovered == serviceReady(s)
      and s.recoverySteps <= RECOVERY_BOUND
  pure def safety(s: S): bool = and {
    atMostOneOwner(s), lockMatchesActiveOwner(s), liveForeignNotDisplaced(s),
    sessionHasSingleOwner(s), reloadStateConsistent(s),
  }

  pure val RECOVERY_BOUND = 2
  // System availability may belong to a foreign manager. Own-reload recovery remains pending
  // while that live foreign identity holds the lock; it is never counted as own recovery.
  pure def serviceReady(s: S): bool = s.sessionPid != 0
    and s.managers.exists(m => m.status == Active and m.pid == s.sessionPid
      and alive(s, m.pid, m.token)
      and s.locks.contains({ pid: m.pid, token: m.token }))
  pure def ownsNewService(s: S): bool = manager(s, "new").status == Active
    and alive(s, NEW.pid, NEW.token) and s.sessionPid == NEW.pid
    and s.locks.contains({ pid: NEW.pid, token: NEW.token })
  pure def ownRecoveryDeferred(s: S): bool = s.reloadPending
    and manager(s, "foreign").status == Active and alive(s, FOREIGN.pid, FOREIGN.token)
    and s.locks.contains(FOREIGN_LOCK)
  pure def ownRecoveryApplies(s: S): bool = s.reloadPending and not(ownRecoveryDeferred(s))
  // Deterministic recovery distance from every state. Closing old -> finish + activate costs 2.
  // A stale own lock -> reclaim/publish costs 1. A ready service costs 0.
  pure def recoveryDistance(s: S): int = {
    val afterShutdown = doFinishShutdown(s)
    if (ownRecoveryDeferred(s)) 0
    else if (not(ownRecoveryApplies(s)) and serviceReady(s)) 0
    else if (ownRecoveryApplies(s) and ownsNewService(s)) 0
    else if (canRecoverOwnService(s)) 1
    else if (canCompletePendingActivation(s)) 1
    else if (canActivateNew(s) and manager(s, "old").status != Closing) 1
    else if (canFinishShutdown(s) and canCompletePendingActivation(afterShutdown)) 2
    else if (canFinishShutdown(s) and canActivateNew(afterShutdown)) 2
    else RECOVERY_BOUND + 1
  }
  pure def boundedRecovery(s: S): bool = recoveryDistance(s) <= RECOVERY_BOUND

  pure val staleSelfState: S = initialState
    .with("managers", initialState.managers.map(m =>
      if (m.instance == "old") m.with("status", Inactive) else m))
    .with("sessionPid", 0).with("reloadPending", true)
    .with("reloadCompleted", false).with("serviceRecovered", false)
    .with("recoverySteps", 0)

  var s: S
  action init = all { s' = initialState }
  action initStaleSelf = all { s' = staleSelfState }
  action move(name: str, guard: bool, after: S): bool =
    all { guard, s' = after.with("last", name) }
  action replayStep = any {
    move("beginShutdown", canBeginShutdown(s), doBeginShutdown(s)),
    move("waitForShutdown", canWaitForShutdown(s), doWaitForShutdown(s)),
    move("finishShutdown", canFinishShutdown(s), doFinishShutdown(s)),
    move("completePendingActivation", canCompletePendingActivation(s),
      doCompletePendingActivation(s)),
    move("refusePendingActivation", canRefusePendingActivation(s), doRefusePendingActivation(s)),
    move("activateNew", canActivateNew(s), doActivateNew(s)),
    move("foreignProcessStart", canForeignProcessStart(s), doForeignProcessStart(s)),
    move("foreignProcessStop", canForeignProcessStop(s), doForeignProcessStop(s)),
    move("activateForeign", canActivateForeign(s), doActivateForeign(s)),
    move("stopForeignOwner", canStopForeignOwner(s), doStopForeignOwner(s)),
    move("recoverOwnService", canRecoverOwnService(s), doRecoverOwnService(s)),
    move("refusedActivateNew", not(canActivateNew(s)), s.with("last", "refusedActivateNew")),
    move("refusedForeignActivation", not(canActivateForeign(s)),
      s.with("last", "refusedForeignActivation")),
  }
  action step = any {
    move("beginShutdown", canBeginShutdown(s), doBeginShutdown(s)),
    move("waitForShutdown", canWaitForShutdown(s), doWaitForShutdown(s)),
    move("finishShutdown", canFinishShutdown(s), doFinishShutdown(s)),
    move("completePendingActivation", canCompletePendingActivation(s),
      doCompletePendingActivation(s)),
    move("refusePendingActivation", canRefusePendingActivation(s), doRefusePendingActivation(s)),
    move("activateNew", canActivateNew(s), doActivateNew(s)),
    move("foreignProcessStart", canForeignProcessStart(s), doForeignProcessStart(s)),
    move("foreignProcessStop", canForeignProcessStop(s), doForeignProcessStop(s)),
    move("activateForeign", canActivateForeign(s), doActivateForeign(s)),
    move("stopForeignOwner", canStopForeignOwner(s), doStopForeignOwner(s)),
    move("recoverOwnService", canRecoverOwnService(s), doRecoverOwnService(s)),
  }
  val noDualOwner = atMostOneOwner(s)
  val lockIdentitySafe = lockMatchesActiveOwner(s)
  val foreignProcessSafe = liveForeignNotDisplaced(s)
  val sessionOwnershipSafe = sessionHasSingleOwner(s)
  val modelSafety = safety(s)
  val boundedRecoverable = boundedRecovery(s)
  val w_staleSelfLock = not(s.reloadPending and s.sessionPid == 0
    and s.locks.contains(OLD_LOCK) and canRecoverOwnService(s))
}
