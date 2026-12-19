// The reference model of the subagent, Goal, worktree and job lifecycle (issue #362).
//
// One state variable holds everything (state.qnt). Each step is one guarded move from
// attempts.qnt, goals.qnt, worktrees.qnt or jobs.qnt, or something the environment does: a
// worker or the parent crashes, the parent restarts, a PR merges, CI turns green.
//
// Checks:
//   invariants   safety rules that must hold in every reachable state (`safety`)
//   recoverable  the recovery procedure gets out of every reachable state (`recoverable`)
//   witnesses    each `w_` invariant is expected to FAIL, which proves its state is reachable
module lifecycle {
  import state.* from "./state"
  import queries.* from "./queries"
  import attempts.* from "./attempts"
  import goals.* from "./goals"
  import worktrees.* from "./worktrees"
  import jobs.* from "./jobs"
  import recovery.* from "./recovery"

  var s: S
  // The last move, for witnesses and for reading traces.
  var last: str

  pure val OWNERS: Set[Owner] = Set(Root).union(ATTEMPT_IDS.map(a => ByAttempt(a)))
  pure val OUTCOMES = SETTLED_OUTCOMES

  action init = all { s' = initialState, last' = "init" }

  action move(name: str, guard: bool, after: S): bool = all { guard, s' = after, last' = name }

  // ---------------------------------------------------------------- Environment
  action parentCrash = move("parentCrash", s.up, s.with("up", false))

  action parentRestart =
    move("parentRestart", not(s.up) and s.epoch < MAX_EPOCH,
      s.with("up", true).with("epoch", s.epoch + 1))

  action workerCrash = {
    nondet a = ATTEMPT_IDS.oneOf()
    move("workerCrash", canCrash(s, a), doCrash(s, a))
  }

  action ciGreen = { nondet p = PRS.oneOf() move("ciGreen", canCiGreen(s, p), doCiGreen(s, p)) }

  action mergePr = { nondet p = PRS.oneOf() move("mergePr", canMergePr(s, p), doMergePr(s, p)) }

  action closePr = { nondet p = PRS.oneOf() move("closePr", canClosePr(s, p), doClosePr(s, p)) }

  action environment = any { parentCrash, parentRestart, workerCrash, ciGreen, mergePr, closePr }

  // ---------------------------------------------------------------- Attempts
  action launch = {
    nondet t = TASKS.oneOf()
    nondet o = OWNERS.oneOf()
    move("launch", canLaunch(s, t, o), doLaunch(s, t, o))
  }

  action autoReapMove = {
    nondet a = ATTEMPT_IDS.oneOf()
    any {
      move("autoReap", canAutoReap(s, a), doAutoReap(s, a)),
      move("autoReap", canAutoReapDescendant(s, a), doAutoReap(s, a)),
    }
  }

  action attemptMove = {
    nondet a = ATTEMPT_IDS.oneOf()
    nondet o = OUTCOMES.oneOf()
    nondet k = REQUEST_KINDS.oneOf()
    any {
      move("commit", canCommit(s, a), doCommit(s, a)),
      move("releaseGate", canReleaseGate(s, a), doReleaseGate(s, a)),
      move("firstPrompt", canFirstPrompt(s, a), doFirstPrompt(s, a)),
      move("launchFail", canLaunchFail(s, a), doLaunchFail(s, a)),
      move("abandon", canAbandon(s, a), doAbandon(s, a)),
      move("settle", canSettleWith(s, a), doSettle(s, a, o)),
      move("prompt", canPrompt(s, a), doPrompt(s, a)),
      move("cancel", canCancel(s, a), doCancel(s, a)),
      move("verify", canVerify(s, a), doVerify(s, a)),
      move("requestExit", canRequestExit(s, a), doRequestExit(s, a)),
      move("seal", canSeal(s, a), doSeal(s, a)),
      move("observeDeath", canObserveDeath(s, a), doObserveDeath(s, a)),
      move("reap", canReapBy(s, a), doReap(s, a)),
      move("notify", canNotify(s, a), doNotify(s, a)),
      move("request", canRequest(s, a, k), doRequest(s, a, k)),
      move("reply", canReply(s, a, k), doReply(s, a, k)),
      move("edit", canEdit(s, a), doEdit(s, a)),
      move("commitWork", canCommitWork(s, a), doCommitWork(s, a)),
    }
  }

