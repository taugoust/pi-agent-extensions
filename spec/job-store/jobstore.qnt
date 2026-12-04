// The reference model of the background-job store's concurrency.
//
// One state variable holds everything (state.qnt). Each step is one move of ops.qnt by one
// Pi process, one runner, or the environment: a process crashes or restarts, a command
// exits, a runner is killed, time passes.
//
// Checks:
//   invariants   safety rules that must hold in every reachable state (`safety`)
//   recoverable  the recovery procedure gets out of every reachable state (`recoverable`)
//   witnesses    each `w_` invariant is expected to FAIL, which proves its state is reachable
module jobstore {
  import state.* from "./state"
  import ops.* from "./ops"
  import recovery.* from "./recovery"

  var s: S
  // The last move, for witnesses and for reading traces.
  var last: str

  action init = all { s' = initialState, last' = "init" }

  action move(name: str, guard: bool, after: S): bool = all { guard, s' = after, last' = name }

  // ---------------------------------------------------------------- Environment
  action environment = {
    nondet p = PROCS.oneOf()
    nondet j = JOBS.oneOf()
    nondet code = CODES.oneOf()
    any {
      move("crash", canCrash(s, p), doCrash(s, p)),
      move("restart", canRestart(s, p), doRestart(s, p)),
      move("runnerCrash", canRunnerCrash(s, j), doRunnerCrash(s, j)),
      move("cmdExit", canCmdExit(s, j, code), doCmdExit(s, j, code)),
      move("runnerPublish", canRunnerPublish(s, j), doRunnerPublish(s, j)),
      move("graceElapse", canGraceElapse(s, j), doGraceElapse(s, j)),
      move("receiptExpire", canReceiptExpire(s, j), doReceiptExpire(s, j)),
    }
  }

  // ---------------------------------------------------------------- Operations
  // Moves that begin an operation pick its job. The others continue the process's operation.
  action begin = {
    nondet p = PROCS.oneOf()
    nondet j = JOBS.oneOf()
    nondet sess = SESSIONS.oneOf()
    nondet mode = MODES.oneOf()
    any {
      move("startBegin", canStartBegin(s, p, j, sess), doStartBegin(s, p, j, sess)),
      move("readBegin", canReadBegin(s, p, j), doReadBegin(s, p, j)),
      move("outputBegin", canOutputBegin(s, p, j), doOutputBegin(s, p, j)),
      move("cancelBegin", canCancelBegin(s, p, j), doCancelBegin(s, p, j)),
      move("reapBegin", canReapBegin(s, p, j, mode), doReapBegin(s, p, j, mode)),
      move("cleanup", canCleanup(s, p), doCleanup(s, p)),
    }
  }

  action continue = {
    nondet p = PROCS.oneOf()
    any {
      move("startLockState", canStartLockState(s, p), doStartLockState(s, p)),
      move("startCreate", canStartCreate(s, p), doStartCreate(s, p)),
      move("startSpawn", canStartSpawn(s, p), doStartSpawn(s, p)),
      move("startWriteLaunch", canStartWriteLaunch(s, p), doStartWriteLaunch(s, p)),
      move("startReady", canStartReady(s, p), doStartReady(s, p)),
      move("readProbe", canReadProbe(s, p), doReadProbe(s, p)),
      move("readEnd", canReadEnd(s, p), doReadEnd(s, p)),
      move("outputRead", canOutputRead(s, p), doOutputRead(s, p)),
      move("cancelKill", canCancelKill(s, p), doCancelKill(s, p)),
      move("reapLockJob", canReapLockJob(s, p), doReapLockJob(s, p)),
      move("reapCheck", canReapCheck(s, p), doReapCheck(s, p)),
      move("reapRemove", canReapRemove(s, p), doReapRemove(s, p)),
      move("reapRename", canReapRename(s, p), doReapRename(s, p)),
      move("reapDelete", canReapDelete(s, p), doReapDelete(s, p)),
      move("reapFinish", canReapFinish(s, p), doReapFinish(s, p)),
    }
  }

  action step = any { environment, begin, continue }

  // Without crashes and restarts, for longer traces that reach deeper states.
  action calmEnvironment = {
    nondet j = JOBS.oneOf()
    nondet code = CODES.oneOf()
    any {
      move("cmdExit", canCmdExit(s, j, code), doCmdExit(s, j, code)),
      move("runnerPublish", canRunnerPublish(s, j), doRunnerPublish(s, j)),
      move("graceElapse", canGraceElapse(s, j), doGraceElapse(s, j)),
    }
  }

  action calmStep = any { calmEnvironment, begin, continue }

  // ================================================================ Safety
  // Results ------------------------------------------------------------------
  // The first published result is the result, forever.
  val resultNeverChanges = JOBS.forall(j => job(s, j).result == job(s, j).published)

  // Only a cancel request makes a job cancelled.
  val cancelledWasAsked =
    JOBS.forall(j => job(s, j).result == Done("cancelled") implies job(s, j).cancel)

  // A runner whose command exited on its own before the cancel request publishes the exit.
  val naturalExitKept = JOBS.forall(j =>
    job(s, j).naturalExit and job(s, j).byRunner implies job(s, j).result != Done("cancelled"))

  // Notified and retrieved only follow a result.
  val marksFollowResult = JOBS.forall(j =>
    (job(s, j).notified or job(s, j).retrieved) implies terminal(job(s, j).result))

