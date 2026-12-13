// Every move of the store, as a pure guard `canX` and a pure effect `doX`.
//
// A multi-step operation is a sequence of moves of one process. Each move ends right after
// one file operation, so a crash can fall between any two of them. Effects must be total:
// the simulator evaluates them even when the guard is false.
module ops {
  import state.* from "./state"

  // ---------------------------------------------------------------- Locks
  pure def maxRank(held: List[Lock]): int =
    held.foldl(0, (m, l) => if (rank(l) > m) rank(l) else m)

  // A lock can be taken when it is free or its holder is provably dead, and only in order.
  pure def canAcquire(x: S, p: str, l: Lock): bool = and {
    holderDead(x, holderOf(x, l)),
    rank(l) > maxRank(opOf(x, p).held),
  }

  pure def acquire(x: S, p: str, l: Lock): S = {
    val stolen = holderOf(x, l) != LkFree
    val x1 = x.with("locks", x.locks.put(l, LkHeld(me(x, p))))
      .with("steals", if (stolen) x.steals + 1 else x.steals)
    setOp(x1, p, opOf(x1, p).with("held", opOf(x1, p).held.append(l)))
  }

  // End the operation. Locks are given back only if they are still this incarnation's.
  pure def finish(x: S, p: str): S = {
    val mine = me(x, p)
    val x1 = opOf(x, p).held.foldl(x, (acc, l) =>
      if (holderOf(acc, l) == LkHeld(mine)) acc.with("locks", acc.locks.put(l, LkFree)) else acc)
    setOp(x1, p, IDLE)
  }

  pure def stage(x: S, p: str, st: str): S = setOp(x, p, opOf(x, p).with("stage", st))

  // A ghost: remember that a rare thing happened, so a witness can ask for a trace through it.
  //   clockRestarted  an auto-reap gave up because the output was read since it began
  pure def note(x: S, event: str): S = x.with("events", x.events.union(Set(event)))

  // ---------------------------------------------------------------- Results
  // First writer wins. A runner still at its launch gate sees the result and gives up.
  pure def publish(x: S, j: str, st: str): S = {
    val r = job(x, j)
    if (r.dir != DirLive or terminal(r.result)) x
    else setJob(x, j, r.with("result", Done(st)).with("published", Done(st))
      .with("runner", if (r.runner == RGate) RDone else r.runner))
  }

  // The starter of a job without a launch is gone and the grace has passed.
  pure def ownerLost(x: S, j: str): bool = job(x, j).grace and incDead(x, job(x, j).owner)

  // What a reconciling read publishes: a dead pane without a result is lost, and so is a job
  // whose starter died before it launched.
  pure def reconcile(x: S, j: str): S = {
    val r = job(x, j)
    if (r.dir != DirLive or terminal(r.result)) x
    else if (r.launch and not(runnerAlive(r.runner))) publish(x, j, "lost")
    else if (not(r.launch) and ownerLost(x, j)) publish(x, j, "lost")
    else x
  }

  pure def reconcileAll(x: S): S = JOBS.fold(x, (acc, j) => reconcile(acc, j))

  // What a read of a live job reports, after reconciling.
  pure def liveView(x: S, j: str): View = {
    val r = job(x, j)
    if (terminal(r.result)) r.result.statusView()
    else if (r.launch) VStatus("running")
    else VStatus("starting")
  }

  pure def statusView(r: Outcome): View = match r {
    | NoRes => VGone
    | Done(st) => VStatus(st)
  }

  // A job whose directory is gone is served from its removal intent while that holds it.
  pure def intentView(x: S, j: str): View =
    if (intentServes(job(x, j).intent) and terminal(job(x, j).result)) job(x, j).result.statusView()
    else VGone

  // Visible to get(): the directory exists, or the intent serves it.
  pure def visible(x: S, j: str): bool = live(x, j) or intentView(x, j) != VGone

  pure def recordView(x: S, p: str, j: str, v: View, seen: Outcome): S =
    setProc(x, p, proc(x, p).with("viewJob", j).with("view", v).with("viewSeen", seen))

  // ---------------------------------------------------------------- Cleanup
  // initialize(): finish removals whose directory is already renamed or deleted. A removal
  // whose directory still exists is left alone, because its reaper may still be running.
  pure def cleanupJob(x: S, j: str): S = {
    val r = job(x, j)
    val keep = r.dir == DirLive or r.dir == DirNone
    val dir = if (keep) r.dir else DirGone
    val intent = if (keep) r.intent else match r.intent {
      | Pending => Receipt
      | Receipt => Receipt
      | OldReceipt => NoIntent
      | NoIntent => NoIntent
    }
    setJob(x, j, r
      .with("dir", dir)
      .with("intent", intent)
      .with("deletedLive", r.deletedLive or (r.dir == DirLive and dir == DirGone)))
  }

