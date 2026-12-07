// The top-level system model. See systemState.qnt for the actors, the state and every move, and
// README.md for the rules in plain English.
//
// Checks:
//   safety       rules that must hold in every reachable state
//   atRestClean  once the harness and Paseo have nothing left to do, nothing is left over
//   witnesses    each `w_` invariant is expected to FAIL, which proves its state is reachable
module system {
  import systemState.* from "./systemState"

  var s: S
  // The state before the last move, for rules about what a move may change.
  var prev: S
  // The last move, for witnesses and for reading traces.
  var last: str
  // The explicit completion request, independent of the Goal's durable force receipt.
  var requestedForce: bool

  action init = all {
    s' = initialState, prev' = initialState, last' = "init", requestedForce' = false,
  }

  action move(name: str, guard: bool, after: S): bool =
    all { guard, s' = after, prev' = s, last' = name, requestedForce' = false }

  // ---------------------------------------------------------------- Sessions
  action launch(p: str, c: str, tree: bool, goal: bool): bool =
    move("launch", canLaunch(s, p, c, goal), doLaunch(s, p, c, tree, goal))
  action borrowLaunch(p: str, c: str): bool =
    move("borrowLaunch", canBorrowLaunch(s, p, c), doBorrowLaunch(s, p, c))
  action prepareTree(c: str): bool = move("prepareTree", canPrepareTree(s, c), doPrepareTree(s, c))
  action launchFail(c: str): bool = move("launchFail", canLaunchFail(s, c), doLaunchFail(s, c))
  action startJob(o: str, j: str): bool =
    move("startJob", canStartJob(s, o, j), doStartJob(s, o, j))
  action readJob(j: str): bool = move("readJob", canReadJob(s, j), doReadJob(s, j))
  action work(c: str): bool = move("work", canWork(s, c), doWork(s, c))
  action commit(c: str): bool = move("commit", canCommit(s, c), doCommit(s, c))
  action endTurn(c: str, o: Outcome): bool = move("endTurn", canEndTurn(s, c), doEndTurn(s, c, o))
  action goalComplete(actor: str, c: str, force: bool): bool = all {
    canGoalComplete(s, actor, c, force), s' = doGoalComplete(s, c, force),
    prev' = s, last' = "goalComplete", requestedForce' = force,
  }
  action parentReap(p: str, c: str): bool = move("parentReap", canParentReap(s, p, c), doReap(s, c))

  // ---------------------------------------------------------------- Parent or user
  action cancel(a: str, c: str): bool = move("cancel", canCancel(s, a, c), cancelTree(s, c))
  action resume(a: str, c: str): bool = move("resume", canResume(s, a, c), doResume(s, c))
  action prompt(a: str, c: str): bool = move("prompt", canPrompt(s, a, c), doPrompt(s, c))

  // ---------------------------------------------------------------- User
  action userEnd(c: str): bool = move("userEnd", canUserEnd(s, c), doUserEnd(s, c))
  // Same effect as userEnd. Keep this tag for w_paseoArchiveBusy.
  action paseoArchive(c: str): bool = move("paseoArchive", canUserEnd(s, c), doUserEnd(s, c))
  action userReapJob(j: str): bool = move("userReapJob", canUserReapJob(s, j), doUserReapJob(s, j))
  action userRemoveTree(c: str): bool =
    move("userRemoveTree", canUserRemoveTree(s, c), doRemoveTree(s, c))
  action userPauseGoal(c: str): bool =
    move("userPauseGoal", canUserPauseGoal(s, c), doPauseGoal(s, c))
  action userClearGoal(c: str): bool =
    move("userClearGoal", canUserClearGoal(s, c), doUserClearGoal(s, c))

  // ---------------------------------------------------------------- Harness
  action start(c: str): bool = move("start", canStart(s, c), doStart(s, c))
  action deliver(c: str): bool = move("deliver", canDeliver(s, c), doDeliver(s, c))
  action goalRecover(c: str): bool = move("goalRecover", canGoalRecover(s, c), doGoalRecover(s, c))
  action goalGiveUp(c: str): bool = move("goalGiveUp", canGoalGiveUp(s, c), doGoalGiveUp(s, c))
  action orphanStop(c: str): bool = move("orphanStop", canOrphanStop(s, c), doOrphanStop(s, c))
  action autoReap(c: str): bool = move("autoReap", canAutoReap(s, c), doReap(s, c))
  action stopJob(j: str): bool = move("stopJob", canStopJob(s, j), doStopJob(s, j))
  action jobAutoReap(j: str): bool = move("jobAutoReap", canJobAutoReap(s, j), doUserReapJob(s, j))
  action treeAutoRemove(c: str): bool =
    move("treeAutoRemove", canTreeAutoRemove(s, c), doRemoveTree(s, c))
  action paseoSync(c: str): bool = move("paseoSync", canPaseoSync(s, c), doPaseoSync(s, c))