  // ---------------------------------------------------------------- Goal
  action goalMove = {
    nondet p = PRS.oneOf()
    any {
      move("goalCreate", canCreate(s), doCreate(s)),
      move("goalStart", canStart(s), doWriteIntent(s)),
      move("goalResume", canResume(s), doWriteIntent(s)),
      move("goalCommitLaunch", canCommitLaunch(s), doCommitLaunch(s)),
      move("goalReconcile", canReconcile(s), doReconcile(s)),
      move("goalResumeLive", canResumeLive(s), doResumeLive(s)),
      move("goalPause", canPause(s), doPause(s)),
      move("goalLimit", canLimit(s), doLimit(s)),
      move("goalProgress", canProgress(s), doProgress(s)),
      move("goalWait", canWait(s), doWait(s)),
      move("goalWake", canWake(s), doWake(s)),
      move("goalBlock", canBlock(s), doBlock(s)),
      move("goalComplete", canComplete(s), doComplete(s)),
      move("goalRecordPr", canRecordPr(s, p), doRecordPr(s, p)),
      move("goalDropPr", canDropPr(s, p), doDropPr(s, p)),
      move("goalUserComplete", canUserComplete(s), doUserComplete(s)),
      move("goalClear", canClear(s), doClear(s)),
    }
  }

  // ---------------------------------------------------------------- Worktrees and PRs
  action treeMove = {
    nondet w = TREES.oneOf()
    nondet p = PRS.oneOf()
    any {
      move("takeOver", canTakeOver(s, w), doTakeOver(s, w)),
      move("prepareDone", canPrepareDone(s, w), doPrepareDone(s, w)),
      move("rollback", canRollback(s, w), doRollback(s, w)),
      move("removeStart", canRemoveStart(s, w), doRemoveStart(s, w)),
      move("removeDone", canRemoveDone(s, w), doRemoveDone(s, w)),
      move("markComplete", canMarkComplete(s, w), doMarkComplete(s, w)),
      move("deleteBranch", canDeleteBranch(s, w), doDeleteBranch(s, w)),
      move("forget", canForget(s, w), doForget(s, w)),
      move("openPr", canOpenPr(s, p), doOpenPr(s, p)),
      move("pushPr", canPushPr(s, p), doPushPr(s, p)),
    }
  }

  // ---------------------------------------------------------------- Jobs
  action jobMove = {
    nondet j = JOBS.oneOf()
    nondet o = OWNERS.oneOf()
    any {
      move("jobStart", canJobStart(s, j, o), doJobStart(s, j, o)),
      move("jobOutput", canJobOutput(s, j), doJobOutput(s, j)),
      move("jobQuiet", canJobQuiet(s, j), doJobQuiet(s, j)),
      move("jobCpu", canJobCpu(s, j), doJobCpu(s, j)),
      move("jobUnknown", canJobUnknown(s, j), doJobUnknown(s, j)),
      move("jobStallNotify", canJobStallNotify(s, j), doJobStallNotify(s, j)),
      move("jobFinish", canJobFinish(s, j), doJobFinish(s, j)),
      move("jobCancel", canJobCancel(s, j), doJobCancel(s, j)),
      move("jobNotify", canJobNotify(s, j), doJobNotify(s, j)),
      move("jobReap", canJobReap(s, j), doJobReap(s, j)),
      move("watch", canWatch(s, j), doWatch(s, j)),
      move("scan", canScan(s, j), doScan(s, j)),
      move("watchDone", canWatchDone(s, j), doWatchDone(s, j)),
    }
  }