  pure def cleanupAll(x: S): S = JOBS.fold(x, (acc, j) => cleanupJob(acc, j))

  pure def canCleanup(x: S, p: str): bool = isIdle(x, p)

  pure def doCleanup(x: S, p: str): S = cleanupAll(x)

  // ---------------------------------------------------------------- Start
  // Nobody else is starting this job slot. The model names jobs before the code does.
  pure def startingElsewhere(x: S, p: str, j: str): bool =
    PROCS.exists(q =>
      q != p and proc(x, q).up and opOf(x, q).kind == "start" and opOf(x, q).job == j)

  pure def canStartBegin(x: S, p: str, j: str, sess: str): bool = and {
    isIdle(x, p),
    job(x, j).dir == DirNone,
    not(startingElsewhere(x, p, j)),
    canAcquire(x, p, LkSession(sess)),
  }

  // list, prune and the start candidates reconcile every job and run cleanup first.
  pure def doStartBegin(x: S, p: str, j: str, sess: str): S = {
    val x1 = reconcileAll(cleanupAll(x))
    val x2 = setOp(x1, p, IDLE.with("kind", "start").with("job", j).with("sess", sess))
    stage(acquire(x2, p, LkSession(sess)), p, "session")
  }

  pure def canStartLockState(x: S, p: str): bool =
    at(x, p, "start", "session") and canAcquire(x, p, LkState)

  // withLock runs initialize, so cleanup again.
  pure def doStartLockState(x: S, p: str): S =
    stage(acquire(cleanupAll(x), p, LkState), p, "state")

  pure def activeJobs(x: S): int =
    JOBS.filter(k => live(x, k) and not(terminal(job(x, k).result))).size()

  pure def canStartCreate(x: S, p: str): bool = at(x, p, "start", "state")

  // Under Session and State: count unfinished jobs, create the record, give both locks back.
  pure def doStartCreate(x: S, p: str): S = {
    val j = opOf(x, p).job
    if (activeJobs(x) >= LIMIT) finish(x, p).with("refused", x.refused + 1)
    else {
      val x1 = setJob(x, j, NO_JOB
        .with("dir", DirLive)
        .with("session", opOf(x, p).sess)
        .with("owner", me(x, p)))
      val x2 = finish(x1, p)
      setOp(x2, p, opOf(x, p).with("held", []).with("stage", "created"))
    }
  }

  pure def canStartSpawn(x: S, p: str): bool = at(x, p, "start", "created")

  // backend.launch splits a pane and starts the runner, which waits at the launch gate. If the
  // job directory is gone, the runner can't report ready. If the job already has a result or a
  // cancel request, the runner gives up at once. Either way the launch fails and its pane is
  // killed, and the start ends. The caller gets the error instead of a job id, so a finished
  // job is marked notified and never sends a completion notice later (#673).
  pure def doStartSpawn(x: S, p: str): S = {
    val j = opOf(x, p).job
    val r = job(x, j)
    if (r.dir != DirLive) finish(x, p)
    else if (terminal(r.result) or r.cancel)
      finish(setJob(x, j, r
        .with("runner", RDone)
        .with("notified", r.notified or terminal(r.result))), p)
    else stage(setJob(x, j, r.with("runner", RGate).with("pane", true)), p, "spawned")
  }

  pure def canStartWriteLaunch(x: S, p: str): bool = at(x, p, "start", "spawned")

  // launch.json. If the job was cancelled and reaped meanwhile, the starter must not leave
  // its runner behind.
  pure def doStartWriteLaunch(x: S, p: str): S = {
    val j = opOf(x, p).job
    val r = job(x, j)
    if (r.dir == DirLive) stage(setJob(x, j, r.with("launch", true)), p, "launched")
    else finish(setJob(x, j, r
      .with("runner", if (runnerAlive(r.runner)) RDead else r.runner)
      .with("pane", false)), p)
  }

  pure def canStartReady(x: S, p: str): bool = at(x, p, "start", "launched")