  // ---------------------------------------------------------------- Environment
  action goalWake(c: str): bool = move("goalWake", canGoalWake(s, c), doGoalWake(s, c))
  action crash(c: str): bool = move("crash", canCrash(s, c), doCrash(s, c))
  action jobExit(j: str): bool = move("jobExit", canJobExit(s, j), doJobExit(s, j))
  action merge(c: str): bool = move("merge", canMerge(s, c), doMerge(s, c))

  // A reload temporarily removes the usable controller. Completion publishes its replacement.
  action headlessBeginReload(session: str, controller: str): bool = move(
    "headlessBeginReload", canBeginHeadlessReload(s, session, controller),
    beginHeadlessReload(s, session, controller),
  )
  action headlessCompleteReload(session: str, controller: str, process: str): bool = move(
    "headlessCompleteReload",
    canCompleteHeadlessReload(s, session, controller, process),
    completeHeadlessReload(s, session, controller, process),
  )
  action headlessSetOwner(session: str, controller: str, process: str): bool = move(
    "headlessSetOwner", canClaimHeadlessOwner(s, session, controller, process),
    setHeadlessOwner(s, session, controller, process, true),
  )
  action headlessRemoveOwner(session: str, controller: str): bool = move(
    "headlessRemoveOwner",
    canRemoveHeadlessOwner(s, session, controller),
    removeHeadlessOwner(s, session, controller),
  )
  action headlessProcessChange(process: str, live: bool): bool = move(
    "headlessProcessChange", canSetHeadlessProcess(s, process, live),
    setHeadlessProcess(s, process, live),
  )

  // ---------------------------------------------------------------- Steps
  action sessionStep = {
    nondet p = SESSIONS.oneOf()
    nondet c = WORKERS.oneOf()
    nondet j = JOBS.oneOf()
    nondet o = Set(Completed, Failed).oneOf()
    nondet tree = Set(true, false).oneOf()
    nondet goal = Set(true, false).oneOf()
    nondet force = Set(true, false).oneOf()
    any {
      launch(p, c, tree, goal), startJob(p, j), readJob(j), work(c), commit(c), endTurn(c, o),
      goalComplete(c, c, force), parentReap(p, c),
      cancel(p, c), resume(p, c), prompt(p, c), borrowLaunch(p, c),
    }
  }

  action userStep = {
    nondet c = WORKERS.oneOf()
    nondet j = JOBS.oneOf()
    nondet force = Set(true, false).oneOf()
    any {
      cancel(USER, c), resume(USER, c), userEnd(c), paseoArchive(c), userReapJob(j),
      userRemoveTree(c), userPauseGoal(c), prompt(USER, c),
      goalComplete(USER, c, force), userClearGoal(c),
    }
  }

  action harnessStep = {
    nondet c = WORKERS.oneOf()
    nondet j = JOBS.oneOf()
    any {
      start(c), prepareTree(c), launchFail(c), deliver(c),
      goalRecover(c), goalGiveUp(c), orphanStop(c),
      autoReap(c), stopJob(j), jobAutoReap(j),
      treeAutoRemove(c), paseoSync(c),
    }
  }

  action environmentStep = {
    nondet c = WORKERS.oneOf()
    nondet j = JOBS.oneOf()
    any { crash(c), jobExit(j), merge(c), goalWake(c) }
  }

  // The user acts rarely, the harness often, so runs reach rest and also deep trees.
  action step = any {
    sessionStep, sessionStep, harnessStep, harnessStep, environmentStep, userStep,
  }