  action step = any { environment, launch, attemptMove, autoReapMove, goalMove, treeMove, jobMove }

  // Focused steps for differential testing (diff/). Each leaves out the moves its adapter
  // can't replay, so its traces spend their length on the part under test.
  action treeStep = any { environment, launch, attemptMove, goalMove, treeMove }
  action goalStep = any { environment, launch, attemptMove, goalMove, treeMove }
  // A launched worker needs its tree prepared before it can start.
  action prepareMove = {
    nondet w = TREES.oneOf()
    move("prepareDone", canPrepareDone(s, w), doPrepareDone(s, w))
  }
  action workerSteps = any { launch, prepareMove, attemptMove }
  action jobStep = any { parentCrash, parentRestart, workerCrash, workerSteps, jobMove }
  action attemptStep = any { parentCrash, parentRestart, workerCrash, workerSteps }

  // A Goal-focused step: only the coordinator task, no clear or user complete, so traces spend
  // their length on launches, resumes, failures and completion.
  action coordinatorLaunch = move("launch", canLaunch(s, "t1", Root), doLaunch(s, "t1", Root))

  action coordinatorMove = {
    nondet n = 1.to(MAX_ATTEMPT).oneOf()
    nondet o = OUTCOMES.oneOf()
    val a = ("t1", n)
    any {
      move("commit", canCommit(s, a), doCommit(s, a)),
      move("releaseGate", canReleaseGate(s, a), doReleaseGate(s, a)),
      move("firstPrompt", canFirstPrompt(s, a), doFirstPrompt(s, a)),
      move("launchFail", canLaunchFail(s, a), doLaunchFail(s, a)),
      move("abandon", canAbandon(s, a), doAbandon(s, a)),
      move("settle", canSettleWith(s, a), doSettle(s, a, o)),
      move("requestExit", canRequestExit(s, a), doRequestExit(s, a)),
      move("seal", canSeal(s, a), doSeal(s, a)),
      move("observeDeath", canObserveDeath(s, a), doObserveDeath(s, a)),
      move("reap", canReapBy(s, a), doReap(s, a)),
      move("workerCrash", canCrash(s, a), doCrash(s, a)),
    }
  }

  action goalRunMove = {
    nondet p = PRS.oneOf()
    any {
      move("goalCreate", canCreate(s), doCreate(s)),
      move("goalStart", canStart(s), doWriteIntent(s)),
      move("goalResume", canResume(s), doWriteIntent(s)),
      move("goalCommitLaunch", canCommitLaunch(s), doCommitLaunch(s)),
      move("goalReconcile", canReconcile(s), doReconcile(s)),
      move("goalResumeLive", canResumeLive(s), doResumeLive(s)),
      move("goalPause", canPause(s), doPause(s)),
      move("goalLimit", canLimit(s), doLimit(s)),
      move("goalProgress", canProgress(s), doProgress(s)),
      move("goalWait", canWait(s), doWait(s)),
      move("goalWake", canWake(s), doWake(s)),
      move("goalBlock", canBlock(s), doBlock(s)),
      move("goalComplete", canComplete(s), doComplete(s)),
      move("goalRecordPr", canRecordPr(s, p), doRecordPr(s, p)),
    }
  }

  action preflightStart = move("goalPreflightStart", canPreflightStart(s), doPreflightStart(s))
  action preflightNoEffect = move("preflightNoEffect", canNoEffect(s), doNoEffect(s))
  action goalFocus = any {
    coordinatorLaunch,
    prepareMove,
    coordinatorMove,
    goalRunMove,
    preflightStart,
    preflightNoEffect,
  }
  action goalFocusCrash = any { parentCrash, parentRestart, goalFocus }