  // At most LIMIT unfinished jobs at once.
  val limitHolds = activeJobs(s) <= LIMIT

  // A runner never outlives its job's directory.
  val noOrphanRunner = JOBS.forall(j => runnerAlive(job(s, j).runner) implies live(s, j))

  // A pane never outlives its job's directory.
  val noOrphanPane = JOBS.forall(j => job(s, j).pane implies live(s, j))

  // Reads --------------------------------------------------------------------
  // A read reports a job as unfinished only if it had no result when the read began.
  val readsHonest = PROCS.forall(p => match proc(s, p).view {
    | VStatus(st) => Set("starting", "running").contains(st) implies proc(s, p).viewSeen == NoRes
    | _ => true
  })

  // A read that reports a result reports the durable one.
  val readsDurable = PROCS.forall(p => match proc(s, p).view {
    | VStatus(st) =>
      not(Set("starting", "running").contains(st))
        implies job(s, proc(s, p).viewJob).result == Done(st)
    | _ => true
  })

  // Removal ------------------------------------------------------------------
  // A directory is renamed or deleted only after a reaper checked that the job is finished.
  val removalAuthorized = JOBS.forall(j =>
    Set(DirTomb, DirGone).contains(job(s, j).dir)
      implies terminal(job(s, j).result) and job(s, j).decided)

  // A live directory is never deleted in place. Removal renames it first.
  val noLiveDelete = JOBS.forall(j => not(job(s, j).deletedLive))

  // A tombstone always has its intent, so whoever comes next can finish the removal.
  val tombHasIntent = JOBS.forall(j => job(s, j).dir == DirTomb implies job(s, j).intent == Pending)

  // An intent exists only for a removal that was decided.
  val intentDecided = JOBS.forall(j => job(s, j).intent != NoIntent implies job(s, j).decided)

  // Locks --------------------------------------------------------------------
  // Every lock a live operation believes it holds is recorded as its own. So no lock was taken
  // over from a live holder.
  val locksOwned = PROCS.forall(p =>
    proc(s, p).up
      implies opOf(s, p).held.foldl(true, (ok, l) => ok and s.locks.get(l) == LkHeld(me(s, p))))

  // A live process holds a lock only inside an operation.
  val noLeakedLocks = ALL_LOCKS.forall(l => match s.locks.get(l) {
    | LkFree => true
    | LkHeld(who) => incDead(s, who) or opOf(s, who._1).held.foldl(false, (f, k) => f or k == l)
  })

  // Locks are taken in the documented order.
  val lockOrder = PROCS.forall(p => {
    val h = opOf(s, p).held
    h.indices().forall(i => i == 0 or rank(h[i - 1]) < rank(h[i]))
  })

  val safety = and {
    resultNeverChanges, cancelledWasAsked, naturalExitKept, marksFollowResult, limitHolds,
    noOrphanRunner, noOrphanPane,
    readsHonest, readsDurable, removalAuthorized, noLiveDelete, tombHasIntent, intentDecided,
    locksOwned, noLeakedLocks, lockOrder,
  }

  // ================================================================ Recoverability
  val recoverable = clean(recover(s))

  // ================================================================ Witnesses
  val w_steal = s.steals == 0
  val w_receipt = not(JOBS.exists(j => job(s, j).intent == Receipt))
  val w_lost = not(JOBS.exists(j => job(s, j).result == Done("lost")))
  val w_cancelled = not(JOBS.exists(j => job(s, j).result == Done("cancelled")))
  val w_completed = not(JOBS.exists(j => job(s, j).result == Done("completed")))
  val w_gone = not(JOBS.exists(j => job(s, j).dir == DirGone))
  val w_refused = s.refused == 0
  val w_retrieved = not(JOBS.exists(j => job(s, j).retrieved))
  // A removal stopped by a crash with its directory still in place.
  val w_strandedIntent = not(JOBS.exists(j =>
    job(s, j).intent == Pending and PROCS.forall(p => opOf(s, p).kind != "reap")))
  // A reader between readMetadata and result.json while its job is renamed away.
  val w_tornWindow = not(PROCS.exists(p =>
    at(s, p, "read", "meta") and job(s, opOf(s, p).job).dir != DirLive))
  val w_expiredReap =
    not(PROCS.exists(p => at(s, p, "reap", "job") and opOf(s, p).mode == "expired"))
  // Random runs rarely reach this one. crashBeforeRenameTest does.
  val w_fastReap = not(PROCS.exists(p => at(s, p, "reap", "retention") and opOf(s, p).fast))

  // Rare states for the differential test. Its witness traces end in them.
  // An auto-reap that gave up because the output was read after it began.
  val w_clockRestarted = not(s.events.contains("clockRestarted"))
  // A read after the start grace reported starting, because the starter is still alive.
  val w_graceLiveRead = not(PROCS.exists(p => proc(s, p).view == VStatus("starting") and {
    val r = job(s, proc(s, p).viewJob)
    r.grace and not(incDead(s, r.owner))
  }))
  // The starter found a cancel request after it wrote launch.json and closed the pane.
  val w_launchCancelled =
    not(last == "startReady" and JOBS.exists(j => job(s, j).cancel and job(s, j).launch))
  // A lock was taken over from a crashed holder while a job's runner was still alive.
  val w_stealWhileRunning = not(s.steals > 0 and JOBS.exists(j => job(s, j).runner == RRun))
}