  // Guarded prefixes focus rare checks. Safety and rest still start from the empty state.
  action orphanWitnessInit = init
    .then(launch(ROOT, "w1", false, false)).then(start("w1"))
    .then(launch("w1", "w2", false, false)).then(start("w2"))
  action forcedGoalWitnessInit = init
    .then(launch(ROOT, "w1", true, true)).then(start("w1")).then(work("w1"))
  action sharedTreeWitnessInit = init
    .then(launch(ROOT, "w1", true, false)).then(start("w1"))
    .then(borrowLaunch("w1", "w2")).then(start("w2"))
  action waitingGoalWitnessInit = forcedGoalWitnessInit.then(endTurn("w1", Completed))
  action goalRecoveryLimitInit = forcedGoalWitnessInit
    .then(crash("w1")).then(goalRecover("w1")).then(start("w1"))
    .then(crash("w1")).then(goalRecover("w1")).then(start("w1")).then(crash("w1"))
  action sharedCleanupWitnessInit = sharedTreeWitnessInit.then(merge("w1"))
  action userEndWitnessInit = orphanWitnessInit.then(endTurn("w1", Completed))
  action userJobReapWitnessInit = init
    .then(launch(ROOT, "w1", false, false)).then(start("w1"))
    .then(startJob("w1", "j1")).then(endTurn("w1", Completed))
  action deadJobWitnessInit = userJobReapWitnessInit.then(crash("w1"))

  // ---------------------------------------------------------------- Safety
  pure def was(x: S, c: str): Phase = x.workers.get(c).phase

  // A Goal runs only while its coordinator does.
  val goalNeedsCoordinator = WORKERS.forall(c => wk(s, c).goal == Active implies isAlive(was(s, c)))

  // A Goal completes only with its work merged.
  val goalCompletesMerged = WORKERS.forall(c => {
    val x = wk(s, c)
    (prev.workers.get(c).goal != Complete and x.goal == Complete)
      implies (x.goalForced or goalWorkMerged(s, c))
  })
  val goalForceRecorded = last == "goalComplete" implies WORKERS.forall(c =>
    (wk(prev, c).goal != Complete and wk(s, c).goal == Complete)
      implies wk(s, c).goalForced == requestedForce)

  // A cancelled worker stays stopped until someone resumes it. Nothing it was waiting for, like
  // a job that cancel stopped, starts a new turn.
  val cancelledStaysStopped = WORKERS.forall(c => and {
    was(s, c) == Cancelled implies not(canGoalRecover(s, c)),
    was(prev, c) == Cancelled implies or {
      was(s, c) == Cancelled,
      was(s, c) == Reaped,
      was(s, c) == Launching and last == "resume",
      was(s, c) == Running and last == "prompt",
    },
  })

  // A reaped worker leaves nothing behind: no pane, no Paseo agent, no jobs, no children.
  val reapedLeavesNothing = WORKERS.forall(c => was(s, c) == Reaped implies and {
    not(wk(s, c).pane),
    wk(s, c).agent == Archived,
    JOBS.forall(j =>
      (job(s, j).owner == c and job(s, j).phase != NoJob) implies job(s, j).phase == JobReaped),
    unreapedChildren(s, c).size() == 0,
  })

  // A pane exists exactly while its worker or job does.
  val panesMatch = and {
    WORKERS.forall(c => wk(s, c).pane iff isPresent(was(s, c))),
    JOBS.forall(j => job(s, j).pane iff Set(JobRunning, JobEnded).contains(job(s, j).phase)),
  }

  // A worker's parent was launched before it.
  val parentExists = WORKERS.forall(c =>
    was(s, c) != Unborn implies (wk(s, c).parent == ROOT or was(s, wk(s, c).parent) != Unborn))

  // Only a session in a turn starts work. A worker never launches or starts a job while waiting,
  // stopped or gone.
  val onlyTurnsStartWork = and {
    Set("launch", "borrowLaunch").contains(last) implies WORKERS.forall(c =>
      (was(prev, c) == Unborn and was(s, c) == Launching)
        implies canAct(prev, wk(s, c).parent)),
    last == "startJob" implies JOBS.forall(j =>
      (prev.jobs.get(j).phase == NoJob and job(s, j).phase == JobRunning)
        implies canAct(prev, job(s, j).owner)),
  }

  // A crashed Goal coordinator is restarted by the harness, not just paused.
  val crashedGoalRecovers = WORKERS.forall(c =>
    (prev.workers.get(c).goal == Active and was(prev, c) != Lost and was(s, c) == Lost)
      implies wk(s, c).goal == Recovering)