  // The attempts adapter replays one real worker per step, so its traces must be short and
  // deep. The simulator picks uniformly among enabled moves, and in attemptStep a parent crash
  // is almost always enabled: it uses up every epoch early and the parent stays down. This step
  // acts only on the latest attempt of t3, the one task the attempt steps can launch. The parent
  // crashes at most once, while the second attempt idles. Only the first attempt's worker
  // crashes, and only after it was prompted again, so a trace still reaches prompts and resume.
  // A run raises one request at a time, because a scripted turn blocks on its first one. Moves
  // the headless harness has no counterpart for are left out: abandon and launch failure (a
  // launch records and starts in one call), idle decisions (headless workers have no pane
  // input), verification gates, and tree edits.
  action attemptStepFocus = {
    nondet a = Set(("t3", latest(s, "t3"))).oneOf()
    nondet o = OUTCOMES.oneOf()
    nondet k = Set("guidance", "question").oneOf()
    any {
      move("parentCrash", s.up and s.epoch == 1 and a._2 == 2 and phaseOf(s, a) == Idle,
        s.with("up", false)),
      move("parentRestart", not(s.up) and s.epoch < MAX_EPOCH,
        s.with("up", true).with("epoch", s.epoch + 1)),
      move("workerCrash", canCrash(s, a) and a._2 == 1 and att(s, a).runNo >= 2, doCrash(s, a)),
      move("launch", canLaunch(s, "t3", Root), doLaunch(s, "t3", Root)),
      move("prepareDone", canPrepareDone(s, "w2"), doPrepareDone(s, "w2")),
      move("commit", canCommit(s, a), doCommit(s, a)),
      move("releaseGate", canReleaseGate(s, a), doReleaseGate(s, a)),
      move("firstPrompt", canFirstPrompt(s, a), doFirstPrompt(s, a)),
      move("settle", canSettleWith(s, a), doSettle(s, a, o)),
      move("prompt", canPrompt(s, a), doPrompt(s, a)),
      move("cancel", canCancel(s, a), doCancel(s, a)),
      move("requestExit", canRequestExit(s, a), doRequestExit(s, a)),
      move("seal", canSeal(s, a), doSeal(s, a)),
      move("observeDeath", canObserveDeath(s, a), doObserveDeath(s, a)),
      move("reap", canReapBy(s, a), doReap(s, a)),
      move("notify", canNotify(s, a), doNotify(s, a)),
      move("request", canRequest(s, a, k) and requestsOf(s, a) == Set(), doRequest(s, a, k)),
      move("reply", canReply(s, a, k), doReply(s, a, k)),
    }
  }

  // Runs that wait on a request until a cancel ends them: attemptStepFocus without replies,
  // crashes or exits. With a request open, only a cancel can move the attempt on.
  action attemptStepCancel = {
    nondet a = Set(("t3", latest(s, "t3"))).oneOf()
    nondet o = OUTCOMES.oneOf()
    nondet k = Set("guidance", "question").oneOf()
    any {
      move("launch", canLaunch(s, "t3", Root), doLaunch(s, "t3", Root)),
      move("prepareDone", canPrepareDone(s, "w2"), doPrepareDone(s, "w2")),
      move("commit", canCommit(s, a), doCommit(s, a)),
      move("releaseGate", canReleaseGate(s, a), doReleaseGate(s, a)),
      move("firstPrompt", canFirstPrompt(s, a), doFirstPrompt(s, a)),
      move("settle", canSettleWith(s, a), doSettle(s, a, o)),
      move("prompt", canPrompt(s, a), doPrompt(s, a)),
      move("cancel", canCancel(s, a), doCancel(s, a)),
      move("notify", canNotify(s, a), doNotify(s, a)),
      move("request", canRequest(s, a, k) and requestsOf(s, a) == Set(), doRequest(s, a, k)),
    }
  }

