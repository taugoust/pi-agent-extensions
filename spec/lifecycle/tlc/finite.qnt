// Finite exhaustive slices. Core lifecycle effects are shared with simulation.
// This envelope adds dispatch receipts, batches, RPC handling and stable-content notices.
module finite {
  import state.* from "../state"
  import queries.* from "../queries"
  import attempts.* from "../attempts"
  import goals.* from "../goals"
  import worktrees.* from "../worktrees"
  import jobs.* from "../jobs"
  import recovery.* from "../recovery"
  import userControls.* from "../userControls"

  const SLICE: int
  const REFERENCE: bool
  const PLANT: str

  type Model = {
    s: S, pc: int, last: str, actor: str, recovering: bool,
    fence: bool, inspected: bool, batch: int, reported: Set[str], absent: Set[str],
    registered: Set[str],
    launching: Set[AttemptId],
    waiting: bool, waitingContent: int, notice: bool, noticeContent: int,
    deliveryBit: bool, wakeBit: bool,
    hung: Set[AttemptId], rpc: AttemptId -> str, timedOut: Set[AttemptId],
    prepareRefused: Set[AttemptId], jobTarget: AttemptId -> str,
    rpcRunnerGeneration: Set[AttemptId],
    watchStop: Set[str], watchHung: Set[str], jobReapRefused: Set[str],
    watchStopped: Set[str], watchReleased: Set[str], runnerAlive: Set[str],
    runnerCancelled: Set[str], runnerGeneration: Set[str],
    runnerOwned: Set[str], runnerOldOwned: Set[str],
    watchReleaseReported: Set[str], orphanWatchReleased: Set[str],
  }
  var m: Model
  val s = m.s
  val pc = m.pc
  val last = m.last
  val actor = m.actor
  val recovering = m.recovering

  type Seed = { s: S, valid: bool }
  pure def seedAdvance(before: Seed, guard: bool, after: S): Seed =
    { s: after, valid: before.valid and guard }
  // Focused #628 configuration. Every step is shared and guarded. Non-terminal Goal/watch
  // resume combinations are excluded explicitly and tracked in #630.
  // Top-level aliases preserve sharing during Quint's TLA+ translation. The nested Seed
  // record chain duplicated work in the compiler. Every effect and guard is still shared.
  pure val terminalSeedId = ("t1", 1)
  pure val terminalState0 = initialState
  pure val terminalState1 = doCreate(terminalState0)
  pure val terminalState2 = doWriteIntent(terminalState1)
  pure val terminalState3 = doLaunch(terminalState2, "t1", Root)
  pure val terminalState4 = doPrepareDone(terminalState3, "w1")
  pure val terminalState5 = doCommit(terminalState4, terminalSeedId)
  pure val terminalState6 = doReleaseGate(terminalState5, terminalSeedId)
  pure val terminalState7 = doFirstPrompt(terminalState6, terminalSeedId)
  pure val terminalState8 = doCommitLaunch(terminalState7)
  pure val terminalState9 = doJobStart(terminalState8, "j1", ByAttempt(terminalSeedId))
  pure val terminalState10 = doJobOutput(terminalState9, "j1")
  pure val terminalState11 = doWatch(terminalState10, "j1")
  pure val terminalState12 = doPause(terminalState11)
  pure val terminalState13 = doClear(terminalState12)
  pure val terminalWatchSeed = { s: terminalState13, valid: and {
    canCreate(terminalState0), canStart(terminalState1),
    canLaunch(terminalState2, "t1", Root), canPrepareDone(terminalState3, "w1"),
    canCommit(terminalState4, terminalSeedId), canReleaseGate(terminalState5, terminalSeedId),
    canFirstPrompt(terminalState6, terminalSeedId), canCommitLaunch(terminalState7),
    canJobStart(terminalState8, "j1", ByAttempt(terminalSeedId)),
    canJobOutput(terminalState9, "j1"), canWatch(terminalState10, "j1"),
    canPause(terminalState11), canClear(terminalState12),
  } }
  pure val terminalSeedTrace = List("init", "create", "startIntent", "launch", "prepare",
    "commit", "releaseGate", "firstPrompt", "commitGoal", "startOwnedJob", "output", "watch",
    "pause", "clear")
  val seedTrace = if (SLICE == 12) terminalSeedTrace else List("init")
  val seedValid = SLICE != 12 or terminalWatchSeed.valid