  // A result or a cancel request that arrived during launch kills the runner. Its dead pane
  // stays for inspection until a reap closes it (TmuxBackend.kill). Otherwise launch-ready
  // opens the gate and the command starts.
  pure def doStartReady(x: S, p: str): S = {
    val j = opOf(x, p).job
    val r = job(x, j)
    if (terminal(r.result) or r.cancel) {
      val x1 = setJob(x, j, r.with("runner", if (runnerAlive(r.runner)) RDead else r.runner))
      finish(publish(x1, j, "cancelled"), p)
    } else finish(setJob(x, j, r.with("runner", if (r.runner == RGate) RRun else r.runner)), p)
  }

  // ---------------------------------------------------------------- Runner
  pure def canRunnerCrash(x: S, j: str): bool = runnerAlive(job(x, j).runner)

  pure def doRunnerCrash(x: S, j: str): S = setJob(x, j, job(x, j).with("runner", RDead))

  pure def canCmdExit(x: S, j: str, code: int): bool = job(x, j).runner == RRun

  pure def doCmdExit(x: S, j: str, code: int): S = {
    val r = job(x, j)
    setJob(x, j, r.with("runner", RExited(code)).with("naturalExit", not(r.cancel)))
  }

  pure def exitedWith(r: Runner): int = match r {
    | RExited(c) => c
    | _ => 0
  }

  pure def isExited(r: Runner): bool = match r {
    | RExited(_) => true
    | _ => false
  }

  // A cancel request counts only if it came before the command exited on its own.
  pure def runnerStatus(r: Job): str =
    if (r.cancel and not(r.naturalExit)) "cancelled"
    else if (exitedWith(r.runner) == 0) "completed"
    else "failed"

  pure def canRunnerPublish(x: S, j: str): bool = isExited(job(x, j).runner)

  pure def doRunnerPublish(x: S, j: str): S = {
    val x1 = publish(x, j, runnerStatus(job(x, j)))
    val won = not(terminal(job(x, j).result)) and terminal(job(x1, j).result)
    setJob(x1, j, job(x1, j).with("runner", RDone).with("byRunner", won))
  }

  // ---------------------------------------------------------------- Processes
  pure def canCrash(x: S, p: str): bool = proc(x, p).up

  // The process dies with its operation. Its locks stay until someone takes them over.
  // A runner it was still launching sees its starter gone and fails.
  pure def doCrash(x: S, p: str): S = {
    val mine = me(x, p)
    val x1 = setProc(x, p, proc(x, p).with("up", false).with("op", IDLE))
    JOBS.fold(x1, (acc, j) =>
      if (job(acc, j).runner == RGate and job(acc, j).owner == mine) {
        val x2 = publish(acc, j, "failed")
        setJob(x2, j, job(x2, j).with("runner", RDone))
      } else acc)
  }

  pure def canRestart(x: S, p: str): bool = not(proc(x, p).up) and proc(x, p).inc < MAX_INC

  pure def doRestart(x: S, p: str): S =
    setProc(x, p, proc(x, p).with("up", true).with("inc", proc(x, p).inc + 1)
      .with("op", IDLE))

  // ---------------------------------------------------------------- Time
  pure def canGraceElapse(x: S, j: str): bool = and {
    live(x, j),
    not(terminal(job(x, j).result)),
    not(job(x, j).launch),
    not(job(x, j).grace),
    job(x, j).intent == NoIntent,
  }

  pure def doGraceElapse(x: S, j: str): S = setJob(x, j, job(x, j).with("grace", true))

  pure def canReceiptExpire(x: S, j: str): bool = job(x, j).intent == Receipt

  pure def doReceiptExpire(x: S, j: str): S = setJob(x, j, job(x, j).with("intent", OldReceipt))

  // ---------------------------------------------------------------- Read (get, reconciling)
  pure def canReadBegin(x: S, p: str, j: str): bool = isIdle(x, p) and created(x, j)

  // readMetadata. A job without a directory is served from its removal intent.
  pure def doReadBegin(x: S, p: str, j: str): S =
    if (live(x, j))
      setOp(x, p, IDLE
        .with("kind", "read").with("job", j).with("stage", "meta").with("seen", job(x, j).result))
    else recordView(x, p, j, intentView(x, j), job(x, j).result)

  pure def canReadProbe(x: S, p: str): bool = at(x, p, "read", "meta")