  // A run ended by a cancel, then a prompted run cut short by a crash. No settle, so only a
  // cancel ends a run, and only the first run raises requests, so the crash can come right
  // after the prompt. The crashed run must show as lost, not as the cancelled one (#380).
  action attemptStepCancelCrash = {
    nondet a = Set(("t3", latest(s, "t3"))).oneOf()
    nondet k = Set("guidance", "question").oneOf()
    any {
      move("launch", canLaunch(s, "t3", Root), doLaunch(s, "t3", Root)),
      move("prepareDone", canPrepareDone(s, "w2"), doPrepareDone(s, "w2")),
      move("commit", canCommit(s, a), doCommit(s, a)),
      move("releaseGate", canReleaseGate(s, a), doReleaseGate(s, a)),
      move("firstPrompt", canFirstPrompt(s, a), doFirstPrompt(s, a)),
      move("prompt", canPrompt(s, a), doPrompt(s, a)),
      move("cancel", canCancel(s, a), doCancel(s, a)),
      move("request", canRequest(s, a, k) and att(s, a).runNo == 1 and requestsOf(s, a) == Set(),
        doRequest(s, a, k)),
      move("workerCrash", canCrash(s, a) and att(s, a).runNo >= 2, doCrash(s, a)),
      move("observeDeath", canObserveDeath(s, a), doObserveDeath(s, a)),
    }
  }

  // The same without crashes, for longer traces that reach deeper states.
  action prEvents = any { ciGreen, mergePr, closePr }
  action treeStepCalm = any { prEvents, launch, attemptMove, goalMove, treeMove }
  action goalStepCalm = any { prEvents, launch, attemptMove, goalMove, treeMove }
  action jobStepCalm = any { workerSteps, jobMove }
  action attemptStepCalm = any { workerSteps }

  // ================================================================ Safety
  // Attempts ---------------------------------------------------------------
  // The manager never believes a worker is gone while its process exists.
  val noFalseDeath = s.attempts.keys().forall(a => isStopped(s, a) implies not(att(s, a).proc))

  // A process exists only in a phase that expects one.
  val processHasPhase = s.attempts.keys().forall(a =>
    att(s, a).proc implies Set(Starting, Running, Idle, Stopping).contains(phaseOf(s, a)))

  // One task never has two workers, and only its latest attempt is live.
  val oneLiveAttemptPerTask =
    TASKS.forall(t => attemptsOf(s, t).filter(a => isLive(s, a)).size() <= 1)

  val liveIsLatest = s.attempts.keys().forall(a => isLive(s, a) implies isCurrent(s, a))

  // Nothing is reaped while one of its children isn't.
  val noOrphans = s.attempts.keys().forall(a =>
    phaseOf(s, a) == Reaped implies children(s, a).forall(c => phaseOf(s, c) == Reaped))

  // A live child's owner is live or the root session.
  val childrenHaveOwners = s.attempts.keys().forall(c => match att(s, c).owner {
    | Root => true
    | ByAttempt(p) => isLive(s, c) and phaseOf(s, c) != Pending implies known(s, p)
  })

  // A request exists only in the phase that raised it: guidance and questions during a turn,
  // idle decisions while idle. Stopping or dying ends it.
  val requestsNeedRun = s.requests.forall(r => phaseOf(s, r._1) == requestPhase(r._2))

  // Notification and verification never point at a run that didn't happen.
  val perRunMarks = s.attempts.keys().forall(a =>
    att(s, a).notified <= att(s, a).runNo and att(s, a).verified <= att(s, a).runNo)

  // An attempt whose launch gate never opened did nothing and has no outcome but NoEffect.
  val noEffectMeansNoGate = s.attempts.keys().forall(a =>
    att(s, a).outcome == NoEffect implies not(att(s, a).gate) and att(s, a).runNo == 0)