  action init = m' = {
    s: if (SLICE == 12) terminalWatchSeed.s else initialState,
    pc: 0, last: "init", actor: "setup", recovering: false,
    fence: false, inspected: false, batch: 0, reported: Set(),
    absent: if (SLICE == 12) Set("w2") else TREES, registered: Set(),
    launching: Set(), waiting: false, waitingContent: 0,
    notice: false, noticeContent: -1, deliveryBit: false, wakeBit: false,
    hung: Set(), rpc: Map(), timedOut: Set(), prepareRefused: Set(),
    jobTarget: Map(), rpcRunnerGeneration: Set(),
    watchStop: Set(), watchHung: Set(), jobReapRefused: Set(),
    watchStopped: Set(), watchReleased: Set(),
    runnerAlive: if (SLICE == 12) Set("j1") else Set(),
    runnerOwned: if (SLICE == 12) Set("j1") else Set(), runnerOldOwned: Set(),
    runnerCancelled: Set(), runnerGeneration: Set(), watchReleaseReported: Set(),
    orphanWatchReleased: Set(),
  }

  pure def remove(rpc: AttemptId -> str, id: AttemptId): AttemptId -> str =
    rpc.keys().exclude(Set(id)).mapBy(key => rpc.get(key))

  // Preserve physical absence independently of ownership release and registry provenance.
  pure def absentAfter(before: Model, after: Model): Set[str] = TREES.filter(w =>
    if (Set(NoTree, Removed, Forgotten).contains(tree(after.s, w).phase)) true
    else if (Set(Ready, Removing).contains(tree(after.s, w).phase)) false
    else before.absent.contains(w))

  // Path absence and Git registration are independent evidence. A worktree add registers
  // while preparing, and removal clears registration only after Git removal completes.
  pure def registeredAfter(before: Model, after: Model): Set[str] = TREES.filter(w =>
    if (tree(before.s, w).phase == NoTree and tree(after.s, w).phase == Preparing) true
    else if (tree(before.s, w).phase == Preparing and tree(after.s, w).phase == NoTree) false
    else if (tree(before.s, w).phase == Removing and tree(after.s, w).phase == Removed) false
    else before.registered.contains(w))

  // Native launch.rec stays launching until initial dispatch is confirmed. A graceful-exit
  // RPC during startup does not turn it into a confirmed launch. No prompt is redispatched.
  pure def launchingAfter(before: Model, after: Model): Set[AttemptId] =
    after.s.attempts.keys().filter(id => att(after.s, id).proc and
      ((before.launching.contains(id) and phaseOf(after.s, id) != Running) or
        (phaseOf(before.s, id) == Pending and phaseOf(after.s, id) == Starting)))

  action change(name: str, who: str, after: Model): bool =
    m' = after.with("last", name).with("actor", who)
      .with("absent", absentAfter(m, after)).with("registered", registeredAfter(m, after))
      .with("launching", launchingAfter(m, after))
      .with("runnerAlive", after.runnerAlive.union(JOBS.filter(j =>
        s.watches.get(j).phase == NoWatch and after.s.watches.get(j).phase == Watching)))
      .with("runnerOwned", after.runnerOwned.union(JOBS.filter(j =>
        s.watches.get(j).phase == NoWatch and after.s.watches.get(j).phase == Watching)))

  action setupMove(i: int, name: str, guard: bool, after: S): bool = all {
    not(m.recovering), not(hungLive), pc == i, guard,
    change(name, "setup", m.with("s", after).with("pc", i + 1)),
  }

  action intentPrefix = all { SLICE == 0, any {
    setupMove(0, "create", canCreate(s), doCreate(s)),
    setupMove(1, "startIntent", canStart(s), doWriteIntent(s)),
  } }

  // Reachable setup may witness a cooperative exit or a process crash. This is not a
  // main user force-stop capability and is never a recovery edge.
  pure def witnessedStop(x: S, id: AttemptId): S =
    if (phaseOf(x, id) == Pending) doAbandon(x, id)
    else doObserveDeath(doCrash(x, id), id)

  // A completed public cancel includes the worker RPC, its process exit and death observation.
  pure def cancelledStop(x: S, id: AttemptId): S =
    doObserveDeath(doCrash(doCancel(x, id), id), id)

  action workerPrefix = {
    val a = ("t3", 1)
    val a2 = ("t3", 2)
    all { Set(1, 2, 3, 4, 5, 6, 8).contains(SLICE), any {
      setupMove(0, "launch", canLaunch(s, "t3", Root), doLaunch(s, "t3", Root)),
      setupMove(1, "prepare", canPrepareDone(s, "w2"), doPrepareDone(s, "w2")),
      setupMove(2, "commit", canCommit(s, a), doCommit(s, a)),
      setupMove(3, "releaseGate", canReleaseGate(s, a), doReleaseGate(s, a)),
      setupMove(4, "firstPrompt", canFirstPrompt(s, a), doFirstPrompt(s, a)),
      all { Set(1, 3, 8).contains(SLICE),
        setupMove(5, "settle", canSettleWith(s, a), doSettle(s, a, Partial)) },
      all { SLICE == 2, any {
        setupMove(5, "cancelAndExitFirst", canCancel(s, a), cancelledStop(s, a)),
        setupMove(6, "reapFirst", canReapBy(s, a), doReap(s, a)),
        setupMove(7, "promptNewAttempt", canLaunch(s, "t3", Root), doLaunch(s, "t3", Root)),
        setupMove(8, "commitResumed", canCommit(s, a2), doCommit(s, a2)),
        setupMove(9, "releaseResumed", canReleaseGate(s, a2), doReleaseGate(s, a2)),
        setupMove(10, "firstPromptResumed", canFirstPrompt(s, a2), doFirstPrompt(s, a2)),
        setupMove(11, "cancelAndExitSecond", canCancel(s, a2), cancelledStop(s, a2)),
        setupMove(12, "reapSecond", canReapBy(s, a2), doReap(s, a2)),
        setupMove(13, "removeStart", canRemoveStart(s, "w2"), doRemoveStart(s, "w2")),
        setupMove(14, "removeDone", canRemoveDone(s, "w2"), doRemoveDone(s, "w2")),
      } },
      all { SLICE == 4, any {
        setupMove(5, "edit", canEdit(s, a), doEdit(s, a)),
        setupMove(6, "commitWork", canCommitWork(s, a), doCommitWork(s, a)),
        setupMove(7, "editAgain", canEdit(s, a), doEdit(s, a)),
        setupMove(8, "secondCommit", canCommitWork(s, a), doCommitWork(s, a)),
        setupMove(9, "dirtyAtCommitBound", canEdit(s, a), doEdit(s, a)),
        setupMove(10, "stopDirty", canUserStop(s, a), witnessedStop(s, a)),
      } },
      all { SLICE == 5, any {
        setupMove(5, "startOwnedJob", canJobStart(s, "j1", ByAttempt(a)),
          doJobStart(s, "j1", ByAttempt(a))),
        setupMove(6, "output", canJobOutput(s, "j1"), doJobOutput(s, "j1")),
        setupMove(7, "outputSecond", canJobOutput(s, "j1"), doJobOutput(s, "j1")),
        setupMove(8, "outputAtBound", canJobOutput(s, "j1"), doJobOutput(s, "j1")),
        setupMove(9, "watch", canWatch(s, "j1"), doWatch(s, "j1")),
        setupMove(10, "question", canRequest(s, a, "question"), doRequest(s, a, "question")),
        setupMove(11, "rootJob", canJobStart(s, "j2", Root), doJobStart(s, "j2", Root)),
      } },
    } }
  }

  action lockCrash = all { SLICE == 6, any {
    setupMove(1, "parentCrashUnderLock", s.up, s.with("up", false)),
    setupMove(2, "restart", not(s.up), restart(s)),
    setupMove(3, "secondParentCrash", s.up, s.with("up", false)),
    setupMove(4, "restartAtEpochBound", not(s.up), restart(s)),
  } }

  action goalPrefix = {
    val c = ("t1", 1)
    val b = ("t2", 1)
    all { Set(7, 9, 10).contains(SLICE), any {
      setupMove(0, "create", canCreate(s), doCreate(s)),
      setupMove(1, "startIntent", canStart(s), doWriteIntent(s)),
      setupMove(2, "launch", canLaunch(s, "t1", Root), doLaunch(s, "t1", Root)),
      setupMove(3, "prepare", canPrepareDone(s, "w1"), doPrepareDone(s, "w1")),
      setupMove(4, "commit", canCommit(s, c), doCommit(s, c)),
      setupMove(5, "releaseGate", canReleaseGate(s, c), doReleaseGate(s, c)),
      setupMove(6, "firstPrompt", canFirstPrompt(s, c), doFirstPrompt(s, c)),
      setupMove(7, "commitGoal", canCommitLaunch(s), doCommitLaunch(s)),
      all { SLICE == 10, setupMove(8, "activeGoalWait", canWait(s), doWait(s)) },
      all { SLICE == 9, any {
        setupMove(8, "edit", canEdit(s, c), doEdit(s, c)),
        setupMove(9, "commitWork", canCommitWork(s, c), doCommitWork(s, c)),
        setupMove(10, "openPr", canOpenPr(s, "p1"), doOpenPr(s, "p1")),
        setupMove(11, "green", canCiGreen(s, "p1"), doCiGreen(s, "p1")),
        setupMove(12, "merge", canMergePr(s, "p1"), doMergePr(s, "p1")),
        setupMove(13, "markComplete", canMarkComplete(s, "w1"), doMarkComplete(s, "w1")),
        setupMove(14, "editNewWork", canEdit(s, c), doEdit(s, c)),
        setupMove(15, "unmergedAtCommitBound", canCommitWork(s, c), doCommitWork(s, c)),
        setupMove(16, "dirtyCompletedUnmerged", canEdit(s, c), doEdit(s, c)),
        setupMove(17, "stopCompletedUnmerged", canUserStop(s, c), witnessedStop(s, c)),
      } },
      all { SLICE == 7, any {
        setupMove(8, "borrow", canLaunch(s, "t2", ByAttempt(c)),
          doLaunch(s, "t2", ByAttempt(c))),
        setupMove(9, "commitBorrower", canCommit(s, b), doCommit(s, b)),
        setupMove(10, "releaseBorrower", canReleaseGate(s, b), doReleaseGate(s, b)),
        setupMove(11, "promptBorrower", canFirstPrompt(s, b), doFirstPrompt(s, b)),
      } },
    } }
  }

  action envelopePrefix = all { not(m.recovering), any {
    all { SLICE == 1, pc == 6,
      change("receiptUndecided", "setup", m.with("fence", true).with("pc", 7)) },
    all { SLICE == 2, pc == 15,
      change("oldBatchRoot", "setup", m.with("batch", 1).with("pc", 16)) },
    all { SLICE == 3, pc == 6,
      change("wait", "setup", m.with("waiting", true).with("pc", 7)) },
  } }
  action rootWatchPrefix = all { SLICE == 11, any {
    setupMove(0, "rootJob", canJobStart(s, "j2", Root), doJobStart(s, "j2", Root)),
    setupMove(1, "rootOutput", canJobOutput(s, "j2"), doJobOutput(s, "j2")),
    setupMove(2, "rootWatch", canWatch(s, "j2"), doWatch(s, "j2")),
  } }
  action setup = any {
    intentPrefix, workerPrefix, lockCrash, goalPrefix, envelopePrefix, rootWatchPrefix,
  }

  // A hang is an environment edge, including while a user RPC is pending. It is never a
  // recovery edge. Responsiveness is per exact attempt and never restored by wishful polling.
  action hangFor(id: AttemptId): bool = all {
    known(s, id), att(s, id).proc, not(m.hung.contains(id)),
    change("hang", "environment", m.with("hung", m.hung.union(Set(id)))),
  }
  action hang = { nondet id = ATTEMPT_IDS.oneOf() hangFor(id) }
  // Focused scenario seam for a verified owner-process crash. The ordinary graph keeps its
  // declared hang prefix; cleanup still requires observe-death and exact owner evidence.
  action crashOwnerFor(id: AttemptId): bool = all {
    known(s, id), att(s, id).proc,
    change("ownerProcessCrash", "environment", m.with("s", doCrash(s, id))),
  }
  val hungLive = m.hung.exists(id => att(s, id).proc)
  val unresponsiveDescendant = m.hung.exists(child => att(s, child).proc
    and match att(s, child).owner {
      | Root => false
      | ByAttempt(owner) => att(s, owner).proc and m.hung.contains(owner)
    })
  pure def activeWatch(x: Model, j: str): bool =
    x.s.watches.get(j).phase == Watching and not(x.watchStopped.contains(j))
  val hungWatchLive = JOBS.exists(j =>
    activeWatch(m, j) and m.runnerAlive.contains(j) and m.watchHung.contains(j))
  val responsive = not(hungLive) and not(hungWatchLive)
  pure val WATCH_IDS = if (SLICE == 11) Set("j2")
    else if (Set(5, 12).contains(SLICE)) Set("j1") else Set()
  val watchTargets = JOBS.forall(j =>
    (s.watches.get(j).phase == Watching or m.runnerAlive.contains(j))
      implies WATCH_IDS.contains(j))

  action hangWatchFor(j: str): bool = all {
    m.runnerAlive.contains(j), not(m.watchHung.contains(j)),
    change("watchRunnerHang", "environment", m.with("watchHung", m.watchHung.union(Set(j)))),
  }
  action hangWatch = { nondet j = WATCH_IDS.oneOf() hangWatchFor(j) }
  // Only a runner processing an initiated .stop is an expanded user-command continuation.
  // Ordinary polling and spontaneous completion are not recovery edges.
  action watchResponse(j: str): bool = all {
    m.watchStop.contains(j), not(m.watchHung.contains(j)), m.runnerAlive.contains(j),
    activeWatch(m, j),
    // due() handles .stop before reading bytes. This is STOPPED, not drained/completed.
    change("watchStopConfirmed", "watch-response",
      m.with("watchStopped", m.watchStopped.union(Set(j)))),
  }
  pure def watchOwnerResponsive(x: Model, j: str): bool = match job(x.s, j).owner {
    | Root => x.s.up
    | ByAttempt(id) => att(x.s, id).proc and not(x.hung.contains(id))
  }
  action watchSupervisor(j: str): bool = all {
    m.watchStop.contains(j), activeWatch(m, j), not(m.runnerAlive.contains(j)),
    m.runnerCancelled.contains(j), watchOwnerResponsive(m, j),
    // recover()/ensureRunner allocates a NEW authenticated daemon. It never revives the
    // old hung process. Generation is a freshness quotient. Old cancellation names its ID.
    change("watchSupervisorReplacement", "watch-response",
      m.with("runnerAlive", m.runnerAlive.union(Set(j)))
        .with("watchHung", m.watchHung.exclude(Set(j)))
        .with("runnerOwned", m.runnerOwned.union(Set(j)))
        .with("runnerOldOwned", if (m.runnerOwned.contains(j))
          m.runnerOldOwned.union(Set(j)) else m.runnerOldOwned)
        .with("runnerGeneration", if (m.runnerGeneration.contains(j))
          m.runnerGeneration.exclude(Set(j)) else m.runnerGeneration.union(Set(j)))),
  }
  action watchResponses = {
    nondet j = WATCH_IDS.oneOf()
    any { watchResponse(j), watchSupervisor(j) }
  }
  action idleRunnerExit(j: str): bool = all {
    m.runnerAlive.contains(j), not(m.watchHung.contains(j)), not(activeWatch(m, j)),
    change("idleWatchRunnerExit", "environment",
      m.with("runnerAlive", m.runnerAlive.exclude(Set(j)))),
  }
  action idleRunnerExits = { nondet j = WATCH_IDS.oneOf() idleRunnerExit(j) }
  pure def watchPollReady(x: Model, j: str): bool =
    x.runnerAlive.contains(j) and not(x.watchStop.contains(j))
      and not(x.watchHung.contains(j)) and activeWatch(x, j)
  action watchPoll = {
    nondet j = WATCH_IDS.oneOf()
    all { watchPollReady(m, j), any {
      all { canScan(s, j), change("watchPollScan", "environment", m.with("s", doScan(s, j))) },
      all { canWatchDone(s, j), change("watchPollDone", "environment",
        m.with("s", doWatchDone(s, j))) },
    } }
  }
  pure def ownedWatchesSettled(x: Model, id: AttemptId): bool = JOBS.forall(j =>
    job(x.s, j).owner != ByAttempt(id) or not(activeWatch(x, j)))

  // The frozen shared type has no Stopped watch variant. Keep the actual unread cursor and
  // stopped record in the envelope instead of forging WatchDone/scanned=log during reap.
  pure def reapJobState(x: Model, j: str): Model = {
    val after = doJobReap(x.s, j)
    val preserved = if (x.watchStopped.contains(j))
      after.with("watches", after.watches.set(j, x.s.watches.get(j))) else after
    x.with("s", preserved).with("watchReleased", x.watchReleased.union(Set(j)))
  }
  pure def reapWorkerState(x: Model, id: AttemptId): Model = {
    val after = doReap(x.s, id)
    val owned = JOBS.filter(j => job(x.s, j).owner == ByAttempt(id))
    val preserved = after.with("watches", JOBS.mapBy(j =>
      if (x.s.watches.get(j).phase == Watching) x.s.watches.get(j)
      else after.watches.get(j)))
    x.with("s", preserved).with("watchReleased", x.watchReleased.union(
      owned.filter(j => not(activeWatch(x, j)))))
  }
  pure def ownedProjection(x: Model): S = x.s.with("watches", JOBS.mapBy(j =>
    if (x.watchStopped.contains(j) and x.watchReleased.contains(j)
      and not(x.runnerAlive.contains(j)))
      x.s.watches.get(j).with("phase", NoWatch)
    else x.s.watches.get(j)))
  val pendingDescendant = s.attempts.keys().exists(id =>
    phaseOf(s, id) == Pending and not(att(s, id).proc) and match att(s, id).owner {
      | Root => false
      | ByAttempt(_) => true
    })
  // Every potential RPC target in this prefix, not every inactive domain element. The
  // invariant below fails if a future prefix or command introduces an omitted target.
  pure val RPC_IDS =
    if (SLICE == 7) Set(("t1", 1), ("t2", 1))
    else if (Set(9, 10, 12).contains(SLICE)) Set(("t1", 1))
    else if (SLICE == 2) Set(("t3", 1), ("t3", 2))
    else Set(("t3", 1))
  pure val JOB_RPC_KINDS =
    Set("jobCancel", "jobObserve", "jobReap", "jobUnwatch", "daemonCancel",
      "daemonReapOld", "daemonReapCurrent")
  val rpcTargets = s.attempts.keys().forall(id =>
      att(s, id).proc implies RPC_IDS.contains(id))
    and m.rpc.keys().forall(id => RPC_IDS.contains(id)
    and (JOB_RPC_KINDS.contains(m.rpc.get(id)) == m.jobTarget.keys().contains(id)))
    and m.jobTarget.keys().forall(id => m.rpc.keys().contains(id)
      and JOBS.contains(m.jobTarget.get(id))
      and job(s, m.jobTarget.get(id)).owner == ByAttempt(id))

  action userMove(name: str, guard: bool, after: S): bool = all {
    guard, change(name, "user", m.with("s", after).with("recovering", true)),
  }
  // Existing cancelGroup -> failLaunch -> stopFailedStartup uses exact PID/token even if
  // startup RPC hangs. It is not the missing force-stop for an already-confirmed worker.
  pure def rootControls(x: S, id: AttemptId): bool = x.up and match att(x, id).owner {
    | Root => true
    | ByAttempt(owner) => known(x, owner) and
      (isStopped(x, owner) or (x.goal.recorded == owner._2 and
        x.goal.status != GoalActive and Set(Idle, Stopping).contains(phaseOf(x, owner))))
  }

  action cancelLaunchingFor(id: AttemptId): bool = all {
    s.up, m.launching.contains(id), att(s, id).owner == Root, att(s, id).proc,
    change("cancelLaunchingRoot", "user", finishRpc(m.with("s", doLaunchFail(s, id)), id)
      .with("recovering", true)),
  }

  action observeDeathFor(id: AttemptId): bool = all {
    rootControls(s, id), known(s, id), not(att(s, id).proc),
    Set(Starting, Running, Idle, Stopping).contains(phaseOf(s, id)),
    change("observeDeath", "user", finishRpc(m.with("s", doObserveDeath(s, id)), id)
      .with("recovering", true)),
  }
  action reapFor(id: AttemptId): bool = all {
    canReap(s, id), rootControls(s, id),
    change("reap", "user", reapWorkerState(m, id).with("recovering", true)),
  }
  action retainFor(w: str): bool = all {
    canUserReleaseTree(s, w),
    change("retainForUser", "user", m.with("recovering", true)
      .with("s", if (PLANT == "retention-release") s else doUserReleaseTree(s, w))
      .with("reported", if (PLANT == "retention-report") m.reported
        else m.reported.union(Set(w)))),
  }

  action userAttempt = {
    nondet id = ATTEMPT_IDS.oneOf()
    any {
      cancelLaunchingFor(id),
      userMove("abandon", canAbandon(s, id) and att(s, id).owner == Root,
        doAbandon(s, id)),
      userMove("cancelPendingDescendant", PLANT != "pending-cancel"
        and s.up and known(s, id) and phaseOf(s, id) == Pending
        and not(att(s, id).proc) and parentTask(id._1) != ""
        and match att(s, id).owner {
          | Root => false
          | ByAttempt(owner) => known(s, owner) and not(att(s, owner).proc)
        }, doAbandon(s, id)),
      observeDeathFor(id),
      reapFor(id),
    }
  }
  action userTree = {
    nondet w = TREES.oneOf()
    any {
      userMove("takeOver", canTakeOver(s, w), doTakeOver(s, w)),
      userMove("rollback", canRollback(s, w), doRollback(s, w)),
      userMove("removeDone", canRemoveDone(s, w), doRemoveDone(s, w)),
      retainFor(w),
    }
  }
  action rootDaemonControl(j: str): bool = all {
    s.up, job(s, j).owner == Root,
    any {
      all { m.watchStop.contains(j), activeWatch(m, j), m.runnerAlive.contains(j),
        not(m.runnerOldOwned.contains(j)),
        change("cancelKnownRootDaemon", "user",
          m.with("runnerAlive", m.runnerAlive.exclude(Set(j)))
            .with("runnerCancelled", m.runnerCancelled.union(Set(j)))
            .with("recovering", true)) },
      all { m.runnerOwned.contains(j), not(m.runnerAlive.contains(j)),
        not(m.runnerOldOwned.contains(j)),
        change("reapCancelledRootDaemon", "user",
          m.with("runnerOwned", m.runnerOwned.exclude(Set(j))).with("recovering", true)) },
      all { m.runnerOldOwned.contains(j),
        change("reapOldRootDaemon", "user",
          m.with("runnerOldOwned", m.runnerOldOwned.exclude(Set(j)))
            .with("recovering", true)) },
      all { not(activeWatch(m, j)),
        m.runnerOwned.contains(j) or m.runnerOldOwned.contains(j),
        // Existing own-session cancel/reap of each known infrastructure ID. No active
        // watch remains, so recover() cannot allocate another daemon during this cleanup.
        change("reapIdleRootDaemons", "user",
          m.with("runnerAlive", m.runnerAlive.exclude(Set(j)))
            .with("runnerOwned", m.runnerOwned.exclude(Set(j)))
            .with("runnerOldOwned", m.runnerOldOwned.exclude(Set(j)))
            .with("recovering", true)) },
    },
  }
  action unwatchRootFor(j: str): bool = all {
    s.up, job(s, j).owner == Root, jobTerminal(job(s, j).phase), activeWatch(m, j),
    not(m.watchStop.contains(j)), change("unwatchRequested", "user",
      m.with("watchStop", m.watchStop.union(Set(j))).with("recovering", true)),
  }
  action userJob = {
    nondet j = JOBS.oneOf()
    all { job(s, j).owner == Root, any {
      rootDaemonControl(j),
      userMove("cancelJob", canJobCancel(s, j), doJobCancel(s, j)),
      userMove("observeJob", canJobNotify(s, j), doJobNotify(s, j)),
      all { canJobReap(s, j), not(activeWatch(m, j)),
        change("reapJob", "user", reapJobState(m, j).with("recovering", true)) },
      unwatchRootFor(j),
    } }
  }

  // Human dashboard jobs controls use the directly owned worker's authenticated jobs RPC.
  // They do not execute in the root background-job service or require an LLM turn.
  action requestJobRpcFor(id: AttemptId, j: str, kind: str): bool = all {
    s.up, known(s, id), att(s, id).owner == Root, att(s, id).proc,
    job(s, j).owner == ByAttempt(id), not(m.rpc.keys().contains(id)),
    not(m.timedOut.contains(id)),
    any {
      all { kind == "jobCancel", job(s, j).phase == JobRunning },
      all { kind == "daemonCancel", m.watchStop.contains(j), m.runnerAlive.contains(j),
        activeWatch(m, j), not(m.runnerOldOwned.contains(j)) },
      all { kind == "daemonReapOld", m.runnerOldOwned.contains(j) },
      all { kind == "daemonReapCurrent", m.runnerOwned.contains(j),
        not(m.runnerAlive.contains(j)), not(m.runnerOldOwned.contains(j)) },
      all { kind == "jobObserve", Set(JobFinished, JobCancelled).contains(job(s, j).phase),
        not(job(s, j).notified) },
      all { kind == "jobReap", Set(JobFinished, JobCancelled).contains(job(s, j).phase),
        job(s, j).notified,
        not(m.jobReapRefused.contains(j)) or not(activeWatch(m, j)) },
      all { kind == "jobUnwatch", activeWatch(m, j),
        jobTerminal(job(s, j).phase), not(m.watchStop.contains(j)) },
    },
    change("requestJobsRpc", "user", m.with("rpc", m.rpc.put(id, kind))
      .with("jobTarget", m.jobTarget.put(id, j))
      .with("rpcRunnerGeneration", if (kind == "daemonReapCurrent"
        and m.runnerGeneration.contains(j)) m.rpcRunnerGeneration.union(Set(id))
        else m.rpcRunnerGeneration.exclude(Set(id))).with("recovering", true)),
  }
  action requestJobRpc = {
    nondet id = RPC_IDS.oneOf()
    nondet j = JOBS.oneOf()
    nondet kind = JOB_RPC_KINDS.oneOf()
    requestJobRpcFor(id, j, kind)
  }
  pure def finishRpc(x: Model, id: AttemptId): Model =
    x.with("rpc", x.rpc.remove(id)).with("jobTarget", x.jobTarget.remove(id))
      .with("rpcRunnerGeneration", x.rpcRunnerGeneration.exclude(Set(id)))

  pure def rpcResponseReady(x: Model, id: AttemptId): bool =
    x.rpc.keys().contains(id) and not(x.hung.contains(id)) and att(x.s, id).proc

  action handleJobRpc(id: AttemptId): bool = {
    val j = if (m.jobTarget.keys().contains(id)) m.jobTarget.get(id) else "j1"
    all { rpcResponseReady(m, id), m.jobTarget.keys().contains(id), any {
        all { m.rpc.get(id) == "daemonCancel",
          change("knownDaemonCancelResponse", "rpc-response", finishRpc(
            m.with("runnerAlive", m.runnerAlive.exclude(Set(j)))
              .with("runnerCancelled", m.runnerCancelled.union(Set(j))), id)) },
        all { m.rpc.get(id) == "daemonReapCurrent",
          change("cancelledDaemonReapResponse", "rpc-response", finishRpc(
            if (m.rpcRunnerGeneration.contains(id) == m.runnerGeneration.contains(j))
              m.with("runnerOwned", m.runnerOwned.exclude(Set(j)))
            else m.with("runnerOldOwned", m.runnerOldOwned.exclude(Set(j))), id)) },
        all { m.rpc.get(id) == "daemonReapOld",
          change("oldDaemonReapResponse", "rpc-response", finishRpc(
            m.with("runnerOldOwned", m.runnerOldOwned.exclude(Set(j))), id)) },
        all { m.rpc.get(id) == "jobCancel",
          change("jobCancelResponse", "rpc-response",
            finishRpc(m.with("s", doJobCancel(s, j)), id)) },
        all { m.rpc.get(id) == "jobObserve",
          change("jobObservedResponse", "rpc-response",
            finishRpc(m.with("s", doJobNotify(s, j)), id)) },
        all { m.rpc.get(id) == "jobUnwatch",
          change("unwatchStoppingResponse", "rpc-response",
            finishRpc(m.with("watchStop", m.watchStop.union(Set(j))), id)) },
        all { m.rpc.get(id) == "jobReap", not(activeWatch(m, j)),
          change("jobReapResponse", "rpc-response", finishRpc(reapJobState(m, j), id)) },
        all { m.rpc.get(id) == "jobReap", activeWatch(m, j),
          change("jobReapRefused", "rpc-response",
            finishRpc(m.with("jobReapRefused", m.jobReapRefused.union(Set(j))), id)) },
      },
    }
  }

  pure def exitReady(x: Model, id: AttemptId): bool = and {
    Set(Starting, Idle).contains(phaseOf(x.s, id)), requestsOf(x.s, id) == Set(),
    children(x.s, id).forall(child => isStopped(x.s, child)),
    JOBS.forall(j => job(x.s, j).owner != ByAttempt(id) or
      (job(x.s, j).phase != JobRunning and not(activeWatch(x, j)))),
  }
  // Existing stopIdleWatchRunners performs bounded host cancellation once records are
  // terminal. A hung daemon AFTER its last record stopped is not an obstruction.
  pure def beginExit(x: Model, id: AttemptId): Model =
    x.with("s", setAttempt(x.s, id, att(x.s, id).with("phase", Stopping)))
      .with("rpc", x.rpc.set(id, "exit"))
      .with("runnerAlive", x.runnerAlive.filter(j => job(x.s, j).owner != ByAttempt(id)))
      .with("runnerOwned", x.runnerOwned.filter(j => job(x.s, j).owner != ByAttempt(id)))
      .with("runnerOldOwned", x.runnerOldOwned.filter(j => job(x.s, j).owner != ByAttempt(id)))
  action requestRpcFor(id: AttemptId, kind: str): bool =
    all { s.up, known(s, id), att(s, id).proc,
      not(m.rpc.keys().contains(id)),
      not(m.timedOut.contains(id)),
      any {
        all { kind == "cancel", phaseOf(s, id) == Running or
          (phaseOf(s, id) == Idle and
            (requestsOf(s, id) != Set() or jobsBusy(s, ByAttempt(id)))),
          change("requestCancel", "user", m.with("recovering", true)
            .with("rpc", m.rpc.put(id, "cancel"))) },
        all { kind == "prepare", rootControls(s, id),
          Set(Starting, Idle).contains(phaseOf(s, id)),
          requestsOf(s, id) == Set(),
          // Public reap always makes a fresh authenticated status RPC. An earlier
          // refusal cannot suppress a later retry that times out after a new hang.
          change("requestPrepareReap", "user", m.with("recovering", true)
            .with("rpc", m.rpc.put(id, "prepare"))) },
      },
    }
  action requestRpc = {
    nondet id = RPC_IDS.oneOf()
    nondet kind = Set("cancel", "prepare").oneOf()
    requestRpcFor(id, kind)
  }
  // A responsive coordinator's own manager can also issue its child's cancel RPC.
  action requestDirectCancelFor(id: AttemptId): bool = all {
    known(s, id), att(s, id).proc, match att(s, id).owner {
      | Root => false
      | ByAttempt(owner) => known(s, owner) and att(s, owner).proc
        and not(m.hung.contains(owner))
    },
    not(m.rpc.keys().contains(id)), not(m.timedOut.contains(id)),
    phaseOf(s, id) == Running or
      (phaseOf(s, id) == Idle and
        (requestsOf(s, id) != Set() or jobsBusy(s, ByAttempt(id)))),
    change("requestDirectOwnerCancel", "user",
      m.with("recovering", true).with("rpc", m.rpc.put(id, "cancel"))),
  }

  action requestDirectCancel = {
    nondet id = RPC_IDS.oneOf()
    requestDirectCancelFor(id)
  }
  action directOwnerReapFor(id: AttemptId): bool = all {
    match att(s, id).owner {
      | Root => false
      | ByAttempt(owner) => known(s, owner) and att(s, owner).proc
        and not(m.hung.contains(owner))
    },
    canReap(s, id), ownedWatchesSettled(m, id),
    change("directOwnerReap", "user", reapWorkerState(m, id).with("recovering", true)),
  }
  action directOwnerReap = {
    nondet id = ATTEMPT_IDS.oneOf()
    directOwnerReapFor(id)
  }

  // These are ONLY completions of an initiated user RPC. In the graph they are the expanded
  // user-command macro. FairRPC separately checks per-worker responsiveness, not user fairness.
  pure def exitState(x: Model, id: AttemptId): Model = {
    val after = x.with("s", doCrash(x.s, id))
    // A successful exit response follows the owner's actual session_shutdown cleanup. The
    // manager consumes the daemon cancellation result, settles the watch and reaps its daemon.
    // Preserve the raw watch cursor and unread log. Filesystem/effect ordering stays in probes.
    val owned = JOBS.filter(j => job(x.s, j).owner == ByAttempt(id)
      and (activeWatch(x, j) or x.runnerOwned.contains(j) or x.runnerOldOwned.contains(j)))
    after.with("runnerAlive", x.runnerAlive.filter(j => job(x.s, j).owner != ByAttempt(id)))
      .with("runnerOwned", x.runnerOwned.filter(j => job(x.s, j).owner != ByAttempt(id)))
      .with("runnerOldOwned", x.runnerOldOwned.filter(j => job(x.s, j).owner != ByAttempt(id)))
      .with("watchStopped", x.watchStopped.union(owned.filter(j => activeWatch(x, j))))
      .with("watchReleased", x.watchReleased.union(owned))
      .with("watchStop", x.watchStop.exclude(owned))
  }

  // Assigned Goal cancellation pauses the Goal before the manager exits its coordinator.
  pure def cancelledRunState(x: S, id: AttemptId): S = {
    val stopped = doCancel(x, id)
    if (isCoordinator(id._1) and x.goal.recorded == id._2 and x.goal.status == GoalActive)
      doPause(stopped)
    else stopped
  }

  action handleRpc(id: AttemptId): bool = all {
    rpcResponseReady(m, id),
    any {
      handleJobRpc(id),
      // The public manager first stops the run, then asks this same Pi to exit (#907).
      // Keep that exit pending until its own response. Job controls cannot use a dead endpoint.
      all { m.rpc.get(id) == "cancel",
        change("cancelResponse", "rpc-response", m.with("s", cancelledRunState(s, id))
          .with("rpc", m.rpc.put(id, "cancel-exit"))) },
      all { m.rpc.get(id) == "cancel-exit",
        change("cancelExitResponse", "rpc-response", finishRpc(exitState(m, id), id)) },
      all { m.rpc.get(id) == "prepare", exitReady(m, id),
        change("prepareReapResponse", "rpc-response", beginExit(m, id)) },
      all { m.rpc.get(id) == "prepare", not(exitReady(m, id)),
        change("prepareReapRefused", "rpc-response", m.with("rpc", m.rpc.remove(id))
          .with("prepareRefused", m.prepareRefused.union(Set(id)))) },

      all { m.rpc.get(id) == "exit",
        change("exitResponse", "rpc-response", finishRpc(exitState(m, id), id)) },
    },
  }
  action rpcResponses = { nondet id = RPC_IDS.oneOf() handleRpc(id) }
  action rpcTimeoutFor(id: AttemptId): bool = all {
    m.rpc.keys().contains(id), m.hung.contains(id),
    change("rpcTimeoutRefused", "rpc-response", finishRpc(m, id)
      .with("timedOut", m.timedOut.union(Set(id)))),
  }
  action rpcTimeout = { nondet id = RPC_IDS.oneOf() rpcTimeoutFor(id) }
  val forceStopEnabled = PLANT != "force-stop"
  action forceStopFor(id: AttemptId): bool = all {
    forceStopEnabled, m.timedOut.contains(id), canUserStop(s, id),
    att(s, id).proc, known(s, id),
    change("verifiedTimedOutStop", "user",
      finishRpc(m.with("s", doUserStop(s, id)), id)
      .with("recovering", true)),
  }
  action forceStop = { nondet id = ATTEMPT_IDS.oneOf() forceStopFor(id) }

  pure def orphanWatchOwnerGone(x: Model, j: str): bool = match job(x.s, j).owner {
    | Root => false
    | ByAttempt(id) => known(x.s, id) and isStopped(x.s, id) and not(att(x.s, id).proc)
      and x.s.attempts.keys().forall(other =>
        other._1 != id._1 or not(att(x.s, other).proc))
  }
  action releaseOrphanWatch(j: str): bool = all {
    PLANT != "orphan-watch", orphanWatchOwnerGone(m, j),
    s.watches.get(j).phase != NoWatch or m.runnerOwned.contains(j)
      or m.runnerOldOwned.contains(j),
    m.runnerOwned.contains(j) or m.runnerOldOwned.contains(j)
      or m.runnerCancelled.contains(j),
    // Successful dead-owner cleanup represents exact session/process evidence, cancellation
    // receipt and terminal settlement. It preserves the raw cursor and never scans to the end.
    change("candidateReleaseOrphanWatch", "user",
      m.with("runnerAlive", m.runnerAlive.exclude(Set(j)))
        .with("runnerOwned", m.runnerOwned.exclude(Set(j)))
        .with("runnerOldOwned", m.runnerOldOwned.exclude(Set(j)))
        .with("watchStopped", if (activeWatch(m, j)) m.watchStopped.union(Set(j))
          else m.watchStopped)
        .with("watchReleased", m.watchReleased.union(Set(j)))
        .with("orphanWatchReleased", m.orphanWatchReleased.union(Set(j)))
        .with("watchReleaseReported", m.watchReleaseReported.union(Set(j)))
        .with("recovering", true)),
  }
  action orphanWatchCleanup = { nondet j = WATCH_IDS.oneOf() releaseOrphanWatch(j) }
  val terminalGoalOrphan = goalFinal(s) and s.goal.recorded > 0
    and (not(att(s, recordedAttempt(s)).proc) or
      (m.rpc.keys().contains(recordedAttempt(s)) and
        m.rpc.get(recordedAttempt(s)) == "exit"))
    and JOBS.exists(j =>
      job(s, j).owner == ByAttempt(recordedAttempt(s)) and activeWatch(m, j))

  val resumeAvailable = not(m.fence and att(s, ("t3", 1)).proc)
    or (REFERENCE and PLANT != "receipt")
  val reapAvailable = m.batch == 0 or tree(s, "w2").creator == m.batch
    or (PLANT != "batch" and m.absent.contains("w2")
      and not(m.registered.contains("w2")))
  val controls = resumeAvailable and reapAvailable
  // exitGoalWorker is an existing authenticated Goal control. It can stop the paused owner
  // without making its manifestless pending descendants controllable by the root (#626).
  action requestGoalExit = {
    val id = recordedAttempt(s)
    all { s.goal.recorded > 0, s.goal.status != GoalActive,
      canRequestExit(s, id), not(m.rpc.keys().contains(id)), not(m.timedOut.contains(id)),
      change("requestGoalExit", "user", m.with("s", doRequestExit(s, id))
        .with("rpc", m.rpc.put(id, "exit")).with("recovering", true)) }
  }

  val goalPauseReady = canPause(s) and
    (not(m.hung.contains(recordedAttempt(s))) or not(att(s, recordedAttempt(s)).proc))
  action envelopeUser = any {
    userMove("pause", goalPauseReady, doPause(s)),
    userMove("clear", canClear(s), doClear(s)),
    userMove("reconcile", canReconcile(s), doReconcile(s)),
    userMove("restart", not(s.up) and s.epoch < MAX_EPOCH, restart(s)),
    userMove("candidateAbortUnallocated", REFERENCE and PLANT != "start-intent"
      and s.goal.intent != NoIntent and not(known(s, ("t1", 1))), doReconcile(s)),
    all { m.fence, isStopped(s, ("t3", 1)),
      change("releaseStoppedReceipt", "user", m.with("fence", false)) },
    all { m.fence, REFERENCE, PLANT != "receipt", not(m.inspected),
      change("candidateInspectReceipt", "user", m.with("inspected", true)) },
    all { m.batch > 0, s.up, not(hasLiveAttempt(s, "t3")),
      change("forceReapBatch", "user", m.with("batch", 0).with("recovering", true)) },
    all { m.batch > 0, reapAvailable, s.up, not(hasLiveAttempt(s, "t3")),
      change("reapBatch", "user", m.with("batch", 0).with("recovering", true)) },
  }
  action user = any {
    userAttempt, userTree, userJob, requestRpc, requestJobRpc, requestDirectCancel,
    directOwnerReap, requestGoalExit, rpcResponses, rpcTimeout, forceStop,
    orphanWatchCleanup, envelopeUser,
  }

  val ordinaryWaiting = SLICE == 3 and m.waiting and phaseOf(s, ("t3", 1)) == Idle
  action internalWake = all {
    ordinaryWaiting, att(s, ("t3", 1)).proc, not(m.recovering),
    change("internalWakeSameContent", "internal", m.with("wakeBit", not(m.wakeBit))
      .with("notice", if (PLANT == "notifications") false else m.notice)),
  }
  action semanticWaitingChange = all {
    SLICE == 3, ordinaryWaiting, m.waitingContent == 0,
    change("semanticWaitingChange", "environment", m.with("waitingContent", 1)
      .with("notice", false)),
  }
  action sendNotice = all {
    ordinaryWaiting or (SLICE == 8 and phaseOf(s, ("t3", 1)) == Idle),
    (not(m.notice) or m.noticeContent != m.waitingContent), not(m.recovering),
    change("notify", "internal", m.with("notice", true)
      .with("noticeContent", m.waitingContent).with("deliveryBit", not(m.deliveryBit))),
  }
  // Every responsive command burst has a strictly decreasing nonnegative rank. Unwatch
  // enables a stop-file response. Prepare and cancel each enable an exit response.
  val responseRank = m.rpc.keys().fold(0, (total, id) => total +
      (if (Set("prepare", "cancel").contains(m.rpc.get(id))) 3
        else if (Set("exit", "cancel-exit", "jobUnwatch", "daemonCancel")
          .contains(m.rpc.get(id))) 2 else 1))
    + JOBS.fold(0, (total, j) => total +
      (if (m.watchStop.contains(j) and activeWatch(m, j))
        (if (m.runnerAlive.contains(j)) 1 else 2) else 0))
  val continuation = Set("rpc-response", "watch-response").contains(actor)

  action step = any {
    setup, hang, hangWatch, user, watchResponses, watchPoll, idleRunnerExits,
    internalWake, semanticWaitingChange, sendNotice,
  }
  val strictClean = clean(ownedProjection(m)) and not(m.fence) and m.batch == 0
    and m.rpc.keys() == Set() and m.runnerAlive == Set()
    and m.runnerOwned == Set() and m.runnerOldOwned == Set()
    and m.orphanWatchReleased.forall(j => m.watchReleaseReported.contains(j))
    and TREES.forall(w =>
      (tree(s, w).phase == Retained or
        (tree(s, w).phase == Forgotten and tree(s, w).branch)) implies m.reported.contains(w))

  val coverage =
    if (SLICE == 0) pc == 2 and s.goal.intent == LaunchIntent(1)
    else if (SLICE == 1) pc == 7 and m.fence and att(s, ("t3", 1)).proc
    else if (SLICE == 2) pc == 16 and m.batch == 1 and latest(s, "t3") == 2
      and tree(s, "w2").phase == Removed and tree(s, "w2").creator == 2
    else if (SLICE == 3) pc == 7 and ordinaryWaiting
    else if (SLICE == 4) pc == 11 and tree(s, "w2").dirty
      and tree(s, "w2").tip == MAX_COMMIT and phaseOf(s, ("t3", 1)) == Stopped
    else if (SLICE == 5) pc == 12 and job(s, "j1").log == MAX_LOG
      and s.watches.get("j1").phase == Watching and s.requests.size() == 1
    else if (SLICE == 6) pc == 5 and s.epoch == MAX_EPOCH
      and tree(s, "w2").phase == Preparing and tree(s, "w2").lock == HeldBy(1)
    else if (SLICE == 7) pc == 12 and phaseOf(s, ("t2", 1)) == Running
      and tree(s, "w1").attached.size() == 2
    else if (SLICE == 8) pc == 6 and phaseOf(s, ("t3", 1)) == Idle
    else if (SLICE == 9) pc == 18 and tree(s, "w1").completed and tree(s, "w1").dirty
      and tree(s, "w1").tip == MAX_COMMIT and not(branchMerged(s, "w1"))
    else if (SLICE == 10) pc == 9 and s.goal.waiting and not(m.notice)
    else if (SLICE == 11) pc == 3 and activeWatch(m, "j2") and job(s, "j2").owner == Root
    else goalFinal(s) and activeWatch(m, "j1") and s.goal.recorded == 1
}