  // result.json and launch.json, then the pane probe. A job reaped since readMetadata is
  // reported gone, never as the half-read record.
  pure def doReadProbe(x: S, p: str): S = {
    val o = opOf(x, p)
    val j = o.job
    val r = job(x, j)
    if (r.dir != DirLive) finish(recordView(x, p, j, VGone, o.seen), p)
    else if (terminal(r.result)) finish(recordView(x, p, j, liveView(x, j), o.seen), p)
    else if (r.launch)
      setOp(x, p, o
        .with("stage", "probed")
        .with("cand", if (runnerAlive(r.runner)) "running" else "dead"))
    else {
      val x1 = reconcile(x, j)
      finish(recordView(x1, p, j, liveView(x1, j), o.seen), p)
    }
  }

  pure def canReadEnd(x: S, p: str): bool = at(x, p, "read", "probed")

  // A live pane is running. A dead one is lost, unless a result appeared since the probe.
  // The read reports the durable result, never its own guess.
  pure def doReadEnd(x: S, p: str): S = {
    val o = opOf(x, p)
    val j = o.job
    if (not(live(x, j))) finish(recordView(x, p, j, VGone, o.seen), p)
    else if (o.cand == "running") finish(recordView(x, p, j, VStatus("running"), o.seen), p)
    else {
      val x1 = publish(x, j, "lost")
      finish(recordView(x1, p, j, job(x1, j).result.statusView(), o.seen), p)
    }
  }

  // ---------------------------------------------------------------- Output (under Job)
  pure def canOutputBegin(x: S, p: str, j: str): bool =
    isIdle(x, p) and created(x, j) and canAcquire(x, p, LkJob(j))

  pure def doOutputBegin(x: S, p: str, j: str): S =
    val o = IDLE.with("kind", "output").with("job", j)
    stage(acquire(setOp(x, p, o), p, LkJob(j)), p, "locked")

  pure def canOutputRead(x: S, p: str): bool = at(x, p, "output", "locked")

  // Reading a finished job's output marks it notified and starts its auto-reap clock.
  pure def doOutputRead(x: S, p: str): S = {
    val j = opOf(x, p).job
    if (not(live(x, j))) finish(x, p)
    else {
      val x1 = reconcile(x, j)
      val r = job(x1, j)
      if (terminal(r.result))
        finish(setJob(x1, j, r
          .with("notified", true)
          .with("retrieved", r.retrieved or r.launch)
          .with("retrievals", if (r.launch) r.retrievals + 1 else r.retrievals)), p)
      else finish(x1, p)
    }
  }

  // ---------------------------------------------------------------- Cancel
  pure def canCancelBegin(x: S, p: str, j: str): bool = isIdle(x, p) and created(x, j)

  // get, then cancel-requested. A runner still at its gate sees the marker and gives up.
  // Without a launch there is nothing to signal, so cancel publishes at once.
  pure def doCancelBegin(x: S, p: str, j: str): S = {
    val x1 = reconcile(x, j)
    val r = job(x1, j)
    if (not(live(x1, j)) or terminal(r.result)) x1
    else {
      val x2 = setJob(x1, j, r.with("cancel", true))
      val x3 = if (r.runner == RGate) publish(x2, j, "cancelled") else x2
      if (not(r.launch)) publish(x3, j, "cancelled")
      else setOp(x3, p, IDLE.with("kind", "cancel").with("job", j).with("stage", "marked"))
    }
  }

  pure def canCancelKill(x: S, p: str): bool = at(x, p, "cancel", "marked")

  // SIGTERM, then SIGKILL. A runner whose command already exited publishes what happened.
  // Any other runner ends as cancelled. The dead pane stays until a reap closes it.
  pure def doCancelKill(x: S, p: str): S = {
    val j = opOf(x, p).job
    val r = job(x, j)
    if (terminal(r.result)) finish(x, p)
    else if (isExited(r.runner)) finish(doRunnerPublish(x, j), p)
    else if (runnerAlive(r.runner)) {
      val x1 = publish(x, j, "cancelled")
      finish(setJob(x1, j, job(x1, j).with("runner", RDone)), p)
    } else finish(publish(x, j, "cancelled"), p)
  }

  // ---------------------------------------------------------------- Reap
  //   tool:    Job, check, Retention, intent, rename, delete, drop intent
  //   expired: Session, then the same, only for a retrieved job
  pure def canReapBegin(x: S, p: str, j: str, mode: str): bool = and {
    isIdle(x, p),
    created(x, j),
    MODES.contains(mode),
    if (mode == "tool") not(visible(x, j)) or canAcquire(x, p, LkJob(j))
    else not(live(x, j) and job(x, j).retrieved) or canAcquire(x, p, LkSession(job(x, j).session)),
  }