  // Goal --------------------------------------------------------------------
  // Every live coordinator is the one its Goal records or is launching. None runs untracked.
  val noUntrackedCoordinator =
    attemptsOf(s, "t1").forall(a => isLive(s, a) implies goalHolds(s, a) or goalFinal(s))

  // Only an active Goal has a coordinator running a turn for it.
  val runningMeansActive = coordinatorRunning(s) implies s.goal.status == GoalActive

  val activeHasAttempt = s.goal.status == GoalActive implies s.goal.recorded > 0

  // A Goal completes through its gates unless the user overrides them.
  val completeHasGates = s.goal.status == GoalComplete and not(s.goal.override)
    implies s.goal.tasksDone and prsMerged(s)

  val finalHasNoIntent = goalFinal(s) implies s.goal.intent == NoIntent

  // Worktrees ---------------------------------------------------------------
  // A tree is removed only clean, with nothing attached.
  val removedClean = TREES.forall(w => Set(Removing, Removed, Forgotten).contains(tree(s, w).phase)
    implies not(tree(s, w).dirty) and tree(s, w).attached == Set())

  // A started worker always has its checkout.
  val workersHaveTrees = s.attempts.keys().forall(a =>
    Set(Starting, Running, Idle, Stopping).contains(phaseOf(s, a))
      implies tree(s, treeOf(a._1)).phase == Ready)

  // Only unreaped attempts are attached.
  val attachedAreUnreaped = TREES.forall(w =>
    tree(s, w).attached.forall(a => known(s, a) and phaseOf(s, a) != Reaped))

  // A deleted branch lost no commit: every commit it had is in a merged PR.
  val noLostCommits = TREES.forall(w =>
    not(tree(s, w).branch) and tree(s, w).tip > 0 implies branchMerged(s, w))

  // A lock never names an epoch that hasn't happened.
  val locksFromPast = TREES.forall(w => match tree(s, w).lock {
    | Free => true
    | HeldBy(e) => e <= s.epoch
  })

  // Jobs --------------------------------------------------------------------
  // No running job outlives the worker that owns it.
  val jobsHaveOwners = JOBS.forall(j =>
    job(s, j).phase == JobRunning implies match job(s, j).owner {
    | Root => true
    | ByAttempt(a) => isLive(s, a)
  })

  // A finished watch read the whole log.
  val watchesDrained = JOBS.forall(j =>
    s.watches.get(j).phase == WatchDone implies s.watches.get(j).scanned == job(s, j).log)

  // This checks the two-step, bottom-up autoReap-only closure without enumerating whole states.
  // Every stopped, Goal-released attempt with a settled tree and an available completion must
  // be reaped by the closure.
  val autoReapProgress = ATTEMPT_IDS.forall(a => {
    val ownerCompletion = match att(s, a).owner {
      | Root => att(s, a).notified == att(s, a).runNo
      | ByAttempt(p) =>
        att(s, a).notified == att(s, a).runNo or
        (phaseOf(s, p) == Stopped and att(s, p).notified == att(s, p).runNo)
    }
    val settled = children(s, a).forall(c => Set(Stopped, Reaped).contains(phaseOf(s, c)))
    if (phaseOf(s, a) == Stopped and goalLeft(s, a) and ownerCompletion and settled)
      autoReapClosureCanReap(s, a)
    else true
  })

  val progressObservationsBounded = JOBS.forall(j =>
    job(s, j).quiet >= 0 and job(s, j).quiet <= 2)

  val safety = and {
    progressObservationsBounded,
    noFalseDeath, processHasPhase, oneLiveAttemptPerTask, liveIsLatest, noOrphans,
    childrenHaveOwners, requestsNeedRun, perRunMarks, noEffectMeansNoGate,
    noUntrackedCoordinator, runningMeansActive, activeHasAttempt, completeHasGates,
    finalHasNoIntent, removedClean, workersHaveTrees, attachedAreUnreaped, noLostCommits,
    locksFromPast, jobsHaveOwners, watchesDrained,
  }