  // The harness restarts a crashed Goal coordinator only a few times.
  val goalRestartsBounded = WORKERS.forall(c => wk(s, c).crashes <= GOAL_RESTARTS)

  // A worktree with dirty or unmerged work is only removed by the user.
  val treeKeepsWork = TREES.forall(id => {
    val before = tr(prev, id)
    (before.present and (before.dirty or not(before.merged)) and not(tr(s, id).present))
      implies last == "userRemoveTree"
  })

  // The key is the creator. A present tree requires that creator to have launched.
  val treeCreatorExists = TREES.forall(id =>
    tr(s, id).present implies wk(s, id).phase != Unborn)
  val treeUsers = and {
    WORKERS.forall(c => treesOf(s, c).size() <= 1),
    TREES.forall(id => and {
      not(tr(s, id).present) implies tr(s, id).users.size() == 0,
      tr(s, id).users.forall(c => and {
        isPresent(wk(s, c).phase),
        c == id or wk(s, c).parent == id,
      }),
    }),
  }
  // The explicit user override is the only removal allowed while a user is alive.
  val treeRemovalSafe = TREES.forall(id =>
    (tr(prev, id).present and not(tr(s, id).present) and last != "userRemoveTree")
      implies not(treeBusy(prev, id)))

  val headlessOwnersExclusive = hasUniqueHeadlessOwners(s)
  val headlessReloadHasService = headlessReloadServiceValid(s)
  val headlessReloadFlagsConsistent = headlessReloadFlagsValid(s)

  val safety = and {
    goalNeedsCoordinator, goalCompletesMerged, cancelledStaysStopped, reapedLeavesNothing,
    panesMatch, parentExists, onlyTurnsStartWork, treeKeepsWork, goalRestartsBounded,
    crashedGoalRecovers, goalForceRecorded, treeCreatorExists, treeUsers, treeRemovalSafe,
    headlessOwnersExclusive, headlessReloadHasService, headlessReloadFlagsConsistent,
  }

  // ---------------------------------------------------------------- Nothing left over
  // When the harness and Paseo are at rest, the only things left are live work,
  // unread job output and unmerged or dirty worktrees. The pill shows the truth.
  val atRestClean = atRest(s) implies clean(s)

  // ---------------------------------------------------------------- Witnesses
  val w_grandchildReaped = not(WORKERS.exists(c =>
    was(s, c) == Reaped and wk(s, c).parent != ROOT and was(s, wk(s, c).parent) == Reaped))
  val w_goalComplete = not(WORKERS.exists(c => wk(s, c).goal == Complete))
  val w_goalPausedAndResumed = not(last == "resume" and WORKERS.exists(c =>
    wk(prev, c).goal == Paused and wk(s, c).goal == Active))
  val w_goalRecovered = not(last == "goalRecover")
  val w_goalGaveUp = not(last == "goalGiveUp")
  val w_waitingWokenByJob = not(last == "jobExit" and WORKERS.exists(c =>
    was(prev, c) == Waiting and was(s, c) == Running))
  val w_waitingWokenByUserEnd = not(Set("userEnd", "paseoArchive").contains(last)
    and WORKERS.exists(c => was(prev, c) == Waiting and was(s, c) == Running
      and liveChildren(prev, c).size() > 0 and liveChildren(s, c).size() == 0))
  val w_cancelledResumed =
    not(WORKERS.exists(c => was(prev, c) == Cancelled and was(s, c) == Launching))
  val w_reapedResumed = not(WORKERS.exists(c => was(prev, c) == Reaped and was(s, c) == Launching))
  val w_paseoArchiveBusy = not(last == "paseoArchive" and WORKERS.exists(c =>
    was(prev, c) == Running and was(s, c) == Reaped))
  val w_orphanStopped = not(last == "orphanStop")
  val w_dirtyTreeKept = not(TREES.exists(id => was(s, id) == Reaped
    and tr(s, id).present and tr(s, id).dirty))
  val w_mergedTreeRemoved = not(last == "treeAutoRemove")
  val w_restAfterWork = not(atRest(s) and JOBS.exists(j => job(s, j).phase == JobReaped)
    and WORKERS.exists(c => was(s, c) == Reaped))
}