  pure def doReapBegin(x: S, p: str, j: str, mode: str): S = {
    val o = IDLE.with("kind", "reap").with("job", j).with("mode", mode)
    if (mode == "tool") {
      if (not(visible(x, j))) x
      else stage(acquire(setOp(x, p, o), p, LkJob(j)), p, "job")
    } else {
      if (not(live(x, j) and job(x, j).retrieved)) x
      else {
        val o2 = o.with("mark", job(x, j).retrievals)
        stage(acquire(setOp(x, p, o2), p, LkSession(job(x, j).session)), p, "session")
      }
    }
  }

  pure def canReapLockJob(x: S, p: str): bool =
    at(x, p, "reap", "session") and canAcquire(x, p, LkJob(opOf(x, p).job))

  pure def doReapLockJob(x: S, p: str): S = stage(acquire(x, p, LkJob(opOf(x, p).job)), p, "job")

  // Under Job: the job must be finished, its command gone, and for auto-reap retrieved.
  // A verified intent from a crashed removal is simply finished. Otherwise a live pane refuses
  // the reap, a dead one is closed, recorded in launch.json or not, and Retention is taken for
  // the removal itself.
  pure def canReapCheck(x: S, p: str): bool =
    at(x, p, "reap", "job") and canAcquire(x, p, LkRetention)

  pure def doReapCheck(x: S, p: str): S = {
    val o = opOf(x, p)
    val j = o.job
    val x1 = reconcile(x, j)
    val r = job(x1, j)
    val fast = intentServes(r.intent)
    val ok = and {
      visible(x1, j),
      terminal(r.result),
      // A read since the auto-reap began restarted the clock.
      o.mode == "tool" or (r.retrieved and r.launch and r.retrievals == o.mark),
      fast or not(runnerAlive(r.runner)),
    }
    val restarted = o.mode == "expired" and r.retrievals != o.mark
    if (not(ok)) finish(if (restarted) note(x1, "clockRestarted") else x1, p)
    else {
      val closePane = not(fast)
      val r2 = r.with("decided", true).with("pane", if (closePane) false else r.pane)
      val x2 = setJob(x1, j, r2)
      val x3 = setOp(x2, p, opOf(x2, p).with("fast", fast))
      stage(acquire(x3, p, LkRetention), p, "retention")
    }
  }

  pure def canReapRemove(x: S, p: str): bool = at(x, p, "reap", "retention")

  // store.remove up to its first change: write the intent, or continue a verified one.
  pure def doReapRemove(x: S, p: str): S = {
    val j = opOf(x, p).job
    val r = job(x, j)
    if (not(visible(x, j))) finish(x, p)
    else if (r.intent == Receipt and r.dir != DirLive)
      finish(setJob(x, j, r.with("intent", NoIntent)), p)
    else if (r.intent != Pending)
      stage(setJob(x, j, r.with("intent", Pending)), p, "intent")
    else if (r.dir == DirLive) stage(setJob(x, j, r.with("dir", DirTomb)), p, "tomb")
    else if (r.dir == DirTomb) stage(setJob(x, j, r.with("dir", DirGone)), p, "deleted")
    else finish(setJob(x, j, r.with("intent", NoIntent)), p)
  }

  pure def canReapRename(x: S, p: str): bool = at(x, p, "reap", "intent")

  pure def doReapRename(x: S, p: str): S = {
    val j = opOf(x, p).job
    val r = job(x, j)
    if (r.dir == DirLive) stage(setJob(x, j, r.with("dir", DirTomb)), p, "tomb")
    else stage(x, p, "tomb")
  }

  pure def canReapDelete(x: S, p: str): bool = at(x, p, "reap", "tomb")

  // Cleanup may have deleted the tombstone already. Then only the intent is left.
  pure def doReapDelete(x: S, p: str): S = {
    val j = opOf(x, p).job
    val r = job(x, j)
    if (r.dir == DirTomb) stage(setJob(x, j, r.with("dir", DirGone)), p, "deleted")
    else finish(setJob(x, j, r.with("intent", NoIntent)), p)
  }

  pure def canReapFinish(x: S, p: str): bool = at(x, p, "reap", "deleted")

  pure def doReapFinish(x: S, p: str): S = {
    val j = opOf(x, p).job
    finish(setJob(x, j, job(x, j).with("intent", NoIntent)), p)
  }
}