  // ================================================================ Recoverability
  val recoverable = clean(recover(s))

  // ================================================================ Witnesses
  // Each must be violated by some run. A witness that holds forever means a move or state
  // became unreachable, usually because a guard got too strict.
  val w_goalCompleted = not(s.goal.status == GoalComplete and not(s.goal.override))
  val w_secondCoordinator = not(phaseOf(s, ("t1", 2)) == Running and s.goal.recorded == 2)
  val w_borrowerRunning = not(phaseOf(s, ("t2", 1)) == Running)
  val w_resumedWorker = not(phaseOf(s, ("t3", 2)) == Running)
  // A run after the first one cut short by a crash. The worker settled an earlier run.
  val w_laterRunLost =
    not(s.attempts.keys().exists(a => att(s, a).outcome == Lost and att(s, a).runNo >= 2))
  val w_crashReaped =
    not(s.attempts.keys().exists(a => phaseOf(s, a) == Reaped and not(att(s, a).sealed)))
  val w_sealedReaped =
    not(s.attempts.keys().exists(a => phaseOf(s, a) == Reaped and att(s, a).sealed))
  val w_noEffect = not(s.attempts.keys().exists(a => att(s, a).outcome == NoEffect))
  val w_acceptedDelivery = not(s.attempts.keys().exists(a => acceptedDelivery(s, a)))
  val w_notified = not(s.attempts.keys().exists(a => att(s, a).notified > 0))
  val w_branchDeleted = not(TREES.exists(w => not(tree(s, w).branch) and tree(s, w).tip > 0))
  val w_unmergedBranchKept = not(TREES.exists(w =>
    tree(s, w).phase == Removed and tree(s, w).completed
    and tree(s, w).branch and not(branchMerged(s, w))))
  val w_forgotten = not(TREES.exists(w => tree(s, w).phase == Forgotten))
  val w_rolledBack = not(last == "rollback")
  val w_takeOver = not(last == "takeOver")
  val w_reconciled = not(last == "goalReconcile")
  // A resume that never started its coordinator was reconciled.
  val w_noEffectResumeReconciled = not(last == "goalReconcile" and s.goal.recorded > 0
    and att(s, ("t1", latest(s, "t1"))).outcome == NoEffect)
  // A launch intent outlived a parent restart while its coordinator runs.
  val w_launchAcrossRestart = not(match s.goal.intent {
    | NoIntent => false
    | LaunchIntent(n) => s.up and s.goal.intentEpoch < s.epoch and att(s, ("t1", n)).proc
  })
  val w_watchDrained = not(JOBS.exists(j =>
    s.watches.get(j).phase == WatchDone and s.watches.get(j).scanned >= 2))
  val w_jobStall = not(JOBS.exists(j => jobStalled(s, j) and job(s, j).stallNotified))
  val w_waitingOnStalledJobs = not(ATTEMPT_IDS.exists(a => waitingOnStalledJobs(s, a)))
  val w_jobNotified = not(JOBS.exists(j => job(s, j).notified))
  val w_workerJobReaped =
    not(JOBS.exists(j => job(s, j).phase == JobReaped and job(s, j).owner != Root))
  // A worker was cancelled while it owned a job that the cancel ended.
  val w_workerCancelEndsJob = not(last == "cancel" and JOBS.exists(j =>
    job(s, j).phase == JobCancelled and job(s, j).owner != Root))
  // A watch on a cancelled job finished.
  val w_cancelledWatchDone = not(JOBS.exists(j =>
    job(s, j).phase == JobCancelled and s.watches.get(j).phase == WatchDone))
  val w_requestAnswered = not(last == "reply")
  val w_goalWoke = not(last == "goalWake")
  val w_resumedLive = not(last == "goalResumeLive")
  val w_userComplete = not(s.goal.override)
  val w_cleared = not(s.goal.status == GoalCleared)
}
